# learning-mcp — 个人学习进度 MCP 服务

基于 MCP (Model Context Protocol) Streamable HTTP 规范（`2025-03-26` /
`2024-11-05`）的内置端点，挂载于 `/api/v1/mcp`，让用户可以通过任意支持
Streamable HTTP 的 MCP 客户端（如 Claude Desktop、Cursor、Antigravity
等）查询和更新自己的学习进度。

| 文件               | 职责                                                                       |
| ------------------ | -------------------------------------------------------------------------- |
| `index.ts`         | 唯一对外出口：`feature` 声明与协议/工具类型导出                            |
| `protocol.ts`      | 零依赖 JSON-RPC 2.0 / MCP 协议分发器（单条、批量、通知与错误码）           |
| `tools.ts`         | 9 个学习进度工具与 3 个只读资源适配器，严格复用既有领域服务                |
| `routes.ts`        | Hono 路由（`POST/GET/DELETE /api/v1/mcp`）、`authMiddleware` 与限流        |
| `protocol.test.ts` | 纯逻辑单元测试（无需数据库/Redis）                                         |
| `routes.test.ts`   | 真实 PostgreSQL + Redis 端到端测试（`deno task test:domain learning-mcp`） |

## 鉴权与安全

- 所有请求均经过 `authMiddleware`，需携带 `Authorization: Bearer <JWT>`。
- 所有工具与资源均严格绑定当前认证用户 `userId`，不接受跨用户 `user_id` 参数。
- 写操作沿用既有领域防线与限流：
  - `update_knowledge_self_assessment` 仅写入
    `user_knowledge_placements`，与真实做题掌握度表 `user_knowledge_mastery`
    严格隔离，绝不伪造做题记录（30 次/分钟/用户）；
  - `daily_checkin` 复用到账号维度的签到限流（10
    次/分钟/用户），今日已签时幂等返回当前状态。
- 端点限流：120 次操作/分钟/用户（单次批量请求最多 20
  条，按批内条数在分发前逐条计费）；请求体上限 64 KiB。
- 单条工具/资源调用发生业务或系统异常时，协议层按原 `id` 转为 JSON-RPC
  错误对象返回，不阻断同批次中其他已完成操作的结果。

## 暴露的工具（Tools）

| 工具名                             | 类型 | 说明                                                               |
| ---------------------------------- | ---- | ------------------------------------------------------------------ |
| `get_learning_overview`            | 只读 | 一次性获取打卡统计、知识图谱掌握汇总；传 `domain` 附带推荐与作业   |
| `get_knowledge_mastery`            | 只读 | 按域、领域、掌握状态或自评标记查询知识图谱掌握明细                 |
| `get_learning_recommendations`     | 只读 | 查询指定工作空间下的下一步推荐知识点与推荐题                       |
| `get_knowledge_diagnostic`         | 只读 | 查询摸底诊断计划、领域汇总与高杠杆检查点                           |
| `diagnose_knowledge_node`          | 只读 | 诊断单知识点的缺失前置链；传 `domain` 附带题目阶梯与下一题         |
| `get_checkin_progress`             | 只读 | 查询今日签到、连续天数、月度统计及近 30/90/365 天历史              |
| `get_assignment_progress`          | 只读 | 查询指定工作空间下的「我的作业」列表或单份作业逐题完成进度         |
| `update_knowledge_self_assessment` | 更新 | 更新知识图谱摸底自评（`node_ids` / `area_ids`，`merge`/`replace`） |
| `daily_checkin`                    | 更新 | 执行今日学习打卡（已打卡时幂等返回状态与连续天数）                 |

## 暴露的资源（Resources）

- `noj://learning/mastery` — 我的知识图谱掌握度
- `noj://learning/checkin` — 我的每日学习打卡
- `noj://learning/diagnostic` — 我的摸底诊断计划

## 客户端配置示例

```json
{
  "mcpServers": {
    "neuro-oj-learning": {
      "url": "https://your-noj-host/api/v1/mcp",
      "headers": {
        "Authorization": "Bearer <你的 NOJ JWT>"
      }
    }
  }
}
```
