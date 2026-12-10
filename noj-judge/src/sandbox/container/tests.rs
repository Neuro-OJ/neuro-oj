use std::io::{Read, Write};
use std::time::Duration;

use super::archive::{build_injection_tar, extract_zip_entries_reader_with_limits};
use super::*;

// ── parse_command ──

#[test]
fn test_parse_command_simple() {
    assert_eq!(
        parse_command("python3 /tmp/evaluate.py"),
        vec!["python3", "/tmp/evaluate.py"]
    );
}

#[test]
fn test_parse_command_with_quotes() {
    assert_eq!(
        parse_command("deno run --allow-read 'script.ts'"),
        vec!["deno", "run", "--allow-read", "script.ts"]
    );
}

#[test]
fn test_parse_command_multi_word_quoted() {
    assert_eq!(
        parse_command("echo 'hello world' \"second arg\""),
        vec!["echo", "hello world", "second arg"]
    );
}

#[test]
fn test_parse_command_single_arg() {
    assert_eq!(parse_command("python3"), vec!["python3"]);
}

#[test]
fn test_parse_command_empty() {
    let result: Vec<String> = parse_command("");
    assert!(result.is_empty());
}

#[test]
fn test_parse_command_extra_spaces() {
    assert_eq!(
        parse_command("  python3   /tmp/evaluate.py  "),
        vec!["python3", "/tmp/evaluate.py"]
    );
}

#[test]
fn test_parse_command_nested_quotes() {
    // 嵌套引号：外层双引号保留内层单引号
    assert_eq!(
        parse_command("sh -c \"echo 'hello'\""),
        vec!["sh", "-c", "echo 'hello'"]
    );
}

#[test]
fn test_parse_command_escaped_quotes() {
    assert_eq!(
        parse_command("echo \"hello\\\"world\""),
        vec!["echo", "hello\"world"]
    );
}

#[test]
fn test_parse_command_escaped_space() {
    assert_eq!(
        parse_command("python3 /tmp/my\\ script.py"),
        vec!["python3", "/tmp/my script.py"]
    );
}

#[test]
fn test_parse_command_trailing_backslash_is_preserved() {
    assert_eq!(parse_command("echo trailing\\"), vec!["echo", "trailing\\"]);
}

// ── ZIP 安全解压 ──

fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let cursor = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(cursor);
    let options = zip::write::SimpleFileOptions::default();
    for (name, data) in entries {
        zip.start_file(*name, options).unwrap();
        zip.write_all(data).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn push_u16(v: u16, out: &mut Vec<u8>) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn push_u32(v: u32, out: &mut Vec<u8>) {
    out.extend_from_slice(&v.to_le_bytes());
}

/// 手工构造含重复文件名的 ZIP（`ZipWriter` 会拒绝写入重复名，
/// 但恶意提交可由其他工具生成，这里模拟真实攻击输入）。
fn make_zip_with_duplicate() -> Vec<u8> {
    let name = b"a.py";
    let contents: [&[u8]; 2] = [b"1", b"2"];
    let mut local_parts = Vec::new();
    let mut central = Vec::new();
    let mut offset = 0u32;

    for data in contents {
        let crc = crc32(data);
        let name_len = name.len() as u16;
        let size = data.len() as u32;

        let mut lh = Vec::new();
        push_u32(0x0403_4b50, &mut lh);
        push_u16(20, &mut lh);
        push_u16(0, &mut lh);
        push_u16(0, &mut lh);
        push_u16(0, &mut lh);
        push_u16(0, &mut lh);
        push_u32(crc, &mut lh);
        push_u32(size, &mut lh);
        push_u32(size, &mut lh);
        push_u16(name_len, &mut lh);
        push_u16(0, &mut lh);
        lh.extend_from_slice(name);
        local_parts.extend_from_slice(&lh);
        local_parts.extend_from_slice(data);

        let mut ch = Vec::new();
        push_u32(0x0201_4b50, &mut ch);
        push_u16(20, &mut ch);
        push_u16(20, &mut ch);
        push_u16(0, &mut ch);
        push_u16(0, &mut ch);
        push_u16(0, &mut ch);
        push_u16(0, &mut ch);
        push_u32(crc, &mut ch);
        push_u32(size, &mut ch);
        push_u32(size, &mut ch);
        push_u16(name_len, &mut ch);
        push_u16(0, &mut ch);
        push_u16(0, &mut ch);
        push_u16(0, &mut ch);
        push_u16(0, &mut ch);
        push_u32(0, &mut ch);
        push_u32(offset, &mut ch);
        ch.extend_from_slice(name);
        central.extend_from_slice(&ch);

        offset += lh.len() as u32 + data.len() as u32;
    }

    let mut out = local_parts;
    let central_offset = out.len() as u32;
    out.extend_from_slice(&central);
    let central_size = central.len() as u32;

    push_u32(0x0605_4b50, &mut out);
    push_u16(0, &mut out);
    push_u16(0, &mut out);
    push_u16(2, &mut out);
    push_u16(2, &mut out);
    push_u32(central_size, &mut out);
    push_u32(central_offset, &mut out);
    push_u16(0, &mut out);
    out
}

#[test]
fn test_extract_zip_rejects_path_traversal() {
    let bytes = make_zip(&[("../escape.py", b"x")]);
    let err = extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 10, 1024, 1024)
        .unwrap_err();
    assert!(err.to_string().contains("非法路径"));
}

