//! 支持包 ZIP 安全解压与 tar 归档流式构造（路径穿越/符号链接/解压炸弹防护）。

use std::io::{Read, Seek, Write};

use anyhow::{bail, Context, Result};

/// tar 流内存缓冲的增长粒度（仅单测 NOJ-A1 回归对照使用；生产已升级为流式直传）。
#[cfg(test)]
const TAR_GROWTH_CHUNK: usize = 4 * 1024 * 1024;

/// 解压炸弹防护：最大条目数。
pub const MAX_ZIP_ENTRIES: usize = 1000;
/// 解压炸弹防护：单文件最大大小（64MB）。
pub const MAX_FILE_SIZE: u64 = 64 * 1024 * 1024;
/// 解压炸弹防护：总解压大小（512MB）。
pub const MAX_TOTAL_SIZE: u64 = 512 * 1024 * 1024;

/// ZIP 条目：文件名 + 内容字节 + 是否为目录。
#[derive(Debug)]
pub struct ZipEntry {
    pub file_name: String,
    pub data: Vec<u8>,
    pub is_dir: bool,
}

/// 从本地文件流式解压 ZIP 到内存条目列表。
///
/// 直接以文件作为 zip 读取源，避免先把整个 zip 读进 `Vec<u8>`。
pub fn extract_zip_entries_from_file(path: &std::path::Path) -> Result<Vec<ZipEntry>> {
    let file = std::fs::File::open(path)
        .with_context(|| format!("打开支持包文件失败: {}", path.display()))?;
    extract_zip_entries_reader(file)
}

/// 通用 zip 读取实现：`Read + Seek` 来源均可（内存 slice / 磁盘文件）。
fn extract_zip_entries_reader<R: Read + Seek>(reader: R) -> Result<Vec<ZipEntry>> {
    extract_zip_entries_reader_with_limits(reader, MAX_ZIP_ENTRIES, MAX_FILE_SIZE, MAX_TOTAL_SIZE)
}

/// 带可配置限额的 zip 读取实现，供测试注入小限额验证边界。
pub(super) fn extract_zip_entries_reader_with_limits<R: Read + Seek>(
    reader: R,
    max_entries: usize,
    max_file_size: u64,
    max_total_size: u64,
) -> Result<Vec<ZipEntry>> {
    let mut archive = zip::ZipArchive::new(reader).context("打开 zip 文件失败")?;

    if archive.len() > max_entries {
        anyhow::bail!("ZIP 条目数 {} 超过最大限制 {}", archive.len(), max_entries);
    }

    let mut entries = Vec::with_capacity(archive.len());
    let mut total_size: u64 = 0;
    let mut seen_paths = std::collections::HashSet::new();

    for i in 0..archive.len() {
        let mut file = archive.by_index(i).context("读取 zip 条目失败")?;
        let original_name = file.name().to_string();
        let is_dir = file.is_dir();

        // 符号链接防护：评测支持包/产物禁止携带 symlink，避免 tar 解包后越权指向容器敏感文件
        if file.is_symlink() {
            anyhow::bail!("ZIP 条目禁止包含符号链接: {}", original_name);
        }

        // 路径穿越与非法字符防护（含 `/` 与 `\` 绝对路径、NUL 与 `..`）
        if original_name.contains('\0')
            || original_name.split(['/', '\\']).any(|part| part == "..")
            || original_name.starts_with('/')
            || original_name.starts_with('\\')
        {
            anyhow::bail!("ZIP 条目包含非法路径: {}", original_name);
        }

        // 目录条目：跳过文件大小校验和内容读取，直接记录
        if is_dir {
            if !seen_paths.insert(original_name.clone()) {
                anyhow::bail!("ZIP 条目重复: {}", original_name);
            }
            entries.push(ZipEntry {
                file_name: original_name,
                data: Vec::new(),
                is_dir: true,
            });
            continue;
        }

        // Overlapping entries 防护
        if !seen_paths.insert(original_name.clone()) {
            anyhow::bail!("ZIP 条目重复: {}", original_name);
        }

        // NOJ-193：解压限额以实际读取字节数为准，不信任 zip 条目声明大小。
        // take(max_file_size + 1) 读到超限字节即可判定，避免预分配超大 Vec。
        let declared_size = file.size();
        let capacity = usize::try_from(declared_size.min(max_file_size + 1)).unwrap_or(0);
        let mut buf = Vec::with_capacity(capacity);
        let mut limited = (&mut file).take(max_file_size + 1);
        limited.read_to_end(&mut buf)?;

        if buf.len() as u64 > max_file_size {
            anyhow::bail!(
                "ZIP 条目 {} 实际解压大小 {} 超过最大限制 {}",
                original_name,
                buf.len(),
                max_file_size
            );
        }

        total_size = total_size.saturating_add(buf.len() as u64);
        if total_size > max_total_size {
            anyhow::bail!(
                "ZIP 解压总大小 {} 超过最大限制 {}",
                total_size,
                max_total_size
            );
        }

        entries.push(ZipEntry {
            file_name: original_name,
            data: buf,
            is_dir: false,
        });
    }

    Ok(entries)
}

