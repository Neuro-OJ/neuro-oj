//! Neuro OJ 评测 Worker（方案 Y 纯 HTTP Agent 单通道）。
//!
//! 通过出站 HTTPS/HTTP 连接 `noj-core`（`/api/v1/judge-agent/*`）完成握手、心跳、
//! 长轮询领单、租约流式下载支持包与结果回传，在标准宿主 Docker 沙箱中执行评测。

use anyhow::{Context, Result};
use futures_util::{stream::FuturesUnordered, FutureExt, StreamExt};
use std::sync::Arc;
use tracing::{error, info, warn};

use noj_judge::agent::{
    collect_heartbeat_request, heartbeat_loop, AgentClient, DynamicRuntimeControl, HttpProgressSink,
};
use noj_judge::config::Config;
use noj_judge::metrics::JudgeMetrics;
use noj_judge::{docker, drain, judge, sandbox, types};

/// 轮询或网络出错时的重试间隔。
const POLL_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
/// 节点处于排空/满载时的退避间隔。
const IDLE_BACKOFF_DELAY: std::time::Duration = std::time::Duration::from_millis(500);
/// fallback 结果目录名（位于 WORK_DIR 下）。
const FALLBACK_RESULTS_DIR: &str = "fallback-results";

fn main() -> Result<()> {
    noj_judge::tls::init_pqc_tls_provider();
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some(noj_judge::local::SUBCOMMAND) {
        std::process::exit(noj_judge::local::main_with_args(&args[2..]));
    }

    // 约束 Tokio worker 与 blocking 线程池规模，避免多核宿主机上默认 512 阻塞线程导致栈与 glibc arena 膨胀。
    let worker_threads = std::env::var("JUDGE_TOKIO_WORKER_THREADS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n >= 1)
        .unwrap_or_else(|| {
            std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(2)
                .clamp(2, 4)
        });
    let max_blocking_threads = std::env::var("JUDGE_TOKIO_MAX_BLOCKING_THREADS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n >= 1)
        .unwrap_or(32);
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(worker_threads)
        .max_blocking_threads(max_blocking_threads)
        .build()
        .context("创建 Tokio 运行时失败")?;

    rt.block_on(async {
        noj_judge::logging::init();

        let config = Config::from_env();
        config.validate()?;
        info!(server_url = %config.server_url, "noj-judge 启动（HTTP Agent 模式）");

        let client = AgentClient::new(&config.server_url, &config.node_token).context(
            "初始化 HTTP Agent 客户端失败（请检查 JUDGE_SERVER_URL 与 JUDGE_NODE_TOKEN）",
        )?;

        // 连接宿主机标准 Docker
        let docker = docker::connect(&config.docker_host)
            .context("连接 Docker daemon 失败（请检查 JUDGE_DOCKER_HOST 与 Docker 服务状态）")?;
        docker
            .ping()
            .await
            .context("Docker daemon PING 失败（请确保 Docker 在运行中）")?;
        info!("Docker 连接成功");

        let work_dir = config.work_dir.clone();
        let instance_id = config.instance_id.clone();
        let fallback_dir = std::path::Path::new(&work_dir).join(FALLBACK_RESULTS_DIR);

        info!(
            instance_id = %instance_id,
            source = config.instance_id_source.as_str(),
            "实例标识已解析（确定性，重启后不变）"
        );
        sandbox::cleanup::cleanup_orphan_containers(&docker, &instance_id).await;
        sandbox::cleanup::cleanup_orphan_support_packages(&work_dir).await;

        let cache_dir = config.support_cache_dir.clone();
        let download_timeout = config.support_package_download_timeout_secs;
        let cache_max_items = config.support_cache_max_items;
        let cache_max_mb = config.support_cache_max_mb;
        let allow_evaluator_network = config.allow_evaluator_network;
        let evaluator_network_mode = config.evaluator_network_mode.clone();
        let allow_http_s3 = config.allow_http_s3;
        let image_prefix = config.image_prefix.clone();
        let oi_image = config.oi_image.clone();
        let command_whitelist = config.command_whitelist.clone();
        let drain_timeout = config.drain_timeout_secs();
        let max_concurrent_judges = config.max_concurrent_judges;
        let cpu_limit_millicores = config.cpu_limit_millicores;
        let max_evaluator_time_ms = config.max_evaluator_time_ms;
        let max_solution_call_timeout_ms = config.max_solution_call_timeout_ms;
        let prediction_workspace_mb = config.prediction_workspace_mb;
        let poll_wait_ms = config.poll_wait_ms;
        let enabled_pools: Vec<String> = config
            .enabled_pools
            .iter()
            .map(|p| p.name().to_string())
            .collect();

        let judge_metrics = Arc::new(JudgeMetrics::new(max_concurrent_judges));
        let control = DynamicRuntimeControl::new(max_concurrent_judges);

        // 1. 与主站握手（激活 pending 节点并拉取初始远程配置）
        let init_hb = collect_heartbeat_request(
            &docker,
            &instance_id,
            &judge_metrics,
            std::path::Path::new(&cache_dir),
            std::path::Path::new(&work_dir),
            &enabled_pools,
            allow_evaluator_network,
            &control,
        )
        .await;
        match client.handshake(&init_hb).await {
            Ok(resp) => {
                info!(
                    node_id = %resp.node_id,
                    node_name = %resp.name,
                    scope = %resp.scope,
                    "已成功接入主站"
                );
                control.apply_desired(resp.desired_config);
            }
            Err(err) => {
                warn!(error = %err, "启动期握手失败，将继续通过心跳重试接入");
            }
        }

        // 2. 回放上次断网持久化的 fallback 结果
        client.replay_fallback_results(&fallback_dir).await;

        // 3. 启动后台心跳与远程配置同步协程
        {
            let hb_client = client.clone();
            let hb_docker = docker.clone();
            let hb_instance = instance_id.clone();
            let hb_metrics = Arc::clone(&judge_metrics);
            let hb_cache = std::path::PathBuf::from(cache_dir.clone());
            let hb_work = std::path::PathBuf::from(work_dir.clone());
            let hb_pools = enabled_pools.clone();
            let hb_control = control.clone();
            let hb_interval = config.heartbeat_interval_secs;
            tokio::spawn(async move {
                heartbeat_loop(
                    hb_client,
                    hb_docker,
                    hb_instance,
                    hb_metrics,
                    hb_cache,
                    hb_work,
                    hb_pools,
                    allow_evaluator_network,
                    hb_interval,
                    hb_control,
                )
                .await;
            });
        }

        info!(
            max_concurrent = max_concurrent_judges,
            cpu_limit_millicores, max_evaluator_time_ms, "开始长轮询拉取评测任务..."
        );

        let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let mut sigterm =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("注册 SIGTERM 处理器失败");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {
                    info!("收到 SIGINT，进入优雅排空...");
                }
                _ = sigterm.recv() => {
                    info!("收到 SIGTERM，进入优雅排空...");
                }
            }
            let _ = shutdown_tx.send(());
        });

        let mut tasks = FuturesUnordered::new();

        loop {
            while let Some(join_result) = tasks.next().now_or_never().flatten() {
                if let Err(e) = join_result {
                    error!("评测任务异步执行失败: {}", e);
                }
            }

            if shutdown_rx.try_recv().is_ok() {
                drain::drain_tasks(&mut tasks, drain_timeout).await;
                break;
            }

            // 尊重远程排空状态与动态有效并发上限；满载时优先等待在途任务结束立即补位，
            // 避免固定睡满 IDLE_BACKOFF_DELAY (500ms)。
            if control.is_draining() || control.active_count() >= control.effective_max_concurrent()
            {
                let waiting_for_slot = !control.is_draining() && !tasks.is_empty();
                tokio::select! {
                    biased;
                    _ = &mut shutdown_rx => {
                        drain::drain_tasks(&mut tasks, drain_timeout).await;
                        break;
                    }
                    Some(join_result) = tasks.next(), if waiting_for_slot => {
                        if let Err(e) = join_result {
                            error!("评测任务异步执行失败: {}", e);
                        }
                        continue;
                    }
                    _ = tokio::time::sleep(IDLE_BACKOFF_DELAY) => {
                        continue;
                    }
                }
            }

            let polled = tokio::select! {
                biased;
                _ = &mut shutdown_rx => {
                    drain::drain_tasks(&mut tasks, drain_timeout).await;
                    break;
                }
                res = client.poll(poll_wait_ms) => res,
            };

            let leased = match polled {
                Ok(Some(item)) => item,
                Ok(None) => continue,
                Err(err) => {
                    warn!(error = %err, "长轮询拉取任务失败，退避后重试");
                    tokio::select! {
                        biased;
                        _ = &mut shutdown_rx => {
                            drain::drain_tasks(&mut tasks, drain_timeout).await;
                            break;
                        }
                        _ = tokio::time::sleep(POLL_RETRY_DELAY) => {}
                    }
                    continue;
                }
            };

            info!(
                lease_id = %leased.lease_id,
                submission_id = %leased.task.submission_id,
                language = %leased.task.language,
                "认领到评测任务"
            );

            let (cancel_flag, cancel_notify) = control.register_lease_with_notify(&leased.lease_id);
            let progress_sink = HttpProgressSink {
                client: client.clone(),
                lease_id: leased.lease_id.clone(),
                lease_token: leased.lease_token.clone(),
                cancelled: Arc::clone(&cancel_flag),
                cancel_notify,
            };
            let download_auth = client.download_auth(&leased.lease_token);
            let task_client = client.clone();
            let task_control = control.clone();
            let task_metrics = Arc::clone(&judge_metrics);
            let task_docker = docker.clone();
            let task_fallback_dir = fallback_dir.clone();
            let task_oi_image = control.resolved_oi_image(&oi_image, &image_prefix);
            let task_eval_net = evaluator_network_mode.clone();
            let task_cmd_whitelist = command_whitelist.clone();
            let worker_context = judge::context::WorkerContext::new(
                instance_id.clone(),
                work_dir.clone(),
                cache_dir.clone(),
                image_prefix.clone(),
            );

            task_metrics.task_started();
            let handle = tokio::spawn(async move {
                struct ActiveLeaseGuard {
                    control: noj_judge::agent::DynamicRuntimeControl,
                    metrics: Arc<noj_judge::metrics::JudgeMetrics>,
                    lease_id: String,
                    armed: bool,
                }
                impl ActiveLeaseGuard {
                    fn disarm_with_result(mut self, is_error: bool) {
                        self.armed = false;
                        self.control.unregister_lease(&self.lease_id);
                        self.metrics.task_finished(is_error);
                    }
                }
                impl Drop for ActiveLeaseGuard {
                    fn drop(&mut self) {
                        if self.armed {
                            self.control.unregister_lease(&self.lease_id);
                            self.metrics.task_finished(true);
                        }
                    }
                }

                let lease_id = leased.lease_id;
                let lease_token = leased.lease_token;
                let task = leased.task;
                let lease_guard = ActiveLeaseGuard {
                    control: task_control,
                    metrics: task_metrics.clone(),
                    lease_id: lease_id.clone(),
                    armed: true,
                };

                let run_context = match judge::context::RunContext::new(&task, &worker_context) {
                    Ok(ctx) => ctx,
                    Err(err) => {
                        error!(
                            lease_id = %lease_id,
                            submission_id = %task.submission_id,
                            error = %err,
                            "拒绝协议封套不完整的评测任务"
                        );
                        let mut rejected = types::JudgeResult::system_error(
                            &task.submission_id,
                            "评测任务协议封套不完整，已拒绝执行",
                            task.rejudge_seq,
                        );
                        rejected.apply_protocol(&task);
                        let _ = task_client
                            .submit_result_with_retry(
                                &lease_id,
                                &lease_token,
                                &rejected,
                                &task_fallback_dir,
                            )
                            .await;
                        lease_guard.disarm_with_result(true);
                        return;
                    }
                };

                let outcome = judge::runner::evaluate_with_cpu_limit(
                    task_docker,
                    Some(progress_sink),
                    Some(&download_auth),
                    &task,
                    download_timeout,
                    worker_context.cache_dir.to_string_lossy().into_owned(),
                    cache_max_items,
                    cache_max_mb,
                    worker_context.work_dir.to_string_lossy().into_owned(),
                    cpu_limit_millicores,
                    allow_evaluator_network,
                    &task_eval_net,
                    allow_http_s3,
                    &worker_context.image_prefix,
                    &task_oi_image,
                    &task_cmd_whitelist,
                    max_evaluator_time_ms,
                    max_solution_call_timeout_ms,
                    prediction_workspace_mb,
                    &run_context.worker_instance_id,
                )
                .await;

                let mut result = match outcome {
                    Ok(r) => r,
                    Err(e) => {
                        error!(
                            lease_id = %lease_id,
                            submission_id = %task.submission_id,
                            error = %e,
                            "评测任务执行失败"
                        );
                        let mut failed = types::JudgeResult::from_error(
                            &e,
                            &task.submission_id,
                            task.rejudge_seq,
                        );
                        if task.judge_type == "oi" {
                            failed.details["oi"] = serde_json::json!({
                                "scoring_version": 2,
                                "verdict": "SE",
                                "backend": "native",
                                "score": 0,
                                "max_score": 10000,
                                "subtasks": []
                            });
                        }
                        failed
                    }
                };

                if cancel_flag.load(std::sync::atomic::Ordering::Relaxed) {
                    result.status = "cancelled".to_string();
                    result.score = 0;
                    result.result_kind = Some("platform_error".to_string());
                }

                result.apply_protocol(&task);
                let push_ok = task_client
                    .submit_result_with_retry(&lease_id, &lease_token, &result, &task_fallback_dir)
                    .await;
                if !push_ok {
                    task_metrics.result_push_failed();
                }
                lease_guard.disarm_with_result(result.status == "error");
            });
            tasks.push(handle);
        }

        drain::cleanup_containers_after_drain(
            &docker,
            &instance_id,
            drain::POST_DRAIN_CLEANUP_TIMEOUT_SECS,
        )
        .await;

        Ok(())
    })
}