#[test]
fn test_extract_zip_rejects_absolute_path() {
    for path in ["/etc/passwd", "\\Windows\\win.ini"] {
        let bytes = make_zip(&[(path, b"x")]);
        let err =
            extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 10, 1024, 1024)
                .unwrap_err();
        assert!(
            err.to_string().contains("非法路径"),
            "path={} 应被拒绝，实际: {}",
            path,
            err
        );
    }
}

#[test]
fn test_extract_zip_rejects_backslash_traversal() {
    for path in ["a\\..\\escape.py", "..\\escape.py", "a/../../b.py"] {
        let bytes = make_zip(&[(path, b"x")]);
        let err =
            extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 10, 1024, 1024)
                .unwrap_err();
        assert!(
            err.to_string().contains("非法路径"),
            "path={} 应被拒绝，实际: {}",
            path,
            err
        );
    }
}

#[test]
fn test_extract_zip_rejects_symlink_entry() {
    let cursor = std::io::Cursor::new(Vec::new());
    let mut zip = zip::ZipWriter::new(cursor);
    let options = zip::write::SimpleFileOptions::default();
    zip.add_symlink("evil_link.py", "/etc/passwd", options)
        .unwrap();
    let bytes = zip.finish().unwrap().into_inner();
    let err = extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 10, 1024, 1024)
        .unwrap_err();
    assert!(
        err.to_string().contains("符号链接"),
        "symlink 应被拒绝，实际: {}",
        err
    );
}

#[test]
fn test_extract_zip_duplicate_entries_collapsed() {
    // zip::ZipArchive 内部按文件名去重（IndexMap），重复条目会折叠为最后一个；
    // 这里验证恶意重复名输入不会导致重复处理或 panic。
    let bytes = make_zip_with_duplicate();
    let entries =
        extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 10, 1024, 1024)
            .unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].file_name, "a.py");
    assert_eq!(entries[0].data, b"2");
}

#[test]
fn test_extract_zip_rejects_too_many_entries() {
    let bytes = make_zip(&[("f0.py", b"x"), ("f1.py", b"x"), ("f2.py", b"x")]);
    let err = extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 2, 1024, 1024)
        .unwrap_err();
    assert!(err.to_string().contains("条目数"));
}

#[test]
fn test_extract_zip_rejects_single_file_too_large() {
    let bytes = make_zip(&[("big.bin", &[0u8; 5])]);
    let err = extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 10, 4, 1024)
        .unwrap_err();
    assert!(err.to_string().contains("实际解压大小"));
}

#[test]
fn test_extract_zip_rejects_total_too_large() {
    let bytes = make_zip(&[("a.bin", &[0u8; 5]), ("b.bin", &[0u8; 5])]);
    let err = extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 10, 1024, 8)
        .unwrap_err();
    assert!(err.to_string().contains("总大小"));
}

