//! 传统 OI 题的原生 C/C++ 执行器。
//!
//! OI 任务使用固定的受信编译镜像；题包中的输入/输出文件只在 judge 进程中
//! 读取，用户代码不会获得题包目录。每个测试点使用一次性容器，因此一个测试点
//! 不能通过文件、环境变量或进程状态影响后续测试点。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use bollard::Docker;
use tracing::warn;

use super::docker_exec::{
    create_container, exec_with_stdin, exec_without_stdin, exec_without_stdin_with_output_limit,
};
use crate::oi::{score_submission, OiCase, OiCaseResult, OiCheckerType, OiRuntimeConfig, OiStatus};
use crate::sandbox::cleanup::remove_container_force;
use crate::sandbox::container::{
    extract_zip_entries_from_file, inject_files_with_modes_to_container, ZipEntry,
};
use crate::types::{JudgeResult, JudgeTask};

/// 用户源码上限。题包和 MQ 已有大小限制，judge 侧仍保留最后一道边界。
const MAX_SOURCE_BYTES: usize = 4 * 1024 * 1024;
/// 编译不计入题目运行时限，但必须有独立上限，避免编译器被卡死。
const COMPILE_TIMEOUT: Duration = Duration::from_secs(10);

/// 自测文本比较只忽略行末空白与末尾空行；行内空格仍参与比较。
pub(crate) fn check_self_test_output(expected: &[u8], actual: &[u8]) -> bool {
    fn normalized(bytes: &[u8]) -> Vec<&[u8]> {
        let mut lines: Vec<&[u8]> = bytes
            .split(|byte| *byte == b'\n')
            .map(|line| {
                let mut end = line.len();
                while end > 0 && matches!(line[end - 1], b' ' | b'\t' | b'\r') {
                    end -= 1;
                }
                &line[..end]
            })
            .collect();
        while lines.last().is_some_and(|line| line.is_empty()) {
            lines.pop();
        }
        lines
    }
    normalized(expected) == normalized(actual)
}

/// 分开截断 stdout/stderr；字节边界使用 UTF-8 lossy，避免切片 panic。
pub(crate) fn limited_output(bytes: &[u8]) -> (String, bool) {
    const LIMIT: usize = 8 * 1024;
    (
        String::from_utf8_lossy(&bytes[..bytes.len().min(LIMIT)]).into_owned(),
        bytes.len() > LIMIT,
    )
}
enum CaseOutcome {
    Result(OiCaseResult),
    NeedsChecker {
        result: OiCaseResult,
        output: Vec<u8>,
    },
    SystemError,
}

