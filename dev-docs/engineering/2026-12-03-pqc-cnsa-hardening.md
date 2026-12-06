# PQC 与 CNSA 2.0 传输层及密钥基线加固

> 2026-12-03 实施记录。[生产部署指引](../../noj-docs/docs/operators/production-deploy.md)维护当前配置。

## Problem

NSA 于 2026 年 12 月发布 PP-26-4956 紧急安全建议，要求立即排查非 P-384/P-521 椭圆曲线（如 P-256、X25519、Ed25519）与配对密码学，并加速向 RFC 10024（`X25519MLKEM768`）及 CNSA 2.0 后量子算法迁移。全仓盘点后发现 Neuro OJ 应用层核心认证与加密本身均为对称算法（HS256 / AES-256-GCM / bcrypt），不存在直接的 256-bit ECC 业务依赖，但在传输层、密钥下限与部署基线上存在以下缺口：

1. `noj-judge` 的 `reqwest` 依赖使用默认 `rustls-tls`（底层绑定 `ring`），外部评测机 HTTP Agent（`src/agent.rs`）与支持包流式下载（`src/sandbox/download.rs`）走 HTTPS 时无法协商 `X25519MLKEM768` 混合后量子密钥交换；
2. `noj-llm-gateway` 的 `NOJ_LLM_SERVICE_TOKEN` 与 `NOJ_LLM_STORE_KEY` 启动期最小长度下限仅为 16 字符，低于 `noj-core` 的 32 字符（256-bit 对称密钥下限）基线；
3. `deploy/README.md` 与 `noj-docs/docs/operators/production-deploy.md` 未提供外部 TLS 终止层的 TLS 1.3 + `X25519MLKEM768` 基线配置与证书/SSH 轮换指引。

## Decision

1. **`noj-judge` 切换至 `rustls` + `aws-lc-rs` + `prefer-post-quantum`**：将 `reqwest` 改为 `rustls-tls-webpki-roots-no-provider`，显式引入 `rustls`（`aws_lc_rs`、`prefer-post-quantum`），新增 `noj-judge/src/tls.rs` 并在进程入口（`src/main.rs`）、HTTP Agent 初始化（`src/agent.rs`）及支持包下载（`src/sandbox/download.rs`）前幂等安装 `aws_lc_rs::default_provider()`，通过单元测试锁定首选密钥交换组为 `NamedGroup::X25519MLKEM768`。
2. **拉齐 `noj-llm-gateway` 密钥最小长度**：将 `NOJ_LLM_SERVICE_TOKEN` 与 `NOJ_LLM_STORE_KEY` 启动校验下限从 16 字符提升至 32 字符（`MIN_LLM_SECRET_LENGTH = 32`），同步更新 `config-registry.ts`、`README.md`、`.env.example` 与测试夹具。
3. **补齐部署与安全文档基线**：在 `deploy/README.md`、`noj-docs/docs/operators/production-deploy.md`、`noj-docs/docs/system/security.md` 补充 TLS 1.3 + `X25519MLKEM768` 边缘反代配置、证书/ACME 轮换指引及 OpenSSH `ssh-mldsa44-ed25519` 运维建议。

## Alternatives considered

- **将 `noj-core` JWT 从 `HS256` 迁移到 `HS384` 并升级全仓 SHA-256 摘要至 SHA-384**：`HS256` 为纯对称 HMAC，不受针对 ECC/RSA 的 Shor 或 256-bit 曲线突破影响，且仓库内已有安全审计固定约束（NOJ-000 拒绝算法混淆）；强行切换会影响存量在线会话与大量既有契约测试。决定保留 `HS256`，仅在未来需要严格符合政府级 CNSA 2.0 文本条款时再引入双算法平滑过渡窗口。
- **在容器内 Nginx 直接终止 TLS**：违背 Neuro OJ 现有部署边界（容器 Nginx 只处理 HTTP，由宿主机反代/云 LB 统一终止 TLS 与设置 HSTS）。决定维持既有边界，通过更新宿主机反代基线配置与文档落地。
- **为 `noj-judge` 引入 `native-tls`（OpenSSL）而非 `aws-lc-rs`**：会引入动态链接 OpenSSL 版本漂移（Debian Bookworm 默认 OpenSSL 3.0 不支持 `X25519MLKEM768`）。使用 `rustls` + `aws-lc-rs` 静态编入二进制，可跨运行环境确定性支持 `X25519MLKEM768`。

## Consequences

- `noj-judge` 的 TLS 握手改由 `aws-lc-rs` 提供后量子混合密钥交换，无需额外安装 CMake（Linux x86_64 走 `cc` 构建路径），`Cargo.lock` 随依赖切换自动更新。
- 生产环境部署 `noj-llm-gateway` 时，若存量配置中 `NOJ_LLM_SERVICE_TOKEN` 或 `NOJ_LLM_STORE_KEY` 长度小于 32 字符，启动期会明确报错拒绝启动（`noj-cli` 自动生成的密钥默认已为 64 字符 hex，不受影响）。
- 镜像来源证明（GitHub Build Provenance Attestation / Sigstore）的底层短期签名曲线受上游基础设施进度制约，需持续跟进上游 P-384 / ML-DSA 支持。