/// 校验注入条目名：必须是相对路径，拒绝绝对路径 / `..` 穿越 / NUL。
///
/// 与 zip 解压的路径穿越防护保持一致（VULN-17 要求保留该校验）。
pub fn validate_entry_name(name: &str) -> Result<()> {
    if name.is_empty() {
        bail!("注入条目名为空");
    }
    if name.contains('\0') {
        bail!("注入条目名包含 NUL 字符: {}", name.escape_debug());
    }
    if name.starts_with('/') || name.starts_with('\\') {
        bail!("注入条目名不得为绝对路径: {}", name);
    }
    if name.split(['/', '\\']).any(|part| part == "..") {
        bail!("注入条目名包含路径穿越: {}", name);
    }
    Ok(())
}

/// 把所有文件按指定权限位写入**同一个**内存 tar 流（VULN-17），预计算精确容量避免扩容拷贝。
pub fn build_tar_archive_with_modes(files: &[(&str, &[u8], u32)]) -> Result<Vec<u8>> {
    let estimated_bytes: usize = files
        .iter()
        .map(|(_, content, _)| 512usize.saturating_add((content.len() + 511) & !511))
        .fold(1024usize, |acc, n| acc.saturating_add(n));
    let mut tar_buf: Vec<u8> = Vec::with_capacity(estimated_bytes);
    {
        let mut builder = tar::Builder::new(&mut tar_buf);
        for (name, content, mode) in files {
            validate_entry_name(name)?;
            let mut header = tar::Header::new_gnu();
            header.set_size(content.len() as u64);
            header.set_mode(*mode);
            header.set_cksum();
            builder
                .append_data(&mut header, name, *content)
                .with_context(|| format!("写入 tar 条目失败: {}", name))?;
        }
        builder.finish().context("结束 tar 归档失败")?;
    }
    Ok(tar_buf)
}

/// 把所有文件写入**同一个**内存 tar 流（VULN-17）。
///
/// 条目名与内容一一对应；单文件注入即单元素切片，行为与原先逐文件构造的
/// tar 完全等价（`tar::Header::new_gnu` + mode 0644 + 由 `append_data` 计算校验和）。
pub fn build_tar_archive(files: &[(&str, &[u8])]) -> Result<Vec<u8>> {
    let with_modes: Vec<(&str, &[u8], u32)> = files
        .iter()
        .map(|(name, content)| (*name, *content, 0o644))
        .collect();
    build_tar_archive_with_modes(&with_modes)
}

