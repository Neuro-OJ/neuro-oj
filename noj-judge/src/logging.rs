//! 日志初始化：使用 `tracing_subscriber::fmt` 标准紧凑格式。
//!
//! - 级别优先级：`RUST_LOG` → `LOG_LEVEL` → 默认 `info`。
//! - 着色判定：`NO_COLOR` 非空强制关闭；`LOG_COLOR=always|never` 覆盖；否则按 TTY 自动启用。

use std::io::{self, IsTerminal};

const DEFAULT_DIRECTIVE: &str = "info";

/// 依据环境变量与 TTY 状态决定是否启用 ANSI 着色（纯函数，便于测试）。
pub fn resolve_ansi(no_color: Option<&str>, log_color: Option<&str>, is_tty: bool) -> bool {
    if no_color.is_some_and(|v| !v.is_empty()) {
        return false;
    }
    match log_color.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
        Some("always") => true,
        Some("never") => false,
        _ => is_tty,
    }
}

/// 构造日志过滤器：`RUST_LOG` 优先，其次 `LOG_LEVEL`，缺省 `info`。
pub fn build_filter() -> tracing_subscriber::EnvFilter {
    let directive = std::env::var("RUST_LOG")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            std::env::var("LOG_LEVEL")
                .ok()
                .filter(|v| !v.trim().is_empty())
        })
        .unwrap_or_else(|| DEFAULT_DIRECTIVE.to_string());
    tracing_subscriber::EnvFilter::new(directive)
}

/// 初始化全局 `tracing` 订阅者。
pub fn init() {
    let no_color = std::env::var("NO_COLOR").ok();
    let log_color = std::env::var("LOG_COLOR").ok();
    let ansi = resolve_ansi(
        no_color.as_deref(),
        log_color.as_deref(),
        io::stderr().is_terminal(),
    );

    tracing_subscriber::fmt()
        .compact()
        .with_env_filter(build_filter())
        .with_ansi(ansi)
        .with_writer(io::stderr)
        .init();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ansi_policy_precedence() {
        assert!(!resolve_ansi(None, None, false));
        assert!(resolve_ansi(None, None, true));
        assert!(resolve_ansi(None, Some("always"), false));
        assert!(!resolve_ansi(None, Some("never"), true));
        assert!(!resolve_ansi(Some("1"), Some("always"), true));
        assert!(resolve_ansi(Some(""), None, true));
        assert!(resolve_ansi(None, Some("  ALWAYS "), false));
        assert!(!resolve_ansi(None, Some("Never"), true));
    }
}
