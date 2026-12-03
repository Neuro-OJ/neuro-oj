//! 出站 TLS 密码学后端初始化（PQC / RFC 10024）。
//!
//! 显式使用 `rustls` 的 `aws-lc-rs` 后端并启用 `prefer-post-quantum`，
//! 让 `reqwest` 出站 HTTPS（HTTP Agent 轮询/回传与支持包流式下载）在 TLS 1.3
//! 握手中优先协商 `X25519MLKEM768` 混合后量子密钥交换。

use std::sync::Once;

static INIT: Once = Once::new();

/// 幂等安装支持 `X25519MLKEM768` 的进程级 `rustls` CryptoProvider。
pub fn init_pqc_tls_provider() {
    INIT.call_once(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::NamedGroup;

    #[test]
    fn default_provider_prefers_x25519mlkem768() {
        let provider = rustls::crypto::aws_lc_rs::default_provider();
        let groups: Vec<NamedGroup> = provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(
            groups.first().copied(),
            Some(NamedGroup::X25519MLKEM768),
            "首选密钥交换组必须是 X25519MLKEM768，实际：{groups:?}"
        );
    }

    #[test]
    fn reqwest_client_builds_with_pqc_provider() {
        init_pqc_tls_provider();
        let client = reqwest::Client::builder().build();
        assert!(client.is_ok(), "PQC TLS 后端下创建 reqwest 客户端失败");
    }
}