/// 执行一个 OI 任务。`trusted_image` 只能来自 Worker 配置，绝不从题目或 MQ
/// 消息中读取。
pub async fn evaluate_native(
    docker: &Docker,
    task: &JudgeTask,
    support_package: &Path,
    trusted_image: &str,
    cpu_limit_millicores: u64,
    instance_id: &str,
    progress_sink: Option<&crate::agent::HttpProgressSink>,
) -> Result<JudgeResult> {
    let runtime_config = task
        .runtime_config
        .as_oi()
        .context("OI runner 收到非 OI runtime_config")?;
    if task.judge_type != "oi" {
        bail!("OI runner 收到不匹配的 judge_type: {}", task.judge_type);
    }
    if runtime_config
        .scoring_version
        .is_some_and(|version| version != 2)
    {
        return Ok(system_error_result(task, "OI 评分协议不匹配，请重测"));
    }
    if runtime_config.self_test.is_some() && task.task_kind.as_deref() != Some("self_test") {
        return Ok(system_error_result(task, "正式评测禁止自测模式"));
    }
    if task.code.len() > MAX_SOURCE_BYTES {
        return Ok(system_error_result(task, "提交源码超过 OI runner 限制"));
    }
    if !runtime_config.languages.iter().any(|language| {
        matches!(
            (language, task.language.as_str()),
            (crate::oi::OiLanguage::C, "c") | (crate::oi::OiLanguage::Cpp, "cc")
        )
    }) {
        return Ok(system_error_result(
            task,
            "提交语言不在题目允许的语言列表中",
        ));
    }
    let progress = super::progress::ProgressReporter::new(task, progress_sink, runtime_config);
    progress.phase("compiling").await;
    let support_package_path = support_package.to_path_buf();
    let entries =
        tokio::task::spawn_blocking(move || extract_zip_entries_from_file(&support_package_path))
            .await
            .context("OI 支持包解压后台任务失败")?
            .context("读取 OI 支持包失败")?;
    let files = index_files(entries)?;
    validate_references(runtime_config, &files)?;
    let checker_source = if runtime_config.checker.kind == OiCheckerType::Testlib {
        Some(
            files
                .get(runtime_config.checker.path.as_deref().unwrap_or_default())
                .context("testlib checker 文件索引丢失")?,
        )
    } else {
        None
    };

    let started = Instant::now();
    let executable = match compile_native_program(
        docker,
        task,
        runtime_config,
        &files,
        trusted_image,
        cpu_limit_millicores,
        instance_id,
        &progress,
    )
    .await?
    {
        Ok(bytes) => bytes,
        Err(diagnostics) => {
            if progress.is_cancelled() {
                return Ok(cancelled_oi_result(
                    task,
                    None,
                    Some(started.elapsed().as_millis() as u64),
                ));
            }
            let mut result = super::OiEvaluation {
                status: OiStatus::CompileError,
                score: 0,
                subtasks: vec![],
            }
            .to_judge_result(&task.submission_id, task.rejudge_seq, None, None);
            result.details["oi"]["compile_error"] = serde_json::json!(diagnostics);
            return Ok(result);
        }
    };
    if progress.is_cancelled() {
        return Ok(cancelled_oi_result(
            task,
            None,
            Some(started.elapsed().as_millis() as u64),
        ));
    }
    let checker_extra_files = if checker_source.is_some() {
        selected_checker_runtime_files(runtime_config, &files)
    } else {
        HashMap::new()
    };
    let checker_executable = if let Some(checker_src) = checker_source {
        match compile_native_checker(
            docker,
            &checker_extra_files,
            checker_src,
            trusted_image,
            cpu_limit_millicores,
            instance_id,
            &progress,
        )
        .await?
        {
            Ok(bytes) => Some(bytes),
            Err(_) => {
                if progress.is_cancelled() {
                    return Ok(cancelled_oi_result(
                        task,
                        None,
                        Some(started.elapsed().as_millis() as u64),
                    ));
                }
                return Ok(system_error_result(task, "OI checker 编译失败"));
            }
        }
    } else {
        None
    };
    if progress.is_cancelled() {
        return Ok(cancelled_oi_result(
            task,
            None,
            Some(started.elapsed().as_millis() as u64),
        ));
    }
    let mut case_results = Vec::new();
    let order = crate::oi::subtask_execution_order(runtime_config)
        .map_err(|error| anyhow::anyhow!("OI 子任务依赖无效: {error}"))?;
    let mut passed = HashSet::new();
    let mut failed = HashSet::new();
    for subtask_index in order {
        let subtask = &runtime_config.subtasks[subtask_index];
        if subtask
            .depends_on
            .iter()
            .any(|dependency| failed.contains(dependency.as_str()))
        {
            // 依赖失败的子任务不启动任何测试点；scorer 会将其记录为 IGN，
            // 同时避免把被跳过测试点的资源消耗计入总评测时间。
            failed.insert(subtask.id.as_str());
            continue;
        }
        let mut subtask_passed = true;
        let maximums = subtask.case_max_scores();
        for (case_index, case) in subtask.cases.iter().enumerate() {
            let case_id = case
                .id
                .clone()
                .unwrap_or_else(|| format!("{}_{}", subtask.id, case_index + 1));
            if progress.is_cancelled() {
                let result = super::cancelled_case(case);
                progress
                    .finish_case(&subtask.id, &case_id, &result, maximums[case_index])
                    .await;
                case_results.push(result);
                subtask_passed = false;
                continue;
            }
            progress.start_case(&subtask.id, &case_id).await;
            let outcome = run_case(
                docker,
                task,
                runtime_config,
                subtask.time_limit_ms,
                subtask.memory_limit_mb,
                case,
                files.get(&case.input).context("OI 输入文件索引丢失")?,
                files.get(&case.output).context("OI 输出文件索引丢失")?,
                &files,
                checker_executable.as_deref(),
                &checker_extra_files,
                trusted_image,
                cpu_limit_millicores,
                instance_id,
                &executable,
                &progress,
                maximums[case_index],
            )
            .await?;
            match outcome {
                CaseOutcome::Result(result) => {
                    progress
                        .finish_case(&subtask.id, &case_id, &result, maximums[case_index])
                        .await;
                    let case_failed = result.status != OiStatus::Accepted;
                    case_results.push(result);
                    if case_failed {
                        subtask_passed = false;
                    }
                    if subtask.should_stop(&case_results) {
                        break;
                    }
                }
                CaseOutcome::SystemError => {
                    return Ok(system_error_result(task, "OI checker 执行失败"))
                }
                CaseOutcome::NeedsChecker { .. } => {
                    return Ok(system_error_result(task, "testlib checker 未完成隔离执行"))
                }
            }
        }
        if subtask_passed {
            passed.insert(subtask.id.as_str());
        } else {
            failed.insert(subtask.id.as_str());
        }
        if case_results
            .iter()
            .any(|result| result.status == OiStatus::CompileError)
        {
            break;
        }
    }

    let evaluation = score_submission(runtime_config, &case_results)
        .map_err(|error| anyhow::anyhow!("OI 结果计分失败: {error}"))?;
    let elapsed_ms = Some(started.elapsed().as_millis() as u64);
    if progress.is_cancelled() || evaluation.status == OiStatus::Ignored {
        return Ok(cancelled_oi_result(task, Some(&evaluation), elapsed_ms));
    }
    Ok(evaluation.to_judge_result(&task.submission_id, task.rejudge_seq, elapsed_ms, None))
}

