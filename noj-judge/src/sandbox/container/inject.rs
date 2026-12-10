//! Docker 容器文件与 ZIP 支持包流式注入（含 exec 创建/写入/轮询的本地超时防护）。

use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use bollard::Docker;
use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;

use super::archive::{
    build_tar_archive, build_tar_archive_with_modes, stream_zip_to_tar_with_limits, MAX_FILE_SIZE,
    MAX_TOTAL_SIZE, MAX_ZIP_ENTRIES,
};

/// 文件注入 exec 完成轮询次数与初始退避（快速退避 5→10→25→50→100ms，总上限 ~5s）。
const INJECT_POLL_ATTEMPTS: u32 = 55;
const INJECT_POLL_INTERVAL_MS: u64 = 100;
/// 流式 tar 块缓冲大小（256 KiB）：大幅减少跨线程 channel 唤醒次数。
const TAR_STREAM_BUF_BYTES: usize = 256 * 1024;

/// 容器内解包目录（注入目标）。
const INJECT_TARGET_DIR: &str = "/workspace";

/// 创建注入 exec 的本地超时。
///
/// bollard 的请求级超时（连接时传入的 120s）只包住"读到响应头"这一段，
/// 对 hijack 后的流式连接不生效；因此每个会阻塞的调用都需要自己的上限。
const INJECT_CREATE_EXEC_TIMEOUT: Duration = Duration::from_secs(10);
/// 启动注入 exec 的本地超时。
const INJECT_EXEC_START_TIMEOUT: Duration = Duration::from_secs(10);
/// 写入 tar 流的超时。
///
/// **必须存在（NOJ-A2）**：该写入发生在任何评测总超时（启动 30s / 题目
/// `time_limit_ms` / 调用级 `call_timeout_ms`）**之前**——那些时限都在
/// `run_dual_loop` 内消费，此处一旦挂起，所有超时同时失效，任务会永久占住一个
/// 评测槽位（全局 semaphore permit），`max_concurrent_judges` 次后本 worker
/// 停止消费队列。触发条件很朴素：对端停止读取 stdin（内核管道缓冲约 64KB 写满
/// 后再写即阻塞）。512MiB 上限下单次写入通常数秒完成，60s 有 10× 以上余量。
const INJECT_WRITE_TIMEOUT: Duration = Duration::from_secs(60);
/// 单次 `inspect_exec` 的本地超时（轮询次数本身已有上限，但单次调用也可能挂住）。
const INJECT_INSPECT_TIMEOUT: Duration = Duration::from_secs(5);

struct TarChannelWriter {
    tx: tokio::sync::mpsc::Sender<Vec<u8>>,
}

impl Write for TarChannelWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if data.is_empty() {
            return Ok(0);
        }
        self.tx
            .blocking_send(data.to_vec())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "注入通道已关闭"))?;
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// 带超时的整块写入。
///
/// 对端停止消费时必须**失败返回**而不是无限挂起。这是 NOJ-A2 的修复点：
/// VULN-16 只给帧转发写加了 3s 上限（`dual::pipe`），批量注入这条**更大**的写
/// 路径当时没有加固，而它恰恰发生在所有评测总超时生效之前。
pub async fn write_all_with_timeout<W>(writer: &mut W, buf: &[u8], limit: Duration) -> Result<()>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    match tokio::time::timeout(limit, writer.write_all(buf)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(e).context("写入 tar 流失败"),
        Err(_) => bail!(
            "写入 tar 流超时（{}s）：对端可能已停止读取 stdin",
            limit.as_secs()
        ),
    }
}

/// 批量注入文件到容器（VULN-17）。
pub async fn inject_files_to_container(
    docker: &Docker,
    container_id: &str,
    files: &[(&str, &[u8])],
) -> Result<()> {
    if files.is_empty() {
        return Ok(());
    }
    let tar_buf = build_tar_archive(files)?;
    inject_tar_to_container(docker, container_id, &tar_buf, files.len()).await
}

/// 按自定义权限位批量注入文件到容器（支持一次注入可执行文件 0o700 与数据文件 0o644，省去单独 chmod exec）。
pub async fn inject_files_with_modes_to_container(
    docker: &Docker,
    container_id: &str,
    files: &[(&str, &[u8], u32)],
) -> Result<()> {
    if files.is_empty() {
        return Ok(());
    }
    let tar_buf = build_tar_archive_with_modes(files)?;
    inject_tar_to_container(docker, container_id, &tar_buf, files.len()).await
}