#[test]
fn test_extract_zip_accepts_within_limits() {
    let bytes = make_zip(&[("a.py", b"x"), ("b.py", b"y")]);
    let entries =
        extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 2, 4, 8).unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].file_name, "a.py");
    assert_eq!(entries[1].data, b"y");
}

#[test]
fn test_extract_zip_random_bytes_never_panics() {
    // 简单确定性伪随机：对随机字节调用解压，只要求不 panic（返回 Err 可接受）。
    let mut seed = 0x1234_5678u64;
    for _ in 0..200 {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let len = (seed % 4096) as usize;
        let mut bytes = Vec::with_capacity(len);
        for _ in 0..len {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            bytes.push((seed >> 32) as u8);
        }
        let _ = extract_zip_entries_reader_with_limits(std::io::Cursor::new(bytes), 10, 1024, 4096);
    }
}

// ── VULN-17：批量 tar 归档注入 ──

/// 读取 tar 归档中的 (条目名, 内容, mode) 列表。
fn read_tar_entries(bytes: &[u8]) -> Vec<(String, Vec<u8>, u32)> {
    let mut archive = tar::Archive::new(std::io::Cursor::new(bytes));
    let mut out = Vec::new();
    for entry in archive.entries().unwrap() {
        let mut entry = entry.unwrap();
        let path = entry.path().unwrap().to_string_lossy().to_string();
        let mode = entry.header().mode().unwrap();
        let mut data = Vec::new();
        entry.read_to_end(&mut data).unwrap();
        out.push((path, data, mode));
    }
    out
}

#[test]
fn test_build_tar_archive_entries_and_contents() {
    let archive = build_tar_archive(&[
        ("evaluate.py", b"print(1)".as_slice()),
        ("cases/a.txt", b"case-a".as_slice()),
    ])
    .unwrap();

    let entries = read_tar_entries(&archive);
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].0, "evaluate.py");
    assert_eq!(entries[0].1, b"print(1)");
    assert_eq!(entries[1].0, "cases/a.txt");
    assert_eq!(entries[1].1, b"case-a");
    for (_, _, mode) in &entries {
        assert_eq!(*mode, 0o644, "归档条目权限应为 0644");
    }
}

#[test]
fn test_build_tar_archive_empty_is_valid_empty_archive() {
    let archive = build_tar_archive(&[]).unwrap();
    assert!(read_tar_entries(&archive).is_empty());
    // 空归档仍是合法 tar（1024 字节结束块）
    assert!(!archive.is_empty());
}

/// 单文件包装层等价：`build_tar_archive` 的单元素结果必须与原先
/// 「逐文件构造 tar」的实现逐字节一致（行为/性能兼容）。
#[test]
fn test_build_tar_archive_single_file_matches_legacy_construction() {
    let name = "main.py";
    let content = b"def solve(): return 1";

    // 旧实现（VULN-17 前的 inject_file_to_container 内联逻辑）
    let mut legacy_buf: Vec<u8> = Vec::new();
    {
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        let mut builder = tar::Builder::new(&mut legacy_buf);
        builder
            .append_data(&mut header, name, &content[..])
            .unwrap();
        builder.finish().unwrap();
    }

    let batch = build_tar_archive(&[(name, content)]).unwrap();
    assert_eq!(
        batch, legacy_buf,
        "批量接口的单文件包装层必须与旧实现逐字节等价"
    );
}

#[test]
fn test_build_tar_archive_rejects_absolute_path() {
    let err = build_tar_archive(&[("/etc/passwd", b"x".as_slice())]).unwrap_err();
    assert!(err.to_string().contains("绝对路径"), "实际: {}", err);
}

#[test]
fn test_build_tar_archive_rejects_path_traversal() {
    for name in ["../escape.py", "a/../../b.py", "..\\win.py"] {
        let err = build_tar_archive(&[(name, b"x".as_slice())]).unwrap_err();
        assert!(
            err.to_string().contains("路径穿越"),
            "name={} 应被拒绝，实际: {}",
            name,
            err
        );
    }
}

