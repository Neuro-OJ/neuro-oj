//! 纯 HTTP Agent 传输层（方案 Y）：负责与主站 `noj-core` 完成握手、心跳、长轮询领单、
//! 进度上报与结果回传（内置重试与本地 fallback 持久化），彻底脱离 Redis 依赖。

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use bollard::Docker;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Notify;
use tracing::{error, info, warn};

use crate::metrics::JudgeMetrics;
use crate::types::{JudgeResult, JudgeTask};

/// 结果推送最大重试次数。
const PUSH_MAX_RETRIES: u32 = 3;
/// 重试基础延迟（秒），指数退避：1s / 2s / 4s。
const PUSH_RETRY_BASE_SECS: u64 = 1;

/// 资源池名称（OI 原生 Docker / 通用 AI 双容器）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum QueuePool {
    #[serde(rename = "oi-native")]
    OiNative,
    #[serde(rename = "ai")]
    Ai,
}

impl QueuePool {
    pub const ALL: [Self; 2] = [Self::OiNative, Self::Ai];

    pub fn name(self) -> &'static str {
        match self {
            Self::OiNative => "oi-native",
            Self::Ai => "ai",
        }
    }
}

/// Core 代理资产下载鉴权上下文（仅向同源 `JUDGE_SERVER_URL` 附带）。
#[derive(Debug, Clone)]
pub struct AgentDownloadAuth {
    pub server_url: String,
    pub node_token: String,
    pub lease_token: String,
}

/// 单个在途任务的 HTTP 进度上报与取消监听上下文。
#[derive(Clone)]
pub struct HttpProgressSink {
    pub client: AgentClient,
    pub lease_id: String,
    pub lease_token: String,
    pub cancelled: Arc<AtomicBool>,
    pub cancel_notify: Arc<Notify>,
}

impl HttpProgressSink {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    /// 事件驱动等待取消信号，消除 25ms 定时轮询。
    pub async fn wait_cancelled(&self) {
        loop {
            // 先注册通知再检查原子标志，避免检查与挂起之间丢唤醒。
            let notified = self.cancel_notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }

    pub async fn report_progress(&self, payload: &Value) {
        if let Err(err) = self
            .client
            .report_progress(&self.lease_id, &self.lease_token, payload)
            .await
        {
            warn!(
                lease_id = %self.lease_id,
                error = %err,
                "OI 进度 HTTP 上报失败，最终结果将继续独立投递"
            );
        }
    }
}

/// Core 告知节点的单个官方标准镜像规范。
#[derive(Debug, Clone, Deserialize)]
pub struct DesiredOfficialImage {
    pub name: String,
    pub required_ref: String,
}

/// Core 通过握手与心跳下发的远程运营配置（安全底线仍由节点本地锁定）。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct DesiredConfig {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub draining: bool,
    #[serde(default)]
    pub max_concurrent: Option<usize>,
    #[serde(default)]
    pub enabled_pools: Option<Vec<String>>,
    #[serde(default)]
    pub heartbeat_interval_sec: Option<u64>,
    #[serde(default)]
    pub required_image_version: Option<String>,
    #[serde(default)]
    pub official_images: Vec<DesiredOfficialImage>,
}

/// Core 响应统一外层 `{ "data": T }`。
#[derive(Debug, Deserialize)]
struct ApiEnvelope<T> {
    data: T,
}

#[derive(Debug, Deserialize)]
pub struct HandshakeResponse {
    pub node_id: String,
    pub name: String,
    pub scope: String,
    pub desired_config: DesiredConfig,
}

