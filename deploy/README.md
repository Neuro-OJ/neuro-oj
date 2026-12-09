# Neuro OJ 生产部署文件

本目录包含生产部署所需的自举脚本、反向代理配置与监控配置。

## 目录

- `install.sh`：官方一键自举部署脚本（解析 Release 版本 → 下载并校验 `noj-cli` 二进制 → 交给 `noj-cli install`）。
- `nginx/default.conf`：Nginx 反向代理配置（容器内只处理 HTTP，转发到 `ui:3000`）。
- `monitoring/`：Prometheus / Alertmanager / Grafana 监控配置与告警规则（见 [`monitoring/README.md`](monitoring/README.md)）。
- `minio/`：MinIO 桶初始化脚本。

## TLS 说明

容器内的 Nginx **不处理 TLS**。TLS 终止由宿主机 Nginx / Caddy / 云负载均衡等外部边缘完成，再将 HTTP 流量转发到本容器的 80 端口。

## 安全响应头职责

| 响应头 | core 直连 | Nitro 直连 | 容器 Nginx | TLS 终止边缘 |
| --- | --- | --- | --- | --- |
| `X-Content-Type-Options` | 基础头 | 基础头 | 统一输出 | 可复用 |
| `X-Frame-Options` | 基础头 | 基础头 | 统一输出 | 可复用 |
| `Referrer-Policy` / `Permissions-Policy` | 基础头 | 基础头 | 统一输出 | 可复用 |
| 强制 `Content-Security-Policy` | — | 页面直连输出 | 统一输出 | 可复用 |
| `Strict-Transport-Security` | 不设置 | 不设置 | 不设置 | **仅此处设置** |

应用会在直连部署中提供基础头和页面 CSP；经本配置的容器 Nginx 转发时会隐藏上游同名头，再由 Nginx 输出一份，避免重复 CSP 被浏览器合并。强制 CSP 保留现有兼容策略；Report-Only 策略及其报告端点已移除（报告收下即丢，无消费方）。

HSTS 必须由真正终止 TLS 的外部边缘设置，且仅对 HTTPS 响应发送。例如宿主机 Nginx 的 HTTPS `server` 块可使用：

```nginx
add_header Strict-Transport-Security "max-age=31536000" always;
```

不要在容器 HTTP Nginx、noj-core 或 Nitro 中添加 HSTS；否则直连 HTTP 或错误转发场景会把不安全来源错误标记为仅 HTTPS。

例如使用宿主机 Nginx 时（建议 Nginx + OpenSSL ≥ 3.5 或 BoringSSL，强制 TLS 1.3 并优先启用 RFC 10024 混合后量子密钥交换 `X25519MLKEM768`，回退组优先 `secp384r1`）：

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name your-domain.example.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    # 后量子过渡基线（NSA PP-26-4956 / RFC 10024）：
    # 强制 TLS 1.3，优先协商 X25519MLKEM768，次选 P-384；避免降级到纯 256-bit 曲线。
    # 若宿主机 OpenSSL < 3.5 不识别 X25519MLKEM768，请升级 OpenSSL 或前置支持 PQC 的 Caddy / 云 LB。
    ssl_protocols TLSv1.3;
    ssl_ecdh_curve X25519MLKEM768:secp384r1;
    ssl_prefer_server_ciphers off;
    add_header Strict-Transport-Security "max-age=31536000" always;

    location / {
        # 默认容器 Nginx 映射到宿主机 8080；若设置 NGINX_PORT=80 则改为 80
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

> **证书与应急轮换准备（PQC / CNSA 2.0）**：确保宿主机 ACME 客户端（Certbot / acme.sh / Caddy）保持最新，可随时切换证书私钥类型（过渡期优先 RSA-3072+ 或 P-384，待 WebPKI 支持后迁移至 ML-DSA）并完成自动化轮换。

## 首次安装与生产运维

推荐使用官方自举脚本 `deploy/install.sh`（随 Release 一起发布，只负责下载校验 `noj-cli` 二进制并调用 `noj-cli install`），也可手动从 Release 下载 `noj-cli` 二进制并校验后执行 `install`：

```bash
# 方式一：官方一键自举安装（推荐）
curl -fsSL https://github.com/Neuro-OJ/neuro-oj/releases/latest/download/install.sh | bash
# 指定版本、目录、自定义仓库或仅安装 CLI（适合独立 Judge 节点）：
# curl -fsSL https://github.com/Neuro-OJ/neuro-oj/releases/latest/download/install.sh | bash -s -- --version <tag> --dir /opt/neuro-oj
# curl -fsSL https://github.com/Neuro-OJ/neuro-oj/releases/latest/download/install.sh | bash -s -- --cli-only --dir /srv/noj-judge

# 方式二：手动下载 noj-cli-linux-amd64 与 .sha256 并校验后安装
./noj-cli-linux-amd64 install --dir /opt/neuro-oj --ref <与二进制相同的 Release 标签>

# 日常运维
noj-cli status
noj-cli logs core
noj-cli restart
noj-cli stop
noj-cli start
noj-cli config check
```

`noj-cli update` 按 `.env.prod` 中的版本升级，`noj-cli update --latest` 获取最新的资产就绪正式 Release（含已转正的 `-rc.N` 等标签）。
`noj-cli uninstall` 默认保留数据卷，`noj-cli uninstall --all --yes` 才会执行完全删除。
`install` 从同版本 Release 下载并校验部署文件，生产机无需安装 Deno。已有 `.env.prod` 和数据卷**逐字节保留**。
数据备份请使用标准工具（PostgreSQL `pg_dump -Fc`、MinIO `mc mirror` / `restic` 等），详见 `noj-docs/docs/operators/production-deploy.md`。
所选 Release 必须已发布 CLI 与部署文件资产；缺少资产时明确报错，不会被静默切换成其他版本。

镜像拉取由 Docker daemon 负责。若官方源访问不稳定，请在 Docker daemon 配置
registry mirror 或 HTTP(S) proxy 后重试；评测镜像仍可通过 `JUDGE_IMAGE_BASE`
配置镜像前缀。部署脚本不会把代理凭据写入仓库或日志。

## 手动启动

```bash
cp .env.prod.example .env.prod
vim .env.prod
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d
```

详细步骤见 [production-deploy.md](../noj-docs/docs/operators/production-deploy.md)。
