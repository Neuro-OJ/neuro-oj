//! 双容器运行时配置：镜像/命令/网络白名单复验、资源上限收敛与命令解析。

use std::path::Path;

use anyhow::{Context, Result};
use bollard::query_parameters::StatsOptionsBuilder;
use futures_util::StreamExt;

use crate::sandbox::container::{inject_zip_file_to_container, parse_command};
use crate::types::{PublicJudgeError, RuntimeConfig};

/// 官方允许的 4 个标准评测运行时镜像基础名（禁止任何非官方镜像）。
pub const OFFICIAL_JUDGE_IMAGE_NAMES: &[&str] = &[
    "noj-oi-cpp",
    "noj-evaluator-python",
    "noj-solution-python",
    "noj-solution-ai",
];

/// 判断镜像标签是否为严格正式版 SemVer（`vX.Y.Z` 或 `X.Y.Z`，拒绝 `-rc` 等预发布后缀）。
pub(crate) fn is_stable_release_tag(tag: &str) -> bool {
    let stripped = tag.strip_prefix('v').unwrap_or(tag);
    let mut parts = stripped.split('.');
    let Some(major) = parts.next() else {
        return false;
    };
    let Some(minor) = parts.next() else {
        return false;
    };
    let Some(patch) = parts.next() else {
        return false;
    };
    parts.next().is_none()
        && !major.is_empty()
        && !minor.is_empty()
        && !patch.is_empty()
        && major.bytes().all(|b| b.is_ascii_digit())
        && minor.bytes().all(|b| b.is_ascii_digit())
        && patch.bytes().all(|b| b.is_ascii_digit())
}