#[derive(Debug, Deserialize)]
pub struct HeartbeatResponse {
    pub desired_config: DesiredConfig,
    #[serde(default)]
    pub cancelled_lease_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct LeasedTask {
    pub lease_id: String,
    pub lease_token: String,
    pub lease_expires_at: String,
    pub task: JudgeTask,
}

#[derive(Debug, Serialize)]
pub struct HeartbeatRequest {
    pub judge_version: &'static str,
    pub pools: Vec<String>,
    pub max_concurrent: usize,
    pub active_tasks: u64,
    pub completed_tasks_total: u64,
    pub failed_tasks_total: u64,
    pub orphan_containers: usize,
    pub cache_items: usize,
    pub cache_bytes: u64,
    pub work_dir_bytes: u64,
    pub allow_evaluator_network: bool,
    pub official_images: BTreeMap<String, Vec<String>>,
    pub arch: &'static str,
    pub active_lease_ids: Vec<String>,
}

type ActiveLeaseEntry = (Arc<AtomicBool>, Arc<Notify>);

/// 进程内热更新控制态：存放远程配置与在途租约取消标志。
#[derive(Clone)]
pub struct DynamicRuntimeControl {
    local_max_concurrent: usize,
    desired: Arc<RwLock<DesiredConfig>>,
    active_leases: Arc<Mutex<HashMap<String, ActiveLeaseEntry>>>,
}

impl DynamicRuntimeControl {
    pub fn new(local_max_concurrent: usize) -> Self {
        Self {
            local_max_concurrent: local_max_concurrent.max(1),
            desired: Arc::new(RwLock::new(DesiredConfig::default())),
            active_leases: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn apply_desired(&self, next: DesiredConfig) {
        if let Ok(mut guard) = self.desired.write() {
            *guard = next;
        }
    }

    pub fn is_draining(&self) -> bool {
        self.desired
            .read()
            .map(|d| d.draining || d.status == "disabled" || d.status == "revoked")
            .unwrap_or(false)
    }

    /// 有效并发上限 = `min(本地上限, Core 远程上限)`，绝不允许远程突破本地硬件上限。
    pub fn effective_max_concurrent(&self) -> usize {
        let remote = self
            .desired
            .read()
            .ok()
            .and_then(|d| d.max_concurrent)
            .filter(|v| *v >= 1);
        match remote {
            Some(r) => self.local_max_concurrent.min(r),
            None => self.local_max_concurrent,
        }
    }

    pub fn heartbeat_interval(&self, default_secs: u64) -> Duration {
        let secs = self
            .desired
            .read()
            .ok()
            .and_then(|d| d.heartbeat_interval_sec)
            .filter(|s| (5..=60).contains(s))
            .unwrap_or(default_secs);
        Duration::from_secs(secs)
    }

    /// 解析当前应使用的官方 OI 镜像引用：
    /// 若 Core 锁定了正式版且通过本地官方白名单复验，优先使用 `<registry>/noj-oi-cpp:<version>`，
    /// 否则回退本地 `JUDGE_OI_IMAGE`（兼容本地开发模式）。
    pub fn resolved_oi_image(&self, fallback: &str, image_prefix: &str) -> String {
        if let Ok(guard) = self.desired.read() {
            if guard.required_image_version.is_some() {
                if let Some(item) = guard
                    .official_images
                    .iter()
                    .find(|img| img.name == "noj-oi-cpp")
                {
                    if crate::dual::config::image_allowed(&item.required_ref, image_prefix) {
                        return item.required_ref.clone();
                    }
                }
            }
        }
        fallback.to_string()
    }

    pub fn register_lease(&self, lease_id: &str) -> Arc<AtomicBool> {
        self.register_lease_with_notify(lease_id).0
    }

    pub fn register_lease_with_notify(&self, lease_id: &str) -> (Arc<AtomicBool>, Arc<Notify>) {
        let flag = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        if let Ok(mut map) = self.active_leases.lock() {
            map.insert(
                lease_id.to_string(),
                (Arc::clone(&flag), Arc::clone(&notify)),
            );
        }
        (flag, notify)
    }

    pub fn unregister_lease(&self, lease_id: &str) {
        if let Ok(mut map) = self.active_leases.lock() {
            map.remove(lease_id);
        }
    }

    pub fn active_lease_ids(&self) -> Vec<String> {
        self.active_leases
            .lock()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default()
    }

    pub fn active_count(&self) -> usize {
        self.active_leases.lock().map(|map| map.len()).unwrap_or(0)
    }

    pub fn mark_cancelled(&self, cancelled_ids: &[String]) {
        if cancelled_ids.is_empty() {
            return;
        }
        if let Ok(map) = self.active_leases.lock() {
            for id in cancelled_ids {
                if let Some((flag, notify)) = map.get(id) {
                    flag.store(true, Ordering::Release);
                    notify.notify_waiters();
                }
            }
        }
    }
}

/// 评测机 HTTP Agent 客户端。
#[derive(Clone)]
pub struct AgentClient {
    server_url: String,
    node_token: String,
    http: reqwest::Client,
    poll_http: reqwest::Client,
}

impl AgentClient {
    pub fn new(server_url: impl Into<String>, node_token: impl Into<String>) -> Result<Self> {
        let server_url = server_url.into().trim().trim_end_matches('/').to_string();
        if !server_url.starts_with("http://") && !server_url.starts_with("https://") {
            bail!("JUDGE_SERVER_URL 必须以 http:// 或 https:// 开头");
        }
        let node_token = node_token.into().trim().to_string();
        if node_token.is_empty() {
            bail!("JUDGE_NODE_TOKEN 不能为空");
        }
        crate::tls::init_pqc_tls_provider();
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .context("创建 Agent HTTP 客户端失败")?;
        let poll_http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(35))
            .build()
            .context("创建 Agent 长轮询 HTTP 客户端失败")?;
        Ok(Self {
            server_url,
            node_token,
            http,
            poll_http,
        })
    }

    pub fn server_url(&self) -> &str {
        &self.server_url
    }

    pub fn download_auth(&self, lease_token: &str) -> AgentDownloadAuth {
        AgentDownloadAuth {
            server_url: self.server_url.clone(),
            node_token: self.node_token.clone(),
            lease_token: lease_token.to_string(),
        }
    }

    fn endpoint(&self, path: &str) -> String {
        format!("{}/api/v1/judge-agent{}", self.server_url, path)
    }

    pub async fn handshake(&self, payload: &HeartbeatRequest) -> Result<HandshakeResponse> {
        let body = serde_json::to_string(payload).context("序列化 /handshake 请求失败")?;
        let resp = self
            .http
            .post(self.endpoint("/handshake"))
            .bearer_auth(&self.node_token)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .context("请求 /handshake 失败")?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            bail!("节点握手失败 ({status}): {text}");
        }
        let bytes = resp.bytes().await.context("读取 /handshake 响应失败")?;
        let envelope: ApiEnvelope<HandshakeResponse> =
            serde_json::from_slice(&bytes).context("解析 /handshake 响应失败")?;
        Ok(envelope.data)
    }