/// 构造被取消的 OI 评测结果：统一标记为 cancelled + platform_error + 0 分，
/// 同步修正 details.oi.verdict/score，避免残留 AC 或 CE。
fn cancelled_oi_result(
    task: &JudgeTask,
    evaluation: Option<&crate::oi::OiEvaluation>,
    elapsed_ms: Option<u64>,
) -> JudgeResult {
    let mut result = if let Some(eval) = evaluation {
        let mut r = eval.to_judge_result(&task.submission_id, task.rejudge_seq, elapsed_ms, None);
        r.score = 0;
        r.details["oi_status"] = serde_json::json!(OiStatus::Ignored);
        r.details["oi"]["verdict"] = serde_json::json!(OiStatus::Ignored);
        r.details["oi"]["score"] = serde_json::json!(0);
        r
    } else {
        let mut r = crate::oi::OiEvaluation {
            status: OiStatus::Ignored,
            score: 0,
            subtasks: vec![],
        }
        .to_judge_result(&task.submission_id, task.rejudge_seq, elapsed_ms, None);
        r.score = 0;
        r
    };
    result.status = "cancelled".to_string();
    result.output = "评测已取消".to_string();
    result.result_kind = Some("platform_error".to_string());
    result
}

/// OI 一次性容器 RAII 守卫：任务因看门狗超时、取消或 panic 被 drop 时异步强制清理容器，
/// 防止 `sleep infinity` 容器滞留宿主机。
struct OiContainerGuard {
    docker: Docker,
    id: Option<String>,
    label: &'static str,
}

impl OiContainerGuard {
    fn new(docker: &Docker, id: String, label: &'static str) -> Self {
        Self {
            docker: docker.clone(),
            id: Some(id),
            label,
        }
    }

    fn id(&self) -> &str {
        self.id.as_deref().unwrap_or("")
    }

    async fn destroy(mut self) {
        if let Some(id) = self.id.take() {
            if !remove_container_force(&self.docker, &id).await {
                warn!(container_id = %id, "{}清理失败", self.label);
            }
        }
    }
}

impl Drop for OiContainerGuard {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            let docker = self.docker.clone();
            let label = self.label;
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    if !remove_container_force(&docker, &id).await {
                        warn!(container_id = %id, "{}异常中止后强制清理失败", label);
                    }
                });
            }
        }
    }
}

pub(crate) fn system_error_result(task: &JudgeTask, reason: &str) -> JudgeResult {
    // 详细原因只写 worker 日志；结果消息不把镜像、路径或内部错误泄露给用户。
    warn!(submission_id = %task.submission_id, reason, "OI 任务无法执行");
    if let Some(config) = task.runtime_config.as_oi() {
        let case_results = config
            .subtasks
            .iter()
            .flat_map(|subtask| subtask.cases.iter())
            .map(|case| OiCaseResult {
                stdout: None,
                stderr: None,
                stdout_truncated: None,
                stderr_truncated: None,
                score: None,
                max_score: None,
                case_id: Some(case.input.clone()),
                input: case.input.clone(),
                status: OiStatus::SystemError,
                time_ms: None,
                memory_kb: None,
                cpu_time_ms: None,
                wall_time_ms: None,
                equivalent_time_ms: None,
                fuel_consumed: None,
                fuel_budget: None,
                termination_reason: None,
            })
            .collect::<Vec<_>>();
        if let Ok(evaluation) = score_submission(config, &case_results) {
            return evaluation.to_judge_result(&task.submission_id, task.rejudge_seq, None, None);
        }
    }
    crate::oi::OiEvaluation {
        status: OiStatus::SystemError,
        score: 0,
        subtasks: Vec::new(),
    }
    .to_judge_result(&task.submission_id, task.rejudge_seq, None, None)
}

