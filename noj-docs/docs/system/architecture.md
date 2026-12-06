# 系统微服务架构（Architecture）

Neuro OJ 采用松耦合、高内聚的现代化分布式微服务架构。系统以 **RESTful
API**、**Redis 异步消息队列（MQ）**、**SSE 实时事件广播** 与 **双容器 Docker
隔离沙箱** 为骨干，实现了业务逻辑与重型算力评测的完全解耦。

---

## 全景微服务拓扑图

```mermaid
flowchart TB
    subgraph Clients["客户端接入层"]
        UI["Web 前端 (noj-ui)<br/>Nuxt 4 + Nitro"]
        IDE["VS Code 扩展 (Neuro-OJ/noj-vscode)<br/>TypeScript + Extension API"]
        CLI["运维脚手架 (noj-cli)<br/>Deno 2 单二进制 CLI"]
    end

    subgraph GatewayLayer["接入与安全网关"]
        Nginx["反向代理 (Nginx)<br/>静态资源缓存 / 边缘 TLS 终止"]
    end

    subgraph ServiceLayer["业务与网关服务集群"]
        Core["核心业务引擎 (noj-core)<br/>Deno 2 + Hono<br/>JWT 鉴权 / RBAC / 业务 CRUD"]
        LLMGW["大模型可信网关 (noj-llm-gateway)<br/>Deno 2 + Hono<br/>Key 密文托管 / 额度审计"]
    end

    subgraph StorageLayer["基础设施与状态存储"]
        PG[("PostgreSQL 16<br/>业务数据 / 评测任务与租约")]
        Redis[("Redis 7<br/>缓存 / 跨副本事件 / 令牌黑名单")]
        MinIO[("MinIO / S3<br/>支持包 / 产物提交 / 图片")]
    end

    subgraph JudgeLayer["算力评测调度集群 (noj-judge)"]
        Worker["评测工作节点 (Rust + Tokio)<br/>HTTP Agent 长轮询 / 容器编排"]
        subgraph Sandbox["双容器沙箱隔离区"]
            Eval["Evaluator 容器<br/>evaluate.py 裁判"]
            Sol["Solution 容器<br/>main.py 选手解答"]
        end
    end

    UI --> Nginx
    IDE --> Nginx
    Nginx --> Core
    CLI -. "生产编排与控制" .-> Core

    Core -- "业务数据 / 评测任务与租约" --> PG
    Core --> Redis
    Core --> MinIO
    Core -. "管理配置" .-> LLMGW

    Worker -- "1. 长轮询领取任务" --> Core
    Worker --> Sandbox
    Sandbox -- "2. IPC/RPC 评测交互" --> Worker
    Worker -- "3. 回传评测结果" --> Core
    Core -- "4. SSE 实时推送" --> UI

    Eval -. "短期 eval_token 调用" .-> LLMGW
```

---

## 核心服务组件与技术栈

| 组件模块                 | 核心技术栈                        | 架构职责与边界                                                                                                                       |
| ------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **`noj-core`**           | Deno 2 + Hono + Drizzle ORM       | 提供业务 REST API、JWT 与 RBAC、评测任务与租约调度、结果入库和审计 |
| **`noj-ui`**             | Nuxt 4 + Vue 3 + Tailwind CSS     | **现代 Web 门户**。Nitro 引擎在服务端统一托管注入 HTTP-Only JWT Cookie（`noj:token`），支持 Monaco Editor 智能补全与移动端响应式排版 |
| **`noj-judge`**          | Rust + Tokio + Bollard            | 通过 HTTP Agent API 领取任务、回传结果，管理沙箱容器并执行 NDJSON 编排与资源限制 |
| **`noj-llm-gateway`**    | Deno 2 + Hono + ioredis           | **LLM 专有安全代理**。AES-256 加密托管出题人上游 Provider API Key，为评测容器动态签发短期 `eval_token`，强制实施频率限制与用量审计   |
| **[`noj-vscode`](https://github.com/Neuro-OJ/noj-vscode)**（独立仓库） | TypeScript + VS Code API | **本地 IDE 扩展**。支持在 VS Code 内浏览题目、初始化工作区、本地 Mock 调试、提交代码/ZIP 并查看评测反馈 |
| **`noj-cli`**            | Deno 2（`deno compile` 单二进制） | **官方统一生产部署与运维工具**。负责一键安装部署、集群启停、平滑升级、数据备份与恢复、环境体检                                   |

---

## 基础设施角色

- **PostgreSQL 16**：业务唯一关系型持久层。采用 Drizzle ORM
  驱动和迁移文件（`drizzle/*.sql`），持久化业务数据、评测任务及租约；
- **Redis 7**：支持高频缓存、跨副本事件、物化视图刷新节流及撤销令牌（JTI）黑名单；
- **MinIO / AWS S3**：云原生对象存储。通过安全加固存储纯净题目评测包、选手上传的
  ZIP 训练成果、用户头像与消息附件；
- **Nginx**：作为反向代理接入层，处理前端静态资源缓存，边缘终结 TLS，并将 API
  请求平滑反代至核心微服务。

---

## 一次代码提交的端到端时序生命周期

以下展示一位选手从点击提交按钮到界面弹出评测报告的全流程数据轨迹：

```mermaid
sequenceDiagram
    autonumber
    actor User as 做题选手
    participant UI as noj-ui 前端
    participant Core as noj-core 服务端
    participant DB as PostgreSQL 库
    participant Judge as noj-judge 评测机

    User->>UI: 点击提交 Python 代码
    UI->>Core: POST /api/v1/domains/:slug/submissions (携带代码与题目引用)
    Core->>DB: 校验权限，在同一事务写入提交与评测任务
    Core-->>UI: 返回提交记录 ID
    UI->>Core: 开启 SSE 监听提交状态更新

    Judge->>Core: POST /api/v1/judge-agent/poll 长轮询
    Core->>DB: 领取待执行任务并分配租约
    Core-->>Judge: 返回任务和租约
    Judge->>Core: 按租约下载题目支持包
    Judge->>Judge: 校验镜像白名单，并行拉起 Evaluator 与 Solution 双容器
    Judge->>Judge: 执行 RPC 评测判定，记录得分与测试点用例
    Judge->>Core: POST /api/v1/judge-agent/leases/:leaseId/result 回传结果
    Core->>DB: 校验租约并持久化评测结果
    Core->>Core: 触发榜单节流刷新
    Core->>UI: 经 SSE 通知提交状态更新
    UI-->>User: 渲染测试点详情与分数卡片
```