#[test]
fn test_build_tar_archive_rejects_empty_name() {
    let err = build_tar_archive(&[("", b"x".as_slice())]).unwrap_err();
    assert!(err.to_string().contains("为空"), "实际: {}", err);
}

// ── NOJ-A1：按值消费构 tar（低内存峰值） ──

/// 按值消费版与借用版必须**逐字节等价**（只是内存占用不同）。
#[test]
fn test_build_tar_archive_consuming_matches_borrowed_byte_for_byte() {
    let names = ["evaluate.py", "cases/a.txt", "cases/b.bin"];
    let payloads: [&[u8]; 3] = [b"print(1)", b"case-a", b"\x00\x01\x02"];

    let borrowed = build_tar_archive(&[
        (names[0], payloads[0]),
        (names[1], payloads[1]),
        (names[2], payloads[2]),
    ])
    .unwrap();

    let entries: Vec<ZipEntry> = (0..3)
        .map(|i| ZipEntry {
            file_name: names[i].to_string(),
            data: payloads[i].to_vec(),
            is_dir: false,
        })
        .collect();
    let consuming = build_tar_archive_consuming(entries).unwrap();

    assert_eq!(
        borrowed, consuming,
        "按值消费版必须与借用版逐字节一致（含 header/权限/校验和）"
    );
}

/// 消费版同样要保留注入条目名校验（不得因为"改内存策略"而丢校验）。
#[test]
fn test_build_tar_archive_consuming_keeps_entry_name_validation() {
    for name in ["/etc/passwd", "../escape.py", ""] {
        let entries = vec![ZipEntry {
            file_name: name.to_string(),
            data: b"x".to_vec(),
            is_dir: false,
        }];
        assert!(
            build_tar_archive_consuming(entries).is_err(),
            "非法条目名 {:?} 必须被拒绝",
            name
        );
    }
}

/// 测试专用计数分配器：**线程局部**统计存活/峰值字节。
///
/// 用线程局部而不是全局计数，是为了不受测试进程内其他并行测试线程的分配干扰
/// （cargo test 默认多线程跑用例，全局计数会让这个断言随机失败）。
mod mem_probe {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;

    thread_local! {
        static LIVE: Cell<usize> = const { Cell::new(0) };
        static PEAK: Cell<usize> = const { Cell::new(0) };
    }

    pub struct Counting;

    fn on_alloc(size: usize) {
        let _ = LIVE.try_with(|live| {
            let now = live.get().saturating_add(size);
            live.set(now);
            let _ = PEAK.try_with(|peak| {
                if now > peak.get() {
                    peak.set(now);
                }
            });
        });
    }

    fn on_dealloc(size: usize) {
        let _ = LIVE.try_with(|live| live.set(live.get().saturating_sub(size)));
    }

    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let ptr = System.alloc(layout);
            if !ptr.is_null() {
                on_alloc(layout.size());
            }
            ptr
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            on_dealloc(layout.size());
            System.dealloc(ptr, layout);
        }

        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            let ptr = System.alloc_zeroed(layout);
            if !ptr.is_null() {
                on_alloc(layout.size());
            }
            ptr
        }

        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            let new_ptr = System.realloc(ptr, layout, new_size);
            if !new_ptr.is_null() {
                if new_size >= layout.size() {
                    on_alloc(new_size - layout.size());
                } else {
                    on_dealloc(layout.size() - new_size);
                }
            }
            new_ptr
        }
    }

    #[global_allocator]
    pub static ALLOC: Counting = Counting;

    /// 在区域内测量"峰值存活字节"（绝对量，含区域内已存在的存活对象）。
    pub fn measure_peak<R>(f: impl FnOnce() -> R) -> (R, usize) {
        let _ = PEAK.try_with(|peak| peak.set(LIVE.with(|live| live.get())));
        let out = f();
        (out, PEAK.with(|peak| peak.get()))
    }
}

