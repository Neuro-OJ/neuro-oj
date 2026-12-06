# 学习进度 MCP 接入指南（面向用户 Agent）

Neuro OJ 内置了符合 **Model Context Protocol (MCP) Streamable HTTP** 规范的学习进度服务（端点：`/api/v1/mcp`）。你可以将自己的 AI 助手或本地 Agent（如 Antigravity、Cursor、Claude Desktop 等）接入该服务，让 Agent 直接查询并更新你的个人学习进度。

::: tip 安全与数据边界
- **严格本人隔离**：所有工具与资源均绑定当前登录用户的身份，只能读写你自己的数据，无法访问他人记录。
- **不伪造做题成绩**：更新知识图谱进度时仅写入「摸底自评」表（`user_knowledge_placements`），用于冷启动解锁前沿推荐，**不会**篡改真实做题掌握度与班级统计矩阵。
:::

---

## 1. 端点与协议信息

| 项目         | 说明                                                          |
| ------------ | ------------------------------------------------------------- |
| MCP 端点     | `https://<你的 NOJ 域名>/api/v1/mcp`                          |
| 传输协议     | Streamable HTTP（JSON-RPC 2.0，支持 `2025-03-26` / `2024-11-05`） |
| 鉴权方式     | HTTP 请求头 `Authorization: Bearer <你的 NOJ JWT>`            |
| HTTP 方法    | `POST`（JSON-RPC 请求/通知）、`DELETE`（优雅结束会话，204）；`GET` 返回 405 |
| 限流策略     | 端点 120 次操作/分钟（单次批量最多 20 条，按批内条数逐条计费）；自评更新 30 次/分钟；每日打卡 10 次/分钟 |

---

## 2. 第一步：获取访问令牌（JWT）

目前 MCP 复用 Neuro OJ 的登录态 JWT。调用 `/api/v1/mcp` 时，无论直连 `noj-core` 还是经公网反代（Nginx → Nitro），客户端发送 `Authorization: Bearer <JWT>` 都会透传到后端鉴权。

### 方式一：标准生产部署（经公网域名 Nginx → Nitro 代理）

在标准生产部署下，公网域名的 `POST /api/v1/auth/login` 会由 Nitro 代理拦截：为防止浏览器端 XSS 读取令牌，代理会从 JSON 响应体中移除 `data.token`，并通过 **`Set-Cookie: noj:token=<JWT>; HttpOnly`** 响应头下发令牌（若站点自定义了 `NUXT_PUBLIC_AUTH_COOKIE_PREFIX`，Cookie 名为 `<prefix>:token`）。

你可以直接用 `curl` 读取响应头中的 `noj:token`（如账号已开启两步验证 2FA，请在请求体补充 `"code": "<6位验证码或恢复码>"`；需要更长有效期可加 `"remember": true`）：

```bash
NOJ_JWT="$(curl -sS -D - -o /dev/null \
  -X POST "https://<你的 NOJ 域名>/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{
    "login": "<你的用户名或邮箱>",
    "password": "<你的密码>",
    "remember": true
  }' \
  | sed -n 's/^[Ss]et-[Cc]ookie:[[:space:]]*noj:token=\([^;]*\).*/\1/p' \
  | tr -d '\r' | head -n 1)"

echo "$NOJ_JWT"
```

也可以在已登录的浏览器中打开开发者工具（DevTools → Application / Storage → Cookies），直接复制当前站点下的 `noj:token` Cookie 值。

### 方式二：本地开发 / 直连 `noj-core`（不经 Nitro 代理）

如果你直连 `noj-core` 端口（如本地开发 `http://localhost:8000`），`POST /api/v1/auth/login` 会直接在 JSON 响应体的 `data.token` 字段返回 JWT：

```bash
curl -sS -X POST "http://localhost:8000/api/v1/auth/login" \
  -H "Content-Type: application/json" \
  -d '{
    "login": "<你的用户名或邮箱>",
    "password": "<你的密码>"
  }'
```

::: warning 令牌保管与有效期
- 默认 JWT 有效期为 **24 小时**（登录时传 `"remember": true` 可使用站点配置的长有效期）；过期后重新登录获取即可。
- **修改或重置密码**后，所有旧令牌会立即失效，需要重新获取并更新客户端配置。
- 请勿将令牌写入公开仓库、截图或分享给他人。
:::

---

## 3. 第二步：配置你的 Agent / MCP 客户端

任何支持 **Streamable HTTP** 远程 MCP 的客户端，都可以直接使用以下配置模板：

```json
{
  "mcpServers": {
    "neuro-oj-learning": {
      "url": "https://<你的 NOJ 域名>/api/v1/mcp",
      "headers": {
        "Authorization": "Bearer <你的 NOJ JWT>"
      }
    }
  }
}
```

### 常见客户端配置位置参考

- **Cursor**：在项目 `.cursor/mcp.json` 或全局 `~/.cursor/mcp.json` 中添加上述 `mcpServers` 配置。
- **Antigravity / 支持远程 HTTP MCP 的桌面客户端**：在 MCP Server 设置中添加 Streamable HTTP 服务，填入 URL 与 `Authorization` 请求头。
- **自定义 Agent / 脚本**：直接向 `/api/v1/mcp` 发送 `POST` JSON-RPC 2.0 请求（见下方连通性测试）。

---

## 4. 第三步：连通性自检（可选）

你可以先用 `curl` 验证令牌和 MCP 握手是否正常：