/// 流式校验并把 ZIP 文件逐条目转成 tar 流写出，**不把全部条目与整份 tar 同时驻留内存**。
///
/// 100% 保留既有安全边界：
/// - 最多 `max_entries` 条目（默认 1000）
/// - 禁止符号链接
/// - 禁止 `..`、前导 `/` / `\`、NUL 与重复条目
/// - 按**实际解压字节**实时限额：单文件 `<= max_file_size`（64MiB），总计 `<= max_total_size`（512MiB）
/// - 目录条目由容器侧 `tar xf` 自动创建
///
/// 返回 `(总条目数, 写入文件数)`。
pub fn stream_zip_to_tar_with_limits<R: Read + Seek, W: Write>(
    reader: R,
    writer: W,
    max_entries: usize,
    max_file_size: u64,
    max_total_size: u64,
) -> Result<(usize, usize)> {
    let mut archive = zip::ZipArchive::new(reader).context("打开 zip 文件失败")?;
    let entry_count = archive.len();
    if entry_count > max_entries {
        anyhow::bail!("ZIP 条目数 {} 超过最大限制 {}", entry_count, max_entries);
    }

    let mut builder = tar::Builder::new(writer);
    let mut total_size: u64 = 0;
    let mut file_count: usize = 0;
    let mut seen_paths = std::collections::HashSet::with_capacity(entry_count);

    for i in 0..entry_count {
        let mut file = archive.by_index(i).context("读取 zip 条目失败")?;
        let original_name = file.name().to_string();
        let is_dir = file.is_dir();

        if file.is_symlink() {
            anyhow::bail!("ZIP 条目禁止包含符号链接: {}", original_name);
        }
        if original_name.contains('\0')
            || original_name.split(['/', '\\']).any(|part| part == "..")
            || original_name.starts_with('/')
            || original_name.starts_with('\\')
        {
            anyhow::bail!("ZIP 条目包含非法路径: {}", original_name);
        }
        if !seen_paths.insert(original_name.clone()) {
            anyhow::bail!("ZIP 条目重复: {}", original_name);
        }
        if is_dir {
            continue;
        }
        validate_entry_name(&original_name)?;

        // NOJ-193：按实际解压字节实时限额，不信任条目声明大小；仅单条目驻留内存，写完即释放。
        let declared_size = file.size();
        let capacity = usize::try_from(declared_size.min(max_file_size + 1)).unwrap_or(0);
        let mut buf = Vec::with_capacity(capacity);
        let mut limited = (&mut file).take(max_file_size + 1);
        limited.read_to_end(&mut buf)?;

        if buf.len() as u64 > max_file_size {
            anyhow::bail!(
                "ZIP 条目 {} 实际解压大小 {} 超过最大限制 {}",
                original_name,
                buf.len(),
                max_file_size
            );
        }
        total_size = total_size.saturating_add(buf.len() as u64);
        if total_size > max_total_size {
            anyhow::bail!(
                "ZIP 解压总大小 {} 超过最大限制 {}",
                total_size,
                max_total_size
            );
        }

        let mut header = tar::Header::new_gnu();
        header.set_size(buf.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder
            .append_data(&mut header, &original_name, buf.as_slice())
            .with_context(|| format!("写入 tar 条目失败: {}", original_name))?;
        drop(buf);
        file_count += 1;
    }

    builder.finish().context("结束 tar 归档失败")?;
    Ok((entry_count, file_count))
}

/// 精确增长的 `Vec<u8>` 写入器（供 NOJ-A1 峰值内存单测回归使用）。
#[cfg(test)]
struct ChunkedVec {
    buf: Vec<u8>,
}

#[cfg(test)]
impl ChunkedVec {
    fn new() -> Self {
        Self { buf: Vec::new() }
    }

    fn into_inner(self) -> Vec<u8> {
        self.buf
    }
}

#[cfg(test)]
impl Write for ChunkedVec {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let needed = self.buf.len().saturating_add(data.len());
        if needed > self.buf.capacity() {
            // reserve_exact 而非 reserve：只要"刚好够这一段 + 固定粒度"，
            // 避免翻倍式预留（峰值内存正是本函数要解决的问题）。
            let extra = needed
                .saturating_sub(self.buf.capacity())
                .max(TAR_GROWTH_CHUNK);
            self.buf.reserve_exact(extra);
        }
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// 从已拥有的 zip 条目构造 tar 流（保留供 NOJ-A1 单测回归验证；生产已走流式直传）。
#[cfg(test)]
pub fn build_tar_archive_consuming(entries: Vec<ZipEntry>) -> Result<Vec<u8>> {
    let mut writer = ChunkedVec::new();
    {
        let mut builder = tar::Builder::new(&mut writer);
        for mut entry in entries {
            validate_entry_name(&entry.file_name)?;
            let data = std::mem::take(&mut entry.data);
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder
                .append_data(&mut header, &entry.file_name, data.as_slice())
                .with_context(|| format!("写入 tar 条目失败: {}", entry.file_name))?;
            drop(data);
        }
        builder.finish().context("结束 tar 归档失败")?;
    }
    Ok(writer.into_inner())
}

#[cfg(test)]
pub(super) fn build_injection_tar(entries: Vec<ZipEntry>) -> Result<Vec<u8>> {
    build_tar_archive_consuming(entries)
}