/// **NOJ-A1 的核心回归**：按值消费路径的峰值内存必须显著低于借用路径。
///
/// 语义：借用路径要求"全部条目 + 完整 tar"同时驻留（512MiB 解压上限下
/// 峰值 ≈1GiB，两个并发任务即打到默认 `mem_limit 2g`）；按值消费路径边写边
/// 释放条目，峰值 ≈max(tar 总量, 单条目最大值)。
///
/// 该断言在"把注入路径改回借用版"时会失败——即它锁住的是真正的行为，不是常量。
#[test]
fn test_consuming_tar_path_halves_peak_memory() {
    const ENTRY_SIZE: usize = 1024 * 1024;
    const ENTRY_COUNT: usize = 24;

    let make_entries = || -> Vec<ZipEntry> {
        (0..ENTRY_COUNT)
            .map(|i| ZipEntry {
                file_name: format!("cases/{i:03}.bin"),
                data: vec![0xA5u8; ENTRY_SIZE],
                is_dir: false,
            })
            .collect()
    };

    // 旧路径：条目全部存活 + tar 缓冲几何增长。
    let old_peak = {
        let entries = make_entries();
        let refs: Vec<(&str, &[u8])> = entries
            .iter()
            .map(|e| (e.file_name.as_str(), e.data.as_slice()))
            .collect();
        let (tar, peak) = mem_probe::measure_peak(|| build_tar_archive(&refs).unwrap());
        assert!(!tar.is_empty());
        peak
    };

    // 新路径：按值消费，边追加边释放（**生产路径**：`build_injection_tar`）。
    let new_peak = {
        let entries = make_entries();
        let (tar, peak) = mem_probe::measure_peak(|| build_injection_tar(entries).unwrap());
        assert!(!tar.is_empty());
        peak
    };

    // 实测数字进证据（`cargo test -- --nocapture`）。
    println!(
        "[NOJ-A1 峰值内存] 借用路径={} 字节，生产注入路径={} 字节，降幅={:.1}%",
        old_peak,
        new_peak,
        (1.0 - new_peak as f64 / old_peak as f64) * 100.0
    );

    assert!(
        new_peak * 4 < old_peak * 3,
        "按值消费路径的峰值内存应至少低于借用路径 25%：旧={} 字节，新={} 字节",
        old_peak,
        new_peak
    );
}

// ── NOJ-A2：注入写路径必须有超时（对端停读不得永久挂起） ──

/// 永不就绪的写入器：模拟"容器侧停止读取 stdin"。
struct StalledWriter;

impl tokio::io::AsyncWrite for StalledWriter {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        _buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::task::Poll::Pending
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Ok(()))
    }
}

/// 对端停止消费时必须**失败返回**，而不是无限挂起。
///
/// 反向验证：把 `write_all_with_timeout` 换成裸 `write_all` 时本用例不会通过
/// （会永久 pending → 测试超时），这正是 NOJ-A2 的缺陷形态。
#[tokio::test]
async fn test_write_all_with_timeout_fails_instead_of_hanging() {
    let mut writer = StalledWriter;
    let started = std::time::Instant::now();
    let err = write_all_with_timeout(&mut writer, b"payload", Duration::from_millis(50))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("超时"), "实际错误: {}", err);
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "应在超时上限附近立即返回，实际耗时 {:?}",
        started.elapsed()
    );
}