pub(super) fn index_files(entries: Vec<ZipEntry>) -> Result<HashMap<String, Vec<u8>>> {
    let mut files = HashMap::with_capacity(entries.len());
    for entry in entries {
        if entry.is_dir {
            continue;
        }
        if files.insert(entry.file_name.clone(), entry.data).is_some() {
            bail!("OI 支持包包含重复文件: {}", entry.file_name);
        }
    }
    Ok(files)
}

pub(super) fn validate_references(
    config: &OiRuntimeConfig,
    files: &HashMap<String, Vec<u8>>,
) -> Result<()> {
    for subtask in &config.subtasks {
        for case in &subtask.cases {
            if !files.contains_key(&case.input) {
                bail!("OI 输入文件不存在: {}", case.input);
            }
            if !files.contains_key(&case.output) {
                bail!("OI 输出文件不存在: {}", case.output);
            }
        }
    }
    if config.checker.kind == OiCheckerType::Testlib {
        let path = config
            .checker
            .path
            .as_deref()
            .context("testlib checker 缺少路径")?;
        if !files.contains_key(path) {
            bail!("OI testlib checker 文件不存在: {path}");
        }
    }
    for path in config
        .compile_extra_files
        .iter()
        .chain(config.checker_extra_files.iter())
        .chain(config.user_extra_files.iter())
    {
        if !files.contains_key(path) {
            bail!("OI extra file 不存在: {path}");
        }
    }
    Ok(())
}

fn user_compile_file_paths(config: &OiRuntimeConfig) -> Vec<&str> {
    let mut seen = HashSet::new();
    config
        .compile_extra_files
        .iter()
        .chain(config.user_extra_files.iter())
        .filter_map(|path| seen.insert(path.as_str()).then_some(path.as_str()))
        .collect()
}

fn selected_user_compile_files(
    config: &OiRuntimeConfig,
    files: &HashMap<String, Vec<u8>>,
) -> HashMap<String, Vec<u8>> {
    let paths = user_compile_file_paths(config);
    selected_extra_files_from_paths(paths, files)
}

fn selected_user_runtime_files(
    config: &OiRuntimeConfig,
    files: &HashMap<String, Vec<u8>>,
) -> HashMap<String, Vec<u8>> {
    selected_extra_files_from_paths(config.user_extra_files.iter().map(String::as_str), files)
}

fn selected_checker_compile_files(
    config: &OiRuntimeConfig,
    files: &HashMap<String, Vec<u8>>,
) -> HashMap<String, Vec<u8>> {
    let mut seen = HashSet::new();
    let paths = config
        .compile_extra_files
        .iter()
        .chain(config.checker_extra_files.iter())
        .filter_map(|path| seen.insert(path.as_str()).then_some(path.as_str()))
        .collect::<Vec<_>>();
    selected_extra_files_from_paths(paths, files)
}

/// 本地 Docker 后端下，checker 运行容器同样需要注入 `checker_extra_files`。
fn selected_checker_runtime_files(
    config: &OiRuntimeConfig,
    files: &HashMap<String, Vec<u8>>,
) -> HashMap<String, Vec<u8>> {
    selected_checker_compile_files(config, files)
}

fn selected_extra_files_from_paths<'a>(
    paths: impl IntoIterator<Item = &'a str>,
    files: &HashMap<String, Vec<u8>>,
) -> HashMap<String, Vec<u8>> {
    let mut selected = HashMap::new();
    // 保留题包原路径，便于题目显式 include `testdata/foo.h`；Hydro 同时把
    // checker_extra_files/user_extra_files 按 basename 注入工作目录，兼容常见
    // `#include "foo.h"` 写法。先写完整路径，再补 basename，避免一个真实的
    // 根级文件被嵌套文件的别名覆盖。
    let paths = paths.into_iter().collect::<Vec<_>>();
    for path in &paths {
        if let Some(data) = files.get(*path) {
            selected.insert((*path).to_string(), data.clone());
        }
    }
    for path in paths {
        let Some(name) = path.rsplit('/').next() else {
            continue;
        };
        if name != path && !selected.contains_key(name) {
            if let Some(data) = files.get(path) {
                selected.insert(name.to_string(), data.clone());
            }
        }
    }
    selected
}