/// 流式校验并直接注入磁盘上的 ZIP 文件到容器 `/workspace`。
///
/// 相比先解压全部 512MiB 条目到内存再构造 512MiB tar 缓冲，本实现在 `spawn_blocking`
/// 中逐条目校验并经 256KiB 缓冲 + 有界 channel 直接喂给容器内 `tar xf -`，峰值内存从
/// ~512MiB 降至 <=64MiB（单条目上限），同时彻底消除 O(N²) 内存扩容拷贝。
pub async fn inject_zip_file_to_container(
    docker: &Docker,
    container_id: &str,
    zip_path: &Path,
) -> Result<(usize, usize)> {
    // 先校验 ZIP 可打开（廉价），避免对坏路径白建 docker exec。
    let open_path = zip_path.to_path_buf();
    let file = tokio::task::spawn_blocking(move || {
        std::fs::File::open(&open_path)
            .with_context(|| format!("打开支持包文件失败: {}", open_path.display()))
    })
    .await
    .context("打开支持包后台任务失败")??;

    let (exec_id, mut input, drain_handle) = start_tar_exec(docker, container_id).await?;

    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(4);
    let producer = tokio::task::spawn_blocking(move || -> Result<(usize, usize)> {
        let mut buffered = BufWriter::with_capacity(TAR_STREAM_BUF_BYTES, TarChannelWriter { tx });
        let counts = stream_zip_to_tar_with_limits(
            file,
            &mut buffered,
            MAX_ZIP_ENTRIES,
            MAX_FILE_SIZE,
            MAX_TOTAL_SIZE,
        )?;
        buffered.flush().context("刷新流式 tar 缓冲失败")?;
        Ok(counts)
    });

    let deadline = Instant::now() + INJECT_WRITE_TIMEOUT;
    let mut write_result: Result<()> = Ok(());
    while let Some(chunk) = rx.recv().await {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            write_result = Err(anyhow::anyhow!(
                "写入 tar 流超时（{}s）：对端可能已停止读取 stdin",
                INJECT_WRITE_TIMEOUT.as_secs()
            ));
            break;
        }
        if let Err(err) = write_all_with_timeout(&mut input, &chunk, remaining).await {
            write_result = Err(err);
            break;
        }
    }
    if write_result.is_ok() {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(1));
        match tokio::time::timeout(remaining, input.shutdown()).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => write_result = Err(e).context("关闭 tar 流失败"),
            Err(_) => {
                write_result = Err(anyhow::anyhow!(
                    "关闭 tar 流超时（{}s）：对端可能已停止读取 stdin",
                    INJECT_WRITE_TIMEOUT.as_secs()
                ));
            }
        }
    }
    // 丢弃接收端确保任何提前失败场景下生产者立刻收到 BrokenPipe 退出，不会死锁。
    drop(rx);
    let producer_result = producer.await.context("流式 tar 构造后台任务失败")?;

    // 生产者校验错误（zip bomb / 路径穿越 / 符号链接）优先于容器侧 BrokenPipe 上报。
    let (entry_count, file_count) = producer_result?;
    write_result?;
    wait_tar_exec_exit(docker, &exec_id, drain_handle, file_count).await?;
    Ok((entry_count, file_count))
}