/// 正常写入路径不受超时影响（回归保护：别把超时写成恒失败）。
#[tokio::test]
async fn test_write_all_with_timeout_passes_through_on_healthy_writer() {
    let mut sink = Vec::new();
    write_all_with_timeout(&mut sink, b"hello", Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(sink, b"hello");
}

#[test]
fn test_build_tar_archive_with_modes_sets_executable_permission() {
    let tar_bytes = build_tar_archive_with_modes(&[
        ("main", b"elf-bytes", 0o700),
        ("input.txt", b"1 2 3", 0o644),
    ])
    .unwrap();
    let mut archive = tar::Archive::new(tar_bytes.as_slice());
    let modes: Vec<(String, u32)> = archive
        .entries()
        .unwrap()
        .map(|e| {
            let entry = e.unwrap();
            (
                entry.path().unwrap().to_string_lossy().into_owned(),
                entry.header().mode().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        modes,
        vec![
            ("main".to_string(), 0o700),
            ("input.txt".to_string(), 0o644)
        ]
    );
}

#[test]
fn test_stream_zip_to_tar_enforces_all_security_limits_and_matches_tar_output() {
    // 1. 合法 zip 输出与 build_tar_archive 逐字节一致
    let valid_zip = make_zip(&[("a.py", b"print(1)"), ("sub/b.txt", b"hello")]);
    let mut streamed = Vec::new();
    let (entries, files) = stream_zip_to_tar_with_limits(
        std::io::Cursor::new(&valid_zip),
        &mut streamed,
        10,
        1024,
        1024,
    )
    .unwrap();
    assert_eq!((entries, files), (2, 2));
    let expected = build_tar_archive(&[("a.py", b"print(1)"), ("sub/b.txt", b"hello")]).unwrap();
    assert_eq!(streamed, expected);

    // 2. 条目数超限
    let too_many = make_zip(&[("1", b"x"), ("2", b"x"), ("3", b"x")]);
    assert!(stream_zip_to_tar_with_limits(
        std::io::Cursor::new(&too_many),
        Vec::new(),
        2,
        1024,
        1024,
    )
    .unwrap_err()
    .to_string()
    .contains("条目数"));

    // 3. 单文件实际解压字节超限
    let too_big_file = make_zip(&[("big.bin", &[0u8; 9])]);
    assert!(stream_zip_to_tar_with_limits(
        std::io::Cursor::new(&too_big_file),
        Vec::new(),
        10,
        8,
        1024,
    )
    .unwrap_err()
    .to_string()
    .contains("实际解压大小"));

    // 4. 总解压字节超限
    let too_big_total = make_zip(&[("a.bin", &[0u8; 6]), ("b.bin", &[0u8; 6])]);
    assert!(stream_zip_to_tar_with_limits(
        std::io::Cursor::new(&too_big_total),
        Vec::new(),
        10,
        1024,
        10,
    )
    .unwrap_err()
    .to_string()
    .contains("总大小"));

    // 5. 路径穿越 / 绝对路径 / 符号链接
    for bad in ["../escape.py", "/etc/passwd", "a\\..\\b.py"] {
        let z = make_zip(&[(bad, b"x")]);
        assert!(stream_zip_to_tar_with_limits(
            std::io::Cursor::new(&z),
            Vec::new(),
            10,
            1024,
            1024,
        )
        .is_err());
    }
    let cursor = std::io::Cursor::new(Vec::new());
    let mut zw = zip::ZipWriter::new(cursor);
    zw.add_symlink(
        "link.py",
        "/etc/passwd",
        zip::write::SimpleFileOptions::default(),
    )
    .unwrap();
    let sym_zip = zw.finish().unwrap().into_inner();
    assert!(stream_zip_to_tar_with_limits(
        std::io::Cursor::new(&sym_zip),
        Vec::new(),
        10,
        1024,
        1024,
    )
    .unwrap_err()
    .to_string()
    .contains("符号链接"));
}

#[test]
fn test_stream_zip_to_tar_peak_memory_is_bounded_by_single_entry() {
    // 16 个 1 MiB 条目：流式输出写入 sink（模拟网络管道），峰值内存应远低于 16 MiB。
    let payload = vec![0x5Au8; 1024 * 1024];
    let entries_spec: Vec<(String, &[u8])> = (0..16)
        .map(|i| (format!("cases/{i:02}.bin"), payload.as_slice()))
        .collect();
    let refs: Vec<(&str, &[u8])> = entries_spec.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let zip_bytes = make_zip(&refs);
    drop(entries_spec);
    drop(payload);

    let ((count, files), peak) = mem_probe::measure_peak(|| {
        stream_zip_to_tar_with_limits(
            std::io::Cursor::new(&zip_bytes),
            std::io::sink(),
            1000,
            MAX_FILE_SIZE,
            MAX_TOTAL_SIZE,
        )
        .unwrap()
    });
    assert_eq!((count, files), (16, 16));
    assert!(
        peak < 8 * 1024 * 1024,
        "流式 zip->tar 峰值内存应受单条目约束（<8 MiB），实测 {} 字节",
        peak
    );
}
