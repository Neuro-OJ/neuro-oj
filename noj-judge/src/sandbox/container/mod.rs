//! 支持包 zip 安全解压、文件批量注入与评测命令分词工具。
//! 容器生命周期管理由 `dual/` 模块（双容器 RAII）负责。

mod archive;
mod command;
mod inject;

#[cfg(test)]
mod tests;

#[cfg(test)]
pub use archive::build_tar_archive_consuming;
pub use archive::{
    build_tar_archive, build_tar_archive_with_modes, extract_zip_entries_from_file,
    stream_zip_to_tar_with_limits, validate_entry_name, ZipEntry, MAX_FILE_SIZE, MAX_TOTAL_SIZE,
    MAX_ZIP_ENTRIES,
};
pub use command::parse_command;
pub use inject::{
    inject_file_to_container, inject_files_to_container, inject_files_with_modes_to_container,
    inject_zip_file_to_container, write_all_with_timeout,
};