async fn start_tar_exec(
    docker: &Docker,
    container_id: &str,
) -> Result<(
    String,
    std::pin::Pin<Box<dyn tokio::io::AsyncWrite + Send>>,
    tokio::task::JoinHandle<()>,
)> {
    let exec = tokio::time::timeout(
        INJECT_CREATE_EXEC_TIMEOUT,
        docker.create_exec(
            container_id,
            bollard::models::ExecConfig {
                // 直接执行 tar，省去额外的 sh -c 进程创建开销。
                cmd: Some(vec![
                    "tar".to_string(),
                    "xf".to_string(),
                    "-".to_string(),
                    "-C".to_string(),
                    INJECT_TARGET_DIR.to_string(),
                ]),
                attach_stdin: Some(true),
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                ..Default::default()
            },
        ),
    )
    .await
    .map_err(|_| {
        anyhow::anyhow!(
            "创建 inject exec 超时（{}s）",
            INJECT_CREATE_EXEC_TIMEOUT.as_secs()
        )
    })?
    .context("创建 inject exec 失败")?;

    let started =
        tokio::time::timeout(INJECT_EXEC_START_TIMEOUT, docker.start_exec(&exec.id, None))
            .await
            .map_err(|_| {
                anyhow::anyhow!(
                    "启动 inject exec 超时（{}s）",
                    INJECT_EXEC_START_TIMEOUT.as_secs()
                )
            })?
            .context("启动 inject exec 失败")?;

    match started {
        bollard::exec::StartExecResults::Attached {
            mut output, input, ..
        } => {
            // 并发排空 stdout/stderr，避免容器端输出阻塞；流 EOF 即标志 tar 已退出。
            let drain = tokio::spawn(async move { while output.next().await.is_some() {} });
            Ok((exec.id, input, drain))
        }
        bollard::exec::StartExecResults::Detached => {
            bail!("inject exec 意外进入 Detached 模式")
        }
    }
}

async fn wait_tar_exec_exit(
    docker: &Docker,
    exec_id: &str,
    drain: tokio::task::JoinHandle<()>,
    entry_count: usize,
) -> Result<()> {
    // 等待 exec 输出流 EOF（tar 退出瞬间关闭），随后 inspect_exec 通常一次即得退出码。
    let mut drain = drain;
    if tokio::time::timeout(Duration::from_secs(5), &mut drain)
        .await
        .is_err()
    {
        drain.abort();
    }

    const BACKOFF_MS: [u64; 5] = [5, 10, 25, 50, INJECT_POLL_INTERVAL_MS];
    for attempt in 0..INJECT_POLL_ATTEMPTS {
        let inspect = tokio::time::timeout(INJECT_INSPECT_TIMEOUT, docker.inspect_exec(exec_id))
            .await
            .map_err(|_| {
                anyhow::anyhow!(
                    "inspect inject exec 超时（{}s）",
                    INJECT_INSPECT_TIMEOUT.as_secs()
                )
            })?
            .context("查询 inject exec 状态失败")?;
        if let Some(code) = inspect.exit_code {
            if code != 0 {
                bail!("注入 {} 个条目失败（exit_code={}）", entry_count, code);
            }
            return Ok(());
        }
        let sleep_ms = BACKOFF_MS[(attempt as usize).min(BACKOFF_MS.len() - 1)];
        tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
    }
    bail!("注入 {} 个条目超时", entry_count)
}

/// 把已构造好的 tar 流写入容器并等待解包 exec 结束。
///
/// 每个可能阻塞的调用都有本地超时（NOJ-A2）：`create_exec` / `start_exec` /
/// 整块写入 / `shutdown` / 单次 `inspect_exec`。缺任何一处都可能让一个恶意或
/// 异常提交永久占死评测槽位。
async fn inject_tar_to_container(
    docker: &Docker,
    container_id: &str,
    tar_buf: &[u8],
    entry_count: usize,
) -> Result<()> {
    let (exec_id, mut input, drain) = start_tar_exec(docker, container_id).await?;
    write_all_with_timeout(&mut input, tar_buf, INJECT_WRITE_TIMEOUT).await?;
    // shutdown 同样可能阻塞（对端停读时也会挂住），必须有上限。
    match tokio::time::timeout(INJECT_WRITE_TIMEOUT, input.shutdown()).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return Err(e).context("关闭 tar 流失败"),
        Err(_) => bail!(
            "关闭 tar 流超时（{}s）：对端可能已停止读取 stdin",
            INJECT_WRITE_TIMEOUT.as_secs()
        ),
    }
    wait_tar_exec_exit(docker, &exec_id, drain, entry_count).await
}

/// 单文件注入：批量接口的薄包装（单元素切片），行为/性能兼容。
pub async fn inject_file_to_container(
    docker: &Docker,
    container_id: &str,
    file_name: &str,
    content: &[u8],
) -> Result<()> {
    inject_files_to_container(docker, container_id, &[(file_name, content)]).await
}