/// 校验镜像是否属于 NOJ 官方 4 个标准镜像且非预发布/RC 标签。
///
/// `prefix` 参数兼容旧签名（默认 `"noj-"`）；即使传入自定义前缀，也额外强校验
/// 基础名必须位于 `OFFICIAL_JUDGE_IMAGE_NAMES` 且禁止 `-rc` / 预发布标签。
pub(crate) fn image_allowed(image: &str, prefix: &str) -> bool {
    if image.is_empty() || image.contains("..") || image.contains('\0') {
        return false;
    }
    let without_digest = image.split('@').next().unwrap_or(image);
    let (registry, basename) = match without_digest.rsplit_once('/') {
        Some((reg, base)) => (Some(reg), base),
        None => (None, without_digest),
    };
    let (name, tag) = match basename.split_once(':') {
        Some((n, t)) => (n, Some(t)),
        None => (basename, None),
    };
    if !name.starts_with(prefix) || !OFFICIAL_JUDGE_IMAGE_NAMES.contains(&name) {
        return false;
    }
    if let Some(reg) = registry {
        let allowed_reg = std::env::var("JUDGE_IMAGE_REGISTRY")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| {
                std::env::var("NOJ_IMAGE_REGISTRY")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .unwrap_or_else(|| "ghcr.io/neuro-oj".to_string());
        if reg.trim_end_matches('/') != allowed_reg.trim_end_matches('/') {
            return false;
        }
    }
    if let Some(tag) = tag {
        if tag.contains('-') || !is_stable_release_tag(tag) {
            return false;
        }
    }
    true
}

/// 白名单复验失败时回传给提交详情页的公开文案（不含镜像名/命令等动态内容）。
pub(crate) const MSG_IMAGE_NOT_ALLOWED: &str =
    "评测环境配置错误：题目的评测镜像不在评测机白名单内，请联系管理员检查题目运行时配置";
pub(crate) const MSG_COMMAND_NOT_ALLOWED: &str =
    "评测环境配置错误：题目的评测命令不在评测机白名单内，请联系管理员检查题目运行时配置";
pub(crate) const MSG_NETWORK_NOT_ALLOWED: &str =
    "评测环境配置错误：题目需要评测容器联网，但评测机未开启联网（JUDGE_ALLOW_EVALUATOR_NETWORK），请联系管理员";

/// NOJ-190：judge 侧对 MQ 消息中的镜像/命令/网络做白名单复验。
///
/// 失败时返回以 [`PublicJudgeError`] 为根的错误：`Display` 为详细原因（写日志），
/// 提交详情页只展示固定的公开文案。
pub(crate) fn validate_runtime_config(
    submission_id: &str,
    runtime_config: &RuntimeConfig,
    allow_evaluator_network: bool,
    image_prefix: &str,
    command_whitelist: &[String],
) -> Result<()> {
    if !image_allowed(&runtime_config.evaluator.image, image_prefix) {
        return Err(PublicJudgeError(MSG_IMAGE_NOT_ALLOWED).with_detail(format!(
            "submission {}: evaluator 镜像不在白名单前缀内: {}",
            submission_id, runtime_config.evaluator.image
        )));
    }
    // prediction 模式没有 Solution 容器，solution 缺省时跳过其镜像复验。
    if let Some(solution) = &runtime_config.solution {
        if !image_allowed(&solution.image, image_prefix) {
            return Err(PublicJudgeError(MSG_IMAGE_NOT_ALLOWED).with_detail(format!(
                "submission {}: solution 镜像不在白名单前缀内: {}",
                submission_id, solution.image
            )));
        }
    }

    let argv = parse_command(&runtime_config.evaluator.command);
    if argv.is_empty() {
        return Err(PublicJudgeError(MSG_COMMAND_NOT_ALLOWED)
            .with_detail(format!("submission {}: evaluator 命令为空", submission_id)));
    }
    let executable = &argv[0];
    if !command_whitelist.iter().any(|w| w == executable) {
        return Err(
            PublicJudgeError(MSG_COMMAND_NOT_ALLOWED).with_detail(format!(
                "submission {}: evaluator 可执行文件不在白名单内: {}",
                submission_id, executable
            )),
        );
    }

    let network_enabled = runtime_config
        .evaluator
        .network
        .as_ref()
        .map(|n| n.enabled)
        .unwrap_or(false);
    if network_enabled && !allow_evaluator_network {
        return Err(PublicJudgeError(MSG_NETWORK_NOT_ALLOWED).with_detail(format!(
            "submission {}: 消息请求开启 evaluator 网络，但 judge 未允许（JUDGE_ALLOW_EVALUATOR_NETWORK=false）",
            submission_id
        )));
    }
    Ok(())
}

/// 对任务中的资源限制字段执行硬上限收敛，防止 core 配置缺失或消息被篡改。
pub(crate) fn clamp_runtime_config(
    rc: &RuntimeConfig,
    max_evaluator_time_ms: u64,
    max_solution_call_timeout_ms: u64,
) -> RuntimeConfig {
    let mut clamped = rc.clone();
    if max_evaluator_time_ms > 0 {
        clamped.evaluator.time_limit_ms =
            clamped.evaluator.time_limit_ms.min(max_evaluator_time_ms);
    }
    // 内存硬上限与容器创建逻辑保持一致（0 由容器层规范化为 512MB，上限 4096MB）。
    clamped.evaluator.memory_limit_mb = clamped.evaluator.memory_limit_mb.min(4096);
    if let Some(solution) = clamped.solution.as_mut() {
        if max_solution_call_timeout_ms > 0 {
            solution.call_timeout_ms = solution.call_timeout_ms.min(max_solution_call_timeout_ms);
        }
        solution.memory_limit_mb = solution.memory_limit_mb.min(4096);
    }
    clamped
}

/// 取不小于 `idx` 的最小字符边界。
///
/// 保证 `&s[n..]` 不会 panic（`String` 的字节切片要求下标落在 UTF-8 字符边界上），
/// 且 `s.len() - n <= s.len() - idx` —— 即"丢弃的字节数不少于预期"，
/// 从而让 `MAX_OUTPUT_BYTES` 成为真正的硬上限。
fn ceil_char_boundary(s: &str, idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    let mut i = idx;
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// 输出日志写入抽象：生产热路径用均摊 O(N) 的 [`CappedLog`]，单测继续兼容 `&mut String`。
pub(crate) trait LogSink {
    fn push_str(&mut self, s: &str);
    fn push_line(&mut self, line: &str) {
        self.push_str(line);
        self.push_str("\n");
    }
}

impl LogSink for CappedLog {
    fn push_str(&mut self, s: &str) {
        self.push(s);
    }
}

impl LogSink for String {
    fn push_str(&mut self, s: &str) {
        append_capped(self, s);
    }
}

/// 均摊 O(N) 的有界尾部输出缓冲：达到 `2 * MAX_OUTPUT_BYTES` 时才批量压缩回
/// `MAX_OUTPUT_BYTES`，避免每行一次 1 MiB `memmove`；读取时严格截取末尾
/// `<= MAX_OUTPUT_BYTES` 且对齐 UTF-8 字符边界。
#[derive(Debug, Default)]
pub(crate) struct CappedLog {
    buf: String,
}

impl CappedLog {
    pub(crate) fn new() -> Self {
        Self { buf: String::new() }
    }

    pub(crate) fn push(&mut self, s: &str) {
        if s.len() >= super::MAX_OUTPUT_BYTES {
            let start = ceil_char_boundary(s, s.len() - super::MAX_OUTPUT_BYTES);
            self.buf.clear();
            self.buf.push_str(&s[start..]);
            return;
        }
        self.buf.push_str(s);
        if self.buf.len() > super::MAX_OUTPUT_BYTES * 2 {
            self.compact();
        }
    }

    pub(crate) fn push_line(&mut self, line: &str) {
        self.push(line);
        self.push("\n");
    }

    fn compact(&mut self) {
        if self.buf.len() > super::MAX_OUTPUT_BYTES {
            let start = ceil_char_boundary(&self.buf, self.buf.len() - super::MAX_OUTPUT_BYTES);
            self.buf.replace_range(..start, "");
        }
    }

    pub(crate) fn as_str(&self) -> &str {
        if self.buf.len() <= super::MAX_OUTPUT_BYTES {
            return &self.buf;
        }
        let start = ceil_char_boundary(&self.buf, self.buf.len() - super::MAX_OUTPUT_BYTES);
        &self.buf[start..]
    }
}

impl std::ops::Deref for CappedLog {
    type Target = str;

    fn deref(&self) -> &str {
        self.as_str()
    }
}

/// 追加到累积缓冲：超过上限时丢弃头部、只保留尾部（诊断信息优先）。
///
/// 修复记录（2026-09-12 架构评审 §2.2）：原实现为
/// `*buf = buf[start..].to_string()`，`start` 由字节长度相减得到，可能落在多字节
/// 字符（**中文评测输出是常态**）内部 → `byte index N is not a char boundary` panic。
/// panic 发生在 `tokio::spawn` 的任务内，`JoinHandle` 的 Err 只被 `error!` 记录
/// （main.rs），于是结果永不推送、任务永不 ACK，提交永久停在 judging；
/// core sweeper 重投后再次 panic，形成无限循环。
///
/// 现在截断点一律对齐到字符边界，且总长度硬性不超过 `MAX_OUTPUT_BYTES`。
pub(crate) fn append_capped(buf: &mut String, s: &str) {
    if s.len() >= super::MAX_OUTPUT_BYTES {
        // 单次追加本身就超限（极端恶意输出）：只保留 s 的尾部。
        let start = ceil_char_boundary(s, s.len() - super::MAX_OUTPUT_BYTES);
        buf.clear();
        buf.push_str(&s[start..]);
        return;
    }
    if buf.len() + s.len() <= super::MAX_OUTPUT_BYTES {
        buf.push_str(s);
        return;
    }
    let keep = super::MAX_OUTPUT_BYTES - s.len();
    let start = ceil_char_boundary(buf, buf.len().saturating_sub(keep));
    buf.replace_range(..start, "");
    buf.push_str(s);
}

/// 流式校验并注入支持包（zip）到 Evaluator/Solution 容器的 /workspace 目录。
///
/// 逐条目实时校验 zip bomb / 路径穿越 / 符号链接并直传 `tar xf -`，避免整包 512MiB
/// 解压条目与 tar 缓冲同时驻留内存。
pub(crate) async fn inject_support_package_to_evaluator(
    docker: &bollard::Docker,
    container_id: &str,
    zip_path: &Path,
) -> Result<()> {
    let (entry_count, file_count) = inject_zip_file_to_container(docker, container_id, zip_path)
        .await
        .context("流式注入支持包文件失败")?;

    tracing::info!(
        "支持包流式注入完成 (共 {} 个条目，其中 {} 个文件，单次 exec)",
        entry_count,
        file_count
    );
    Ok(())
}

/// 双容器路径必须携带 Solution 运行时；缺失时返回明确的守卫错误（纯函数，便于单测）。
pub(crate) fn require_solution<'a>(
    submission_id: &str,
    runtime_config: &'a RuntimeConfig,
) -> Result<&'a crate::types::SolutionRuntime> {
    runtime_config.solution.as_ref().ok_or_else(|| {
        anyhow::anyhow!("submission {}: 双容器路径缺少 solution 配置", submission_id)
    })
}

/// 从容器读取一次内存峰值（KB）。
///
/// Docker `stats` 的 `memory_stats.max_usage` 仅 cgroups v1 可用；
/// cgroups v2 下该字段缺失，回退到 `usage` 近似值。读取失败或容器已销毁时
/// 返回 `None`（不阻断评测主流程）。
pub(crate) async fn read_container_memory_peak_kb(
    docker: &bollard::Docker,
    container_id: &str,
) -> Option<u64> {
    let options = StatsOptionsBuilder::default()
        .stream(false)
        .one_shot(true)
        .build();
    let mut stream = docker.stats(container_id, Some(options));

    let stat = match tokio::time::timeout(std::time::Duration::from_secs(3), stream.next()).await {
        Ok(Some(Ok(stat))) => stat,
        _ => return None,
    };

    let memory = stat.memory_stats?;
    // max_usage 单位字节；cgroups v2 无 max_usage 时退回 usage。
    let peak_bytes = memory.max_usage.or(memory.usage)?;
    Some(peak_bytes / 1024)
}