/// 共享一次容器编译流程：注入文件、执行编译命令并提取可执行产物。
#[allow(clippy::too_many_arguments)]
async fn compile_in_container(
    docker: &Docker,
    extra_files: HashMap<String, Vec<u8>>,
    source_name: &str,
    source_bytes: &[u8],
    compile_cmd: Vec<String>,
    output_path: &str,
    image: &str,
    cpu_limit: u64,
    instance: &str,
    progress: &super::progress::ProgressReporter,
    failure_label: &str,
) -> Result<Result<Vec<u8>, String>> {
    let container = OiContainerGuard::new(
        docker,
        create_container(docker, image, 512, cpu_limit, instance).await?,
        "OI 编译容器",
    );
    let container_id = container.id().to_string();
    let compile = async {
        // 将所有编译辅助文件与源码合并为单次 tar 注入，避免 N+1 次串行 docker exec。
        let mut batch: Vec<(&str, &[u8], u32)> = Vec::with_capacity(extra_files.len() + 1);
        for (path, bytes) in &extra_files {
            batch.push((path.as_str(), bytes.as_slice(), 0o644));
        }
        batch.push((source_name, source_bytes, 0o644));
        inject_files_with_modes_to_container(docker, &container_id, &batch).await?;
        let response =
            exec_without_stdin(docker, &container_id, compile_cmd, COMPILE_TIMEOUT).await?;
        if response.exit_code != 0 || response.output.output_limited {
            let mut diagnostics = response.output.stderr;
            diagnostics.extend(response.output.stdout);
            return Ok(Err(limited_output(&diagnostics).0));
        }
        // Docker archive API 不读取运行时 tmpfs；通过容器自己的挂载命名空间取回。
        let artifact = exec_without_stdin_with_output_limit(
            docker,
            &container_id,
            vec!["cat".into(), output_path.into()],
            COMPILE_TIMEOUT,
            64 * 1024 * 1024,
        )
        .await?;
        anyhow::ensure!(!artifact.output.output_limited, "编译产物超过 64 MiB");
        anyhow::ensure!(
            artifact.exit_code == 0 && !artifact.output.stdout.is_empty(),
            "编译成功但无法读取可执行产物"
        );
        Ok(Ok(artifact.output.stdout))
    };
    let result = tokio::select! {
        result = compile => result,
        _ = progress.wait_cancelled() => Ok(Err("编译已取消".to_string())),
    };
    let _ = failure_label;
    container.destroy().await;
    result
}

fn checker_compile_command() -> Vec<String> {
    vec![
        "g++".to_string(),
        "-std=c++11".to_string(),
        "-O2".to_string(),
        "-Wall".to_string(),
        "-pipe".to_string(),
        "-I".to_string(),
        "/workspace".to_string(),
        "/workspace/checker.cpp".to_string(),
        "-o".to_string(),
        "/workspace/checker".to_string(),
    ]
}

/// 独立编译一次，再把产物注入各测试点的一次性运行容器。
#[allow(clippy::too_many_arguments)]
async fn compile_native_program(
    docker: &Docker,
    task: &JudgeTask,
    config: &OiRuntimeConfig,
    files: &HashMap<String, Vec<u8>>,
    image: &str,
    cpu_limit: u64,
    instance: &str,
    progress: &super::progress::ProgressReporter,
) -> Result<Result<Vec<u8>, String>> {
    let (compiler, standard, source) = if task.language == "c" {
        ("gcc", "c99", "main.c")
    } else {
        ("g++", "c++11", "main.cpp")
    };
    let compile_cmd = vec![
        compiler.into(),
        format!("-std={standard}"),
        "-O2".into(),
        "-Wall".into(),
        "-pipe".into(),
        format!("/workspace/{source}"),
        "-o".into(),
        "/workspace/main".into(),
    ];
    compile_in_container(
        docker,
        selected_user_compile_files(config, files),
        source,
        task.code.as_bytes(),
        compile_cmd,
        "/workspace/main",
        image,
        cpu_limit,
        instance,
        progress,
        "OI 编译容器",
    )
    .await
}