```bash
# 1. MCP 初始化握手（按 MCP Streamable HTTP 规范携带 Accept 头）
curl -sS -X POST "https://<你的 NOJ 域名>/api/v1/mcp" \
  -H "Authorization: Bearer <你的 NOJ JWT>" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-03-26",
      "capabilities": {},
      "clientInfo": { "name": "curl-check", "version": "1.0.0" }
    }
  }'

# 2. 查看可用工具列表
curl -sS -X POST "https://<你的 NOJ 域名>/api/v1/mcp" \
  -H "Authorization: Bearer <你的 NOJ JWT>" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/list"
  }'
```

返回 `serverInfo.name = "neuro-oj-learning-mcp"` 与 9 个工具清单即表示接入成功。

---

## 5. 可用能力清单

### 查询类工具（只读）

| 工具名                         | 参数                                                              | 说明                                                             |
| ------------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| `get_learning_overview`        | `domain?`（工作空间 slug）                                        | 一次获取今日打卡、连续天数、知识图谱整体进度；传 `domain` 附带推荐与作业摘要 |
| `get_knowledge_mastery`        | `domain?`, `area?`, `state?` (`none`/`learning`/`mastered`), `placed_only?` | 查询知识点掌握明细与筛选                                         |
| `get_learning_recommendations` | `domain`（必填）, `limit?`（1–20，默认 5）                        | 获取该工作空间下的下一步推荐知识点与推荐题目                     |
| `get_knowledge_diagnostic`     | `domain?`                                                         | 获取摸底诊断计划：各领域进度汇总、已自评节点与高杠杆检查点       |
| `diagnose_knowledge_node`      | `node_id`（必填）, `domain?`                                      | 诊断某知识点的缺失前置链；传 `domain` 时附带题阶与下一道推荐题   |
| `get_checkin_progress`         | `month?` (`YYYY-MM`), `history_days?` (`30`/`90`/`365`)           | 查询今日签到状态、连续天数、当月/累计统计及历史签到日期          |
| `get_assignment_progress`      | `domain`（必填）, `assignment_id?`, `scope?` (`on_time`/`current`), `page?` | 不传 `assignment_id` 返回我的作业列表；传入则返回该作业逐题进度  |

### 更新类工具（写入）

| 工具名                             | 参数                                                        | 说明                                                                 |
| ---------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------- |
| `update_knowledge_self_assessment` | `node_ids?: string[]`, `area_ids?: string[]`, `mode?` (`merge` / `replace`) | 更新知识图谱摸底自评：`merge`（默认）增量追加；`replace` 替换全部自评项（保留诊断通过记录） |
| `daily_checkin`                    | 无                                                          | 执行今日学习打卡；若今日已打过卡，会幂等返回 `already_checked_in: true` 与当前连续天数 |

### 只读资源（Resources）

支持 MCP Resources 的客户端还可以直接读取以下 URI：

- `noj://learning/mastery` — 我的知识图谱掌握度
- `noj://learning/checkin` — 我的每日学习打卡与近 30 天记录
- `noj://learning/diagnostic` — 我的摸底诊断计划

---

## 6. 推荐给 Agent 的对话示例

接入完成后，你可以直接用自然语言让 Agent 帮你管理学习进度：

- **日常复盘与打卡**：
  > “帮我看看我在 `system` 工作空间的学习总览，顺便帮我完成今天的学习打卡。”
- **制定下一步刷题计划**：
  > “查询我在 `system` 域里接下来的 5 个推荐知识点和对应推荐题，帮我安排本周的练习计划。”
- **卡题诊断**：
  > “我做 `dp.knapsack` 相关题很吃力，帮我诊断一下这个知识点还缺哪些前置，并列出在 `system` 域的练习阶梯。”
- **冷启动摸底自评**：
  > “先看一下我的摸底诊断计划，然后把我已经掌握的基础知识点通过 `merge` 模式更新到自评里。”
- **作业跟进**：
  > “查一下我在 `class-2026` 工作空间里有哪些未完成的班级作业，看看最近一份作业的逐题完成情况。”

::: tip 给自定义 Agent 的系统提示建议
如果你在编写自己的 Agent System Prompt，建议加入以下约束：
1. 先调用 `get_learning_overview` 或 `get_knowledge_diagnostic` 获取准确的 `domain`、`node_id` 或 `area_id`，不要凭空猜测知识点 ID。
2. 调用 `update_knowledge_self_assessment` 且使用 `mode: "replace"` 前，先向用户确认，以免误清既有自评记录。
3. 当工具返回 `isError: true` 时，直接向用户转述其中的 `error` 与 `code` 原因。
:::

---

## 7. 常见问题排查

| 现象 / 错误码                  | 原因                                       | 处理方式                                                       |
| ------------------------------ | ------------------------------------------ | -------------------------------------------------------------- |
| HTTP `401 Unauthorized`        | 未带令牌、缺少 `Bearer ` 前缀、令牌过期或改密失效 | 重新调用 `/api/v1/auth/login` 获取新 JWT 并更新客户端请求头    |
| HTTP `403 PASSWORD_CHANGE_REQUIRED` | 账号处于强制首次改密状态              | 先在网页端完成密码修改，再重新登录获取新 JWT                   |
| HTTP `429 Too Many Requests`   | 触发了每分钟请求或写操作限流               | 降低调用频率，等待响应头 `Retry-After` 指示的秒数后重试        |
| 工具返回 `KNOWLEDGE_DISABLED`  | 当前站点管理员关闭了知识图谱功能           | 知识图谱相关工具暂不可用；打卡与作业工具以及总览的其余部分不受影响 |
| 工具返回未知知识点或工作空间   | 传入的 `node_id`、`area_id` 或 `domain` 不存在/无权访问 | 先调用 `get_knowledge_diagnostic` 核对合法 ID，确认已加入对应工作空间 |
