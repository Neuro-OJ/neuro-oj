# Judge Worker 运维与外部评测机接入

本文覆盖 `noj-judge` 的职责、外部域自建评测机接入（标准 Docker + 纯 HTTPS 出站）、官方标准镜像拉取规范、多域共享授权、两阶段预热升级与远程运维控制。

> **一句话导览**：`noj-judge` 是无状态纯 HTTP Agent Worker，通过出站 HTTP/HTTPS 连接主站 `/api/v1/judge-agent/*`，使用宿主标准 `/var/run/docker.sock` 为每次评测即时创建隔离沙箱容器（用后即毁），不再依赖 Redis 直连、rootless Docker 或 `noj-cli judge`。

## 架构与职责

- **统一单通道（HTTP Agent）**：无论是同编排内置官方兜底评测机（内网 `http://core:8000`），还是外部域管理员自带机器（公网 HTTPS），均使用相同的 Bearer 节点令牌与租约协议领单、下载支持包、上报心跳与回传结果。
- **域专属 / 多域共用 / 全平台通用**：
  - 域管理员在「域设置 → 评测机」创建本域专属节点，**无需平台审批，即建即用**。
  - 节点归属域可向其他域发起共享授权（目标域管理员确认后生效，任一方可随时撤销）。
  - 仅平台管理员可将节点设为全平台通用（`scope=global`）。
- **零自动拉取、仅限官方最新正式版镜像**：平台仅允许使用 NOJ 官方发布的 4 个标准评测镜像的最新正式版（拒绝任何 `-rc` 预发布标签与非官方镜像）。节点启动和心跳会只读扫描本地 Docker 镜像并上报，**绝不自动执行 `docker pull`**；版本缺失或过旧时主站会暂停向该节点派发对应题型任务并在后台展示精确拉取命令。

## 外部域评测机快速接入（标准 Docker）

宿主机仅需安装标准 Docker Engine（无需配置 rootless Docker，无需开放入站端口，无需开放 Redis/PostgreSQL/MinIO 权限）：

### 1. 在主站创建节点

进入「域设置 → 评测机」，点击「添加本域评测机」，填写节点名称、ASCII 标识符（`slug`）与承接资源池（`oi-native` / `ai`），复制系统生成的一次性节点令牌 `JUDGE_NODE_TOKEN`。

### 2. 手动拉取最新正式版官方镜像

按主站提示的版本号（例如 `v0.11.0`，**不要使用 `-rc` 或 `:latest`**）拉取对应镜像：

```bash
# OI 题必需镜像
docker pull ghcr.io/neuro-oj/noj-oi-cpp:v0.11.0

# AI 双容器题必需镜像（若启用 ai 池）
docker pull ghcr.io/neuro-oj/noj-evaluator-python:v0.11.0
docker pull ghcr.io/neuro-oj/noj-solution-python:v0.11.0
docker pull ghcr.io/neuro-oj/noj-solution-ai:v0.11.0
```

### 3. 启动评测机容器

可以直接使用 `docker run`（主站创建成功后会自动拼出完整命令）：

```bash
docker run -d --name noj-judge --restart unless-stopped \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v noj-judge-data:/tmp/noj-judge \
  -e JUDGE_SERVER_URL="https://oj.example.com" \
  -e JUDGE_NODE_TOKEN="noj_jn_你的节点令牌" \
  -e JUDGE_POOLS="oi-native,ai" \
  -e JUDGE_MAX_CONCURRENT_JUDGES="2" \
  ghcr.io/neuro-oj/noj-judge:v0.11.0
```

也可以使用仓库内置模板 `deploy/docker-compose.judge-agent.yml`：

```bash
NOJ_VERSION=v0.11.0 \
JUDGE_SERVER_URL=https://oj.example.com \
JUDGE_NODE_TOKEN=noj_jn_你的节点令牌 \
docker compose -f deploy/docker-compose.judge-agent.yml up -d
```

## 隔离边界与安全基线

- `noj-judge` 调度容器本身以 `root` 运行，以便直接挂载宿主 `/var/run/docker.sock` 管理评测沙箱容器；请尽量在独立评测机宿主机上部署。
- **沙箱内不可信用户代码的隔离底线保持不变**：每个评测容器均强制施加非特权 `USER noj`、`cap_drop: ALL`、`no-new-privileges`、`network_mode: none`（默认）、`ipc_mode: none`、`pids_limit: 256`、`readonly_rootfs + tmpfs`、内存与 CPU 限额，且绝不向用户容器挂载 Docker socket 或宿主目录。
- **远程配置护栏**：主站可远程下发并发上限（只能小于等于机器本地 `JUDGE_MAX_CONCURRENT_JUDGES`）、启用资源池与排空开关（`draining`），绝不接受远程修改命令白名单、镜像白名单或放宽网络策略。
- **防伪造回传与同源资产代理**：每个任务分配一次性 `lease_token`，主站严格校验 `node_id + lease_token + submission_id`；支持包与提交产物通过主站租约代理流式下发，`noj-judge` 仅向同源 `JUDGE_SERVER_URL` 附带令牌。

## 日常运维与两阶段预热升级

- **平滑排空与停机**：在主站后台将节点切为 `draining`（或对容器发送 `SIGTERM`），节点会立即停止领取新任务，等待在途评测完成后退出（建议 `stop_grace_period >= 120s`）。
- **免重启镜像升级（两阶段预热）**：
  - 过渡期：主站配置 `NOJ_NEXT_OFFICIAL_IMAGE_VERSION` / `NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE` 后，未预拉的域顶部会展示不可关闭的升级预告横幅。管理员在宿主机执行后台一键提供的 `docker pull` 即可，**无需重启 `noj-judge` 容器**，下一次心跳（约 10 秒）自动识别就绪；
  - 切换日：主站切换 `NOJ_OFFICIAL_IMAGE_VERSION` 后，已预拉节点零停机切换，未及时升级节点暂停接新单并可在补拉后约 10 秒自动恢复。
- **令牌轮换与吊销**：若节点凭据疑似泄露，可在主站点击「轮换节点令牌」或直接置为 `revoked`，旧令牌立即失效。
