# 通用环境变量

> 由 `src/config.rs` 解析。`.env.example` 只是样例，Rust
> **不自动加载** `.env`，需由启动环境 / Compose 注入。OI Docker 镜像变量见
> [env-oi.md](env-oi.md)；支持包下载与缓存变量见 [sandbox.md](sandbox.md)。

| 变量                                 | 默认值                        | 说明                                                                                                                                      |
| ------------------------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `JUDGE_SERVER_URL`                   | `http://127.0.0.1:8000`       | 主站 Core HTTP/HTTPS 地址（方案 Y 统一经 `/api/v1/judge-agent/*` 出站通信）                                                               |
| `JUDGE_NODE_TOKEN`                   | 必填                          | 节点唯一认证令牌（`noj_jn_...`），在主站「域设置 → 评测机」或「管理后台 → 评测机节点」生成，内置兜底节点使用 `NOJ_BUILTIN_JUDGE_TOKEN`   |
| `JUDGE_POOLS`                        | `oi-native,ai`                | 节点声明启用的题型资源池（支持 `oi-native`、`ai`，逗号分隔；兼容别名 `JUDGE_RESOURCE_POOLS`）                                            |
| `JUDGE_POLL_WAIT_MS`                 | `20000`                       | 长轮询 `/poll` 等待毫秒数（有效范围 `1000-25000`）                                                                                        |
| `JUDGE_HEARTBEAT_INTERVAL_SECS`      | `10`                          | 默认心跳上报间隔秒数（可由主站下发的 `desired_config` 动态调整）                                                                          |
| `WORK_DIR`                           | `/tmp/noj-judge`              | 临时工作目录（同时保存结果投递失败时的本地 fallback 文件）                                                                                |
| `JUDGE_MAX_CONCURRENT_JUDGES`        | `2`                           | 单个节点本地并发硬上限（有效范围 `1-1024`）；主站远程下发的并发数只能小于等于该值                                                         |
| `JUDGE_CPU_LIMIT_MILLICORES`         | `1000`                        | 每个评测沙箱容器 CPU 上限（1000m = 1 核，有效范围 `100-16000`）                                                                           |
| `JUDGE_PREDICTION_WORKSPACE_MB`      | `2048`                        | prediction 题 Evaluator `/workspace`（tmpfs）缺省大小（MB，有效范围 `512-16384`）                                                         |
| `JUDGE_INSTANCE_ID`                  | 确定性派生 `noj-{hash12}`     | 实例标识（容器清理标签，重启不变）；多副本共享 `WORK_DIR` 时请为每个副本显式指定唯一值                                                    |
| `JUDGE_IMAGE_REGISTRY`               | `ghcr.io/neuro-oj`            | 官方标准评测镜像仓库前缀（只允许官方 4 镜像的最新正式版，拒绝非官方镜像与 `-rc` 预发布标签）                                              |
| `JUDGE_IMAGE_PREFIX`                 | `noj-`                        | 官方镜像逻辑名前缀                                                                                                                        |
| `JUDGE_COMMAND_WHITELIST`            | `python3,deno,node,bash,sh`   | 允许的命令可执行文件白名单（逗号分隔）                                                                                                    |
| `JUDGE_ALLOW_EVALUATOR_NETWORK`      | `false`                       | 是否允许 Evaluator 容器联网（LLM 题需开启）                                                                                               |
| `JUDGE_EVALUATOR_NETWORK`            | `noj-eval-net`                | Evaluator 联网时加入的 Docker 网络名；生产校验**禁止** `bridge`/`host`                                                                    |
| `JUDGE_MAX_EVALUATOR_TIME_MS`        | `300000`                      | 单次评测 Evaluator 总时长硬上限（毫秒）                                                                                                   |
| `JUDGE_MAX_SOLUTION_CALL_TIMEOUT_MS` | `60000`                       | 单次调用超时硬上限（毫秒）                                                                                                                |
| `JUDGE_DOCKER_HOST`                  | `unix:///var/run/docker.sock` | 宿主机标准 Docker daemon Unix socket 地址（仅允许 `unix://` 协议）                                                                        |
| `JUDGE_TOKIO_WORKER_THREADS`         | `clamp(cpu_cores, 2, 4)`      | Tokio 异步 worker 线程数（正整数，默认按宿主机核数收敛在 `2–4` 之间，降低多线程 glibc arena 内存占用）                                  |
| `JUDGE_TOKIO_MAX_BLOCKING_THREADS`   | `32`                          | Tokio `spawn_blocking` 最大阻塞线程数（正整数，避免默认 512 阻塞线程导致线程栈与分配器碎片膨胀）                                          |

> 旧版 Redis 队列变量（`REDIS_URL`、`JUDGE_QUEUE`、`JUDGE_QUEUE_LAYOUT`、`RESULT_QUEUE`、`JUDGE_USER_CLAIM_*`）与 rootless Docker 检查变量（`JUDGE_REQUIRE_ISOLATED_DOCKER`）均已移除。

新增变量必须同时写进本表与 `.env.example`。