    pub async fn heartbeat(&self, payload: &HeartbeatRequest) -> Result<HeartbeatResponse> {
        let body = serde_json::to_string(payload).context("序列化 /heartbeat 请求失败")?;
        let resp = self
            .http
            .post(self.endpoint("/heartbeat"))
            .bearer_auth(&self.node_token)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .context("请求 /heartbeat 失败")?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            bail!("节点心跳失败 ({status}): {text}");
        }
        let bytes = resp.bytes().await.context("读取 /heartbeat 响应失败")?;
        let envelope: ApiEnvelope<HeartbeatResponse> =
            serde_json::from_slice(&bytes).context("解析 /heartbeat 响应失败")?;
        Ok(envelope.data)
    }

    pub async fn poll(&self, wait_ms: u64) -> Result<Option<LeasedTask>> {
        let body = serde_json::json!({ "wait_ms": wait_ms }).to_string();
        let resp = self
            .poll_http
            .post(self.endpoint("/poll"))
            .bearer_auth(&self.node_token)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .context("请求 /poll 失败")?;
        if resp.status() == reqwest::StatusCode::NO_CONTENT {
            return Ok(None);
        }
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            bail!("拉取评测任务失败 ({status}): {text}");
        }
        let bytes = resp.bytes().await.context("读取 /poll 响应失败")?;
        let envelope: ApiEnvelope<LeasedTask> =
            serde_json::from_slice(&bytes).context("解析 /poll 响应失败")?;
        Ok(Some(envelope.data))
    }

    pub async fn report_progress(
        &self,
        lease_id: &str,
        lease_token: &str,
        progress: &Value,
    ) -> Result<()> {
        let body = serde_json::to_string(progress).context("序列化进度请求失败")?;
        let resp = self
            .http
            .post(self.endpoint(&format!("/leases/{lease_id}/progress")))
            .bearer_auth(&self.node_token)
            .header("X-Lease-Token", lease_token)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .context("上报进度失败")?;
        if !resp.status().is_success() {
            bail!("进度上报返回 {}", resp.status());
        }
        Ok(())
    }

    pub async fn submit_result(
        &self,
        lease_id: &str,
        lease_token: &str,
        result: &JudgeResult,
    ) -> Result<()> {
        let body = serde_json::to_string(result).context("序列化评测结果失败")?;
        let resp = self
            .http
            .post(self.endpoint(&format!("/leases/{lease_id}/result")))
            .bearer_auth(&self.node_token)
            .header("X-Lease-Token", lease_token)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .context("提交评测结果失败")?;
        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            bail!("评测结果回传失败 ({status}): {text}");
        }
        Ok(())
    }

    /// 带指数退避重试回传结果；全部失败时持久化到 `fallback_dir`，待重启或下轮回放。
    pub async fn submit_result_with_retry(
        &self,
        lease_id: &str,
        lease_token: &str,
        result: &JudgeResult,
        fallback_dir: &Path,
    ) -> bool {
        for attempt in 0..=PUSH_MAX_RETRIES {
            match self.submit_result(lease_id, lease_token, result).await {
                Ok(()) => return true,
                Err(err) => {
                    if attempt < PUSH_MAX_RETRIES {
                        let delay = Duration::from_secs(PUSH_RETRY_BASE_SECS << attempt);
                        warn!(
                            lease_id = %lease_id,
                            submission_id = %result.submission_id,
                            attempt = attempt + 1,
                            delay_secs = delay.as_secs(),
                            error = %err,
                            "结果 HTTP 回传失败，准备重试"
                        );
                        tokio::time::sleep(delay).await;
                    } else {
                        error!(
                            lease_id = %lease_id,
                            submission_id = %result.submission_id,
                            error = %err,
                            "结果 HTTP 回传耗尽重试，写入本地 fallback 文件"
                        );
                    }
                }
            }
        }
        persist_fallback_result(fallback_dir, lease_id, lease_token, result).await;
        false
    }

    /// 启动时回放上次未投递成功的本地 fallback 结果文件。
    pub async fn replay_fallback_results(&self, fallback_dir: &Path) {
        let mut entries = match tokio::fs::read_dir(fallback_dir).await {
            Ok(e) => e,
            Err(_) => return,
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = tokio::fs::read_to_string(&path).await else {
                continue;
            };
            let Ok(item) = serde_json::from_str::<FallbackSubmission>(&raw) else {
                let _ = tokio::fs::remove_file(&path).await;
                continue;
            };
            match self
                .submit_result(&item.lease_id, &item.lease_token, &item.result)
                .await
            {
                Ok(()) => {
                    info!(lease_id = %item.lease_id, "fallback 评测结果已补发成功");
                    let _ = tokio::fs::remove_file(&path).await;
                }
                Err(err) => {
                    warn!(lease_id = %item.lease_id, error = %err, "回放 fallback 结果失败，稍后保留");
                }
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
struct FallbackSubmission {
    lease_id: String,
    lease_token: String,
    result: JudgeResult,
}

async fn persist_fallback_result(
    fallback_dir: &Path,
    lease_id: &str,
    lease_token: &str,
    result: &JudgeResult,
) {
    if let Err(err) = tokio::fs::create_dir_all(fallback_dir).await {
        error!(error = %err, "创建 fallback 目录失败");
        return;
    }
    let payload = FallbackSubmission {
        lease_id: lease_id.to_string(),
        lease_token: lease_token.to_string(),
        result: result.clone(),
    };
    let Ok(json) = serde_json::to_string(&payload) else {
        return;
    };
    let path = fallback_dir.join(format!("{}.json", lease_id));
    if let Err(err) = tokio::fs::write(&path, json).await {
        error!(path = %path.display(), error = %err, "写入 fallback 结果文件失败");
    }
}

/// 构造当前节点心跳上报体（包含本地已安装的官方 4 镜像只读扫描结果）。
#[allow(clippy::too_many_arguments)]
pub async fn collect_heartbeat_request(
    docker: &Docker,
    instance_id: &str,
    metrics: &JudgeMetrics,
    cache_dir: &Path,
    work_dir: &Path,
    pools: &[String],
    allow_evaluator_network: bool,
    control: &DynamicRuntimeControl,
) -> HeartbeatRequest {
    let (orphan_containers, (cache_items, cache_bytes), (_, work_dir_bytes), official_images) = tokio::join!(
        crate::metrics::count_orphan_containers(docker, instance_id),
        crate::metrics::directory_stats(cache_dir, true),
        crate::metrics::directory_stats(work_dir, false),
        crate::docker::list_official_images(docker),
    );
    let snap = metrics.read_counts();
    HeartbeatRequest {
        judge_version: env!("CARGO_PKG_VERSION"),
        pools: pools.to_vec(),
        max_concurrent: control.effective_max_concurrent(),
        active_tasks: snap.active_tasks,
        completed_tasks_total: snap.completed_tasks_total,
        failed_tasks_total: snap.failed_tasks_total,
        orphan_containers,
        cache_items,
        cache_bytes,
        work_dir_bytes,
        allow_evaluator_network,
        official_images,
        arch: std::env::consts::ARCH,
        active_lease_ids: control.active_lease_ids(),
    }
}

/// 周期心跳协程：每 N 秒上报指标 + 续租 + 应用远程运营配置 + 触发已取消任务信号。
#[allow(clippy::too_many_arguments)]
pub async fn heartbeat_loop(
    client: AgentClient,
    docker: Docker,
    instance_id: String,
    metrics: Arc<JudgeMetrics>,
    cache_dir: std::path::PathBuf,
    work_dir: std::path::PathBuf,
    pools: Vec<String>,
    allow_evaluator_network: bool,
    default_interval_secs: u64,
    control: DynamicRuntimeControl,
) {
    loop {
        let interval = control.heartbeat_interval(default_interval_secs);
        tokio::time::sleep(interval).await;
        let req = collect_heartbeat_request(
            &docker,
            &instance_id,
            &metrics,
            &cache_dir,
            &work_dir,
            &pools,
            allow_evaluator_network,
            &control,
        )
        .await;
        match client.heartbeat(&req).await {
            Ok(resp) => {
                control.apply_desired(resp.desired_config);
                control.mark_cancelled(&resp.cancelled_lease_ids);
            }
            Err(err) => {
                warn!(error = %err, "向主站发送节点心跳失败，将在下一轮重试");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dynamic_control_clamps_concurrency_to_local_limit() {
        let ctrl = DynamicRuntimeControl::new(4);
        assert_eq!(ctrl.effective_max_concurrent(), 4);
        ctrl.apply_desired(DesiredConfig {
            max_concurrent: Some(2),
            draining: false,
            ..Default::default()
        });
        assert_eq!(ctrl.effective_max_concurrent(), 2);
        // 远程试图放大到超过本地上限时，强制夹紧到本地上限
        ctrl.apply_desired(DesiredConfig {
            max_concurrent: Some(16),
            draining: true,
            ..Default::default()
        });
        assert_eq!(ctrl.effective_max_concurrent(), 4);
        assert!(ctrl.is_draining());
    }

    #[test]
    fn dynamic_control_triggers_lease_cancellation() {
        let ctrl = DynamicRuntimeControl::new(2);
        let flag = ctrl.register_lease("lease-1");
        assert!(!flag.load(Ordering::Relaxed));
        ctrl.mark_cancelled(&["lease-1".to_string()]);
        assert!(flag.load(Ordering::Relaxed));
        ctrl.unregister_lease("lease-1");
        assert!(ctrl.active_lease_ids().is_empty());
    }

    #[tokio::test]
    async fn progress_sink_wait_cancelled_wakes_via_notify() {
        let ctrl = DynamicRuntimeControl::new(1);
        let (flag, notify) = ctrl.register_lease_with_notify("lease-notify");
        let client = AgentClient::new("http://127.0.0.1:9", "tok").unwrap();
        let sink = HttpProgressSink {
            client,
            lease_id: "lease-notify".to_string(),
            lease_token: "lease-tok".to_string(),
            cancelled: flag,
            cancel_notify: notify,
        };
        let waiter = tokio::spawn(async move {
            sink.wait_cancelled().await;
        });
        tokio::task::yield_now().await;
        ctrl.mark_cancelled(&["lease-notify".to_string()]);
        tokio::time::timeout(Duration::from_millis(200), waiter)
            .await
            .expect("wait_cancelled 应在 mark_cancelled 后立即唤醒")
            .unwrap();
    }

    #[tokio::test]
    async fn agent_client_handshake_poll_heartbeat_submit_roundtrip() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..4 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                assert!(
                    req.contains("authorization: Bearer node-secret-token")
                        || req.contains("Authorization: Bearer node-secret-token")
                );
                let first_line = req.lines().next().unwrap_or("");
                let (status, body) = if first_line.starts_with("POST /api/v1/judge-agent/handshake")
                {
                    (
                        "200 OK",
                        r#"{"data":{"node_id":"node-1","name":"demo","scope":"scoped","desired_config":{"status":"active","max_concurrent":2,"draining":false,"heartbeat_interval_sec":5}}}"#,
                    )
                } else if first_line.starts_with("POST /api/v1/judge-agent/poll") {
                    ("204 No Content", "")
                } else if first_line.starts_with("POST /api/v1/judge-agent/heartbeat") {
                    (
                        "200 OK",
                        r#"{"data":{"desired_config":{"status":"active","max_concurrent":1,"draining":true,"heartbeat_interval_sec":10},"cancelled_lease_ids":["lease-42"]}}"#,
                    )
                } else if first_line.starts_with("POST /api/v1/judge-agent/leases/lease-42/result")
                {
                    assert!(req.to_lowercase().contains("x-lease-token: lease-tok-42"));
                    ("200 OK", r#"{"data":{"accepted":true}}"#)
                } else {
                    ("404 Not Found", r#"{"error":"unexpected"}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let client =
            AgentClient::new(format!("http://{addr}"), "node-secret-token".to_string()).unwrap();
        let hb = HeartbeatRequest {
            judge_version: "0.1.0",
            pools: vec!["oi-native".to_string()],
            max_concurrent: 2,
            active_tasks: 0,
            completed_tasks_total: 0,
            failed_tasks_total: 0,
            orphan_containers: 0,
            cache_items: 0,
            cache_bytes: 0,
            work_dir_bytes: 0,
            allow_evaluator_network: false,
            official_images: BTreeMap::new(),
            arch: "x86_64",
            active_lease_ids: vec![],
        };

        let hs = client.handshake(&hb).await.unwrap();
        assert_eq!(hs.node_id, "node-1");
        assert_eq!(hs.desired_config.max_concurrent, Some(2));

        let polled = client.poll(1000).await.unwrap();
        assert!(polled.is_none());

        let hb_resp = client.heartbeat(&hb).await.unwrap();
        assert!(hb_resp.desired_config.draining);
        assert_eq!(hb_resp.cancelled_lease_ids, vec!["lease-42".to_string()]);

        let result = JudgeResult::timeout("sub-1", "ok", Some(0));
        client
            .submit_result("lease-42", "lease-tok-42", &result)
            .await
            .unwrap();

        server.await.unwrap();
    }
}
