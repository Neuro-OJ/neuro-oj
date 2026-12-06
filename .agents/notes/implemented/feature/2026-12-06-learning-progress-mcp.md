# Agent Note: 内置个人学习进度 Streamable HTTP MCP 服务

Status: implemented

## Problem

用户希望通过自己的 AI 助手或本地 Agent 直接查询和更新在 Neuro OJ 中的学习进度，而此前平台仅暴露面向 Web 前端的 REST API，缺少面向 Agent 的标准 Model Context Protocol (MCP) 接入端点与用户接入文档。

## Decision

在 `noj-core` 中新增独立功能切片 `src/features/learning-mcp/`，挂载于 `/api/v1/mcp`，以零新增依赖方式实现无状态 MCP Streamable HTTP（JSON-RPC 2.0，支持 `2025-03-26` 与 `2024-11-05`）：

- **鉴权与隔离**：直接复用 `authMiddleware`（Bearer JWT），所有工具与资源均绑定当前认证用户 `userId`，不接受跨用户标识；配置端点 120 次操作/分钟限流（单次批量最多 20 条，按批内消息条数在分发前逐条计费）与 64 KiB 请求体上限，协议层逐消息捕获业务与系统异常转为带原 `id` 的 JSON-RPC 错误。
- **数据模型与更新语义**：不新增数据库表或迁移，严格经由 `features/knowledge/index.ts`、`features/checkin/index.ts`、`modules/education/index.ts` 复用既有领域服务。提供 7 个只读查询工具（学习总览、知识图谱掌握度、学习推荐、摸底诊断计划、单节点诊断与题阶、打卡进度、班级作业进度）、2 个更新工具（知识图谱摸底自评 `update_knowledge_self_assessment` 与幂等每日打卡 `daily_checkin`）以及 3 个只读资源 URI。摸底自评仅写入 `user_knowledge_placements`，与真实做题掌握度严格隔离。
- **用户文档**：在 `noj-docs/docs/users/learning-progress-mcp.md` 提供面向用户 Agent 的接入指南，并挂入文档站侧边栏与用户索引。

## Alternatives considered

1. **独立本地 stdio MCP Server（新目录 `noj-mcp/`）**：需要用户额外安装与维护本地进程并二次转发 REST API，部署与版本同步成本更高；内置 Streamable HTTP 端点可直接由主流 MCP 客户端零安装接入。
2. **引入外部 `@modelcontextprotocol/sdk` npm 依赖**：需要改动 `deno.lock` 并适配 Node/Deno 传输层差异；MCP Streamable HTTP 核心 JSON-RPC 2.0 分发逻辑精简且可控，零依赖实现更稳定且易于单测。
3. **新增自定义学习进度表与长期 PAT（Personal Access Token）**：需要新增 Drizzle schema、迁移及前端令牌管理页，变更面过大；首期复用现有摸底自评/打卡模型与 Bearer JWT 可最小化风险，后续可平滑扩展 PAT。

## Consequences

- 用户只需携带既有 NOJ JWT 即可让任意支持 Streamable HTTP 的 Agent 查询和更新个人学习进度；代价是 JWT 默认 24 小时过期，长期免刷新接入有待后续引入 PAT 时补齐。
- 端点为无状态设计：`GET /api/v1/mcp` 按规范返回 405，`DELETE /api/v1/mcp` 返回 204，天然支持多副本水平扩展。
- 知识图谱功能关闭（`knowledge_enabled=false`）时，总览工具优雅降级返回 `knowledge.enabled=false`，知识图谱资源读取返回带原 `id` 的 JSON-RPC 错误（`code: -32000`, `data.code: "KNOWLEDGE_DISABLED"`），打卡与作业查询及同批次其他请求不受影响。
- 标准生产部署中 Nitro 代理会从 `/api/v1/auth/login` 响应体删除 `data.token` 并经 `Set-Cookie: noj:token` 下发，用户文档已区分公网代理取 Cookie 与直连 `noj-core` 取 `data.token` 两种获取方式。
- `noj-ui/server/utils/sse-proxy.ts` 的 `isSseRequest` 现限定仅匹配 `GET` 请求，避免携带 `Accept: application/json, text/event-stream` 的 MCP `POST /api/v1/mcp` 被误路由至不透传请求体的 SSE 转发分支。