/// testlib checker 整份提交只编译一次，避免 N 个测试点重复执行 N 次 g++ 编译。
#[allow(clippy::too_many_arguments)]
async fn compile_native_checker(
    docker: &Docker,
    checker_extra_files: &HashMap<String, Vec<u8>>,
    checker_source: &[u8],
    image: &str,
    cpu_limit: u64,
    instance: &str,
    progress: &super::progress::ProgressReporter,
) -> Result<Result<Vec<u8>, String>> {
    compile_in_container(
        docker,
        checker_extra_files.clone(),
        "checker.cpp",
        checker_source,
        checker_compile_command(),
        "/workspace/checker",
        image,
        cpu_limit,
        instance,
        progress,
        "OI checker 编译容器",
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_case(
    docker: &Docker,
    task: &JudgeTask,
    config: &OiRuntimeConfig,
    subtask_time_limit_ms: Option<u64>,
    subtask_memory_limit_mb: Option<u64>,
    case: &OiCase,
    input: &[u8],
    expected: &[u8],
    files: &HashMap<String, Vec<u8>>,
    checker_executable: Option<&[u8]>,
    checker_extra_files: &HashMap<String, Vec<u8>>,
    trusted_image: &str,
    cpu_limit_millicores: u64,
    instance_id: &str,
    executable: &[u8],
    progress: &super::progress::ProgressReporter,
    maximum: f64,
) -> Result<CaseOutcome> {
    let time_limit_ms = case
        .time_limit_ms
        .or(subtask_time_limit_ms)
        .unwrap_or(config.time_limit_ms)
        .max(1);
    let memory_limit_mb = case
        .memory_limit_mb
        .or(subtask_memory_limit_mb)
        .unwrap_or(config.memory_limit_mb)
        .clamp(1, 512);

    let container = OiContainerGuard::new(
        docker,
        create_container(
            docker,
            trusted_image,
            memory_limit_mb,
            cpu_limit_millicores,
            instance_id,
        )
        .await?,
        "OI 测试点容器",
    );
    let container_id = container.id().to_string();
    let execution = run_case_in_container(
        docker,
        &container_id,
        task,
        config,
        case,
        input,
        expected,
        files,
        time_limit_ms,
        executable,
    );
    let result = tokio::select! {
        result=execution=>result,
        _=progress.wait_cancelled()=>Ok(CaseOutcome::Result(super::cancelled_case(case))),
    };
    container.destroy().await;
    match result? {
        CaseOutcome::NeedsChecker { mut result, output } => {
            let Some(checker_executable) = checker_executable else {
                return Ok(CaseOutcome::SystemError);
            };
            let (status, points) = run_checker(
                docker,
                trusted_image,
                memory_limit_mb,
                cpu_limit_millicores,
                instance_id,
                checker_executable,
                checker_extra_files,
                input,
                expected,
                &output,
                time_limit_ms,
                maximum,
            )
            .await
            .unwrap_or_else(|error| {
                warn!(error = %error, "testlib checker 容器执行失败");
                (OiStatus::SystemError, None)
            });
            result.status = status;
            result.score = points;
            Ok(CaseOutcome::Result(result))
        }
        other => Ok(other),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_case_in_container(
    docker: &Docker,
    container_id: &str,
    _task: &JudgeTask,
    config: &OiRuntimeConfig,
    case: &OiCase,
    input: &[u8],
    expected: &[u8],
    files: &HashMap<String, Vec<u8>>,
    time_limit_ms: u64,
    executable: &[u8],
) -> Result<CaseOutcome> {
    let file_io = file_io_names(config.filename.as_deref())?;
    let runtime_files = selected_user_runtime_files(config, files);
    // 将辅助文件、可选文件输入与可执行二进制（直接以 0o700 模式打包）合并为单次 tar 注入，
    // 消除 N+1 次串行注入与额外的 `chmod 700` docker exec。
    let mut batch: Vec<(&str, &[u8], u32)> = Vec::with_capacity(runtime_files.len() + 2);
    for (path, data) in &runtime_files {
        batch.push((path.as_str(), data.as_slice(), 0o644));
    }
    if let Some((input_name, _)) = &file_io {
        batch.push((input_name.as_str(), input, 0o644));
    }
    batch.push(("main", executable, 0o700));
    inject_files_with_modes_to_container(docker, container_id, &batch)
        .await
        .context("批量注入 OI 运行时文件与可执行产物失败")?;
    let started = Instant::now();
    let execution = exec_with_stdin(
        docker,
        container_id,
        vec!["/workspace/main".to_string()],
        if file_io.is_some() { &[] } else { input },
        Duration::from_millis(time_limit_ms),
    )
    .await?;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let mut file_output_limited = false;
    let mut file_output_error = false;
    let actual_output = if let Some((_, output_name)) = &file_io {
        if execution.output.output_limited
            || execution.timed_out
            || execution.oom_killed
            || execution.exit_code != 0
        {
            Vec::new()
        } else {
            let output = exec_without_stdin(
                docker,
                container_id,
                vec!["cat".to_string(), format!("/workspace/{output_name}")],
                Duration::from_secs(10),
            )
            .await?;
            file_output_limited = output.output.output_limited;
            file_output_error = output.exit_code != 0;
            output.output.stdout
        }
    } else {
        execution.output.stdout.clone()
    };
    let status = if execution.output.output_limited || file_output_limited {
        OiStatus::OutputLimitExceeded
    } else if execution.timed_out {
        OiStatus::TimeLimitExceeded
    } else if execution.oom_killed {
        OiStatus::MemoryLimitExceeded
    } else if execution.exit_code != 0 {
        OiStatus::RuntimeError
    } else if file_output_error {
        // 仅当用户程序正常退出（exit_code == 0）却未生成约定的 `<filename>.out` 时，
        // 归为传统 OI 的格式错误；非零退出（崩溃/异常）优先判定为运行时错误。
        OiStatus::FormatError
    } else if if let Some(mode) = config.self_test.as_ref() {
        !mode.no_compare_inputs.contains(&case.input)
            && !check_self_test_output(expected, &actual_output)
    } else {
        config.checker.kind != OiCheckerType::Testlib
            && !check_output(config.checker.kind, expected, &actual_output)
    } {
        OiStatus::WrongAnswer
    } else {
        OiStatus::Accepted
    };
    let result = OiCaseResult {
        stdout: config
            .self_test
            .as_ref()
            .map(|_| limited_output(&actual_output).0),
        stderr: config
            .self_test
            .as_ref()
            .map(|_| limited_output(&execution.output.stderr).0),
        stdout_truncated: config
            .self_test
            .as_ref()
            .map(|_| limited_output(&actual_output).1),
        stderr_truncated: config
            .self_test
            .as_ref()
            .map(|_| limited_output(&execution.output.stderr).1),
        score: None,
        max_score: None,
        case_id: Some(case.input.clone()),
        input: case.input.clone(),
        status,
        time_ms: Some(elapsed_ms),
        memory_kb: None,
        cpu_time_ms: None,
        wall_time_ms: Some(elapsed_ms),
        equivalent_time_ms: Some(elapsed_ms),
        fuel_consumed: None,
        fuel_budget: None,
        termination_reason: None,
    };
    if config.checker.kind == OiCheckerType::Testlib && result.status == OiStatus::Accepted {
        Ok(CaseOutcome::NeedsChecker {
            result,
            output: actual_output,
        })
    } else {
        Ok(CaseOutcome::Result(result))
    }
}

fn file_io_names(filename: Option<&str>) -> Result<Option<(String, String)>> {
    let Some(filename) = filename else {
        return Ok(None);
    };
    if filename.is_empty()
        || filename.len() > 64
        || !filename
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        bail!("OI filename 含非法字符");
    }
    Ok(Some((format!("{filename}.in"), format!("{filename}.out"))))
}

#[allow(clippy::too_many_arguments)]
async fn run_checker(
    docker: &Docker,
    trusted_image: &str,
    memory_limit_mb: u64,
    cpu_limit_millicores: u64,
    instance_id: &str,
    checker_executable: &[u8],
    checker_extra_files: &HashMap<String, Vec<u8>>,
    input: &[u8],
    expected: &[u8],
    actual: &[u8],
    time_limit_ms: u64,
    maximum: f64,
) -> Result<(OiStatus, Option<f64>)> {
    // checker 在与用户程序完全不同的一次性容器中运行。即使用户程序创建了
    // 后台进程，也无法修改 checker 的二进制、答案或用户输出文件。
    let container = OiContainerGuard::new(
        docker,
        create_container(
            docker,
            trusted_image,
            memory_limit_mb,
            cpu_limit_millicores,
            instance_id,
        )
        .await?,
        "testlib checker 容器",
    );
    let container_id = container.id().to_string();
    let result = async {
        // 先追加 checker 辅助文件，再追加已编译的 checker（0o700）与输入/答案/输出到同一个 tar 流：
        // 既保障运行期可读 checker_extra_files、防止辅助文件覆盖核心评测文件，
        // 又把 N+4 次串行注入 + chmod 700 exec 压缩为 1 次 docker exec。
        let mut batch: Vec<(&str, &[u8], u32)> = Vec::with_capacity(checker_extra_files.len() + 4);
        for (path, data) in checker_extra_files {
            batch.push((path.as_str(), data.as_slice(), 0o644));
        }
        batch.push(("checker", checker_executable, 0o700));
        batch.push(("checker.in", input, 0o644));
        batch.push(("checker.ans", expected, 0o644));
        batch.push(("checker.out", actual, 0o644));
        inject_files_with_modes_to_container(docker, &container_id, &batch)
            .await
            .context("批量注入 testlib checker 与评测文件失败")?;
        let checker = exec_without_stdin(
            docker,
            &container_id,
            vec![
                "/workspace/checker".to_string(),
                "/workspace/checker.in".to_string(),
                "/workspace/checker.out".to_string(),
                "/workspace/checker.ans".to_string(),
            ],
            Duration::from_millis(time_limit_ms.max(1)),
        )
        .await?;
        if checker.output.output_limited {
            Ok((OiStatus::SystemError, None))
        } else {
            Ok(super::testlib_points(
                Some(checker.exit_code),
                &checker.output.stderr,
                maximum,
            ))
        }
    }
    .await;
    container.destroy().await;
    result
}

pub(crate) fn check_output(checker: OiCheckerType, expected: &[u8], actual: &[u8]) -> bool {
    match checker {
        OiCheckerType::Strict => expected == actual,
        // default 与常见 wcmp 语义一致：忽略空白的具体形式与末尾空白，保留 token
        // 的字节内容，避免 UTF-8 转换带来的替换字符误判。
        OiCheckerType::Default => tokens(expected).eq(tokens(actual)),
        OiCheckerType::Testlib => false,
    }
}

fn tokens(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    bytes
        .split(|byte| byte.is_ascii_whitespace())
        .filter(|token| !token.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn default_checker_ignores_whitespace() {
        assert!(check_output(
            OiCheckerType::Default,
            b"1  2\n3\n",
            b"1\t2 3 \n"
        ));
        assert!(!check_output(OiCheckerType::Default, b"1 2", b"1 3"));
    }

    #[test]
    fn strict_checker_compares_bytes() {
        assert!(check_output(OiCheckerType::Strict, b"ok\n", b"ok\n"));
        assert!(!check_output(OiCheckerType::Strict, b"ok\n", b"ok"));
    }

    #[test]
    fn checker_extra_files_are_not_injected_into_user_compile() {
        let config: OiRuntimeConfig = serde_json::from_value(json!({
            "backend": "native",
            "languages": ["cc"],
            "time_limit_ms": 1000,
            "memory_limit_mb": 256,
            "checker": { "type": "testlib", "path": "checker.cpp" },
            "compile_extra_files": ["common.h"],
            "checker_extra_files": ["judge.h"],
            "user_extra_files": ["user.h"],
            "subtasks": [{
                "id": "all",
                "score": 100,
                "cases": [{ "input": "1.in", "output": "1.out" }]
            }]
        }))
        .unwrap();
        let files = HashMap::from([
            ("common.h".to_string(), b"common".to_vec()),
            ("judge.h".to_string(), b"judge".to_vec()),
            ("user.h".to_string(), b"user".to_vec()),
        ]);
        let user = selected_user_compile_files(&config, &files);
        let checker = selected_checker_compile_files(&config, &files);
        let checker_runtime = selected_checker_runtime_files(&config, &files);
        assert!(user.contains_key("common.h"));
        assert!(user.contains_key("user.h"));
        assert!(!user.contains_key("judge.h"));
        assert!(checker.contains_key("common.h"));
        assert!(checker.contains_key("judge.h"));
        assert!(!checker.contains_key("user.h"));
        assert_eq!(checker_runtime, checker);
    }

    #[test]
    fn checker_runtime_files_include_nested_path_and_basename_alias() {
        let config: OiRuntimeConfig = serde_json::from_value(json!({
            "backend": "native",
            "languages": ["cc"],
            "time_limit_ms": 1000,
            "memory_limit_mb": 256,
            "checker": { "type": "testlib", "path": "checker.cpp" },
            "checker_extra_files": ["testdata/dict.txt"],
            "subtasks": [{
                "id": "all",
                "score": 100,
                "cases": [{ "input": "1.in", "output": "1.out" }]
            }]
        }))
        .unwrap();
        let files = HashMap::from([("testdata/dict.txt".to_string(), b"secret-dict".to_vec())]);
        let runtime = selected_checker_runtime_files(&config, &files);
        assert_eq!(
            runtime.get("testdata/dict.txt"),
            Some(&b"secret-dict".to_vec())
        );
        assert_eq!(runtime.get("dict.txt"), Some(&b"secret-dict".to_vec()));
    }
}

#[cfg(test)]
mod self_test_text_tests {
    use super::*;
    #[test]
    fn text_comparison_keeps_internal_spaces_and_normalizes_line_endings() {
        assert!(check_self_test_output(b"1 2\r\n3\r\n", b"1 2  \n3\t\n\n"));
        assert!(!check_self_test_output(b"1 2\n", b"1  2\n"));
        assert!(!check_self_test_output(b"1\n2\n", b"1 2\n"));
        assert!(check_self_test_output(b"", b" \t\r\n\n"));
    }
    #[test]
    fn truncation_uses_byte_limit_without_utf8_panics() {
        let bytes = "中".repeat(30000).into_bytes();
        let (text, truncated) = limited_output(&bytes);
        assert!(truncated);
        assert!(text.len() <= 64 * 1024 + 3);
    }
}
