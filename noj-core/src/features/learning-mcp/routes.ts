/**
 * 个人学习进度 MCP Streamable HTTP 路由（挂在 `/api/v1/mcp`）。
 *
 * - `POST /mcp`：鉴权（Bearer JWT）+ 按用户限流 + JSON-RPC 2.0 分发；
 * - `GET /mcp`：无独立 SSE 流，按 MCP Streamable HTTP 规范返回 405；
 * - `DELETE /mcp`：无状态服务端，返回 204 以便客户端优雅结束会话。
 */
import { Hono } from "hono";
import { authMiddleware } from "../../modules/access/index.ts";
import { isUserAdmin } from "../../modules/access/contracts/cross-module/identity_services_security_permissions.ts";
import { enforceRateLimit } from "../../modules/platform/index.ts";
import type { AuthEnv } from "../../shared/http/hono-env.ts";
import {
  errorResponse,
  handleJsonRpcPayload,
  JSON_RPC_ERROR,
  type McpServerAdapter,
} from "./protocol.ts";
import { createLearningMcpAdapter } from "./tools.ts";

/** MCP 单次请求体上限（64 KiB，足以承载合法自评列表，防止滥用）。 */
const MAX_MCP_BODY_BYTES = 64 * 1024;

export function createLearningMcpRouter(
  adapter: McpServerAdapter = createLearningMcpAdapter(),
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.post("/mcp", authMiddleware, async (c) => {
    const userId = c.var.userId;
    await enforceRateLimit(`learning-mcp:user:${userId}`, {
      windowSec: 60,
      max: 120,
    });

    c.header("Cache-Control", "no-store");

    const rawText = await c.req.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_MCP_BODY_BYTES) {
      return c.json(
        errorResponse(
          null,
          JSON_RPC_ERROR.INVALID_REQUEST,
          "请求体超过允许大小上限",
        ),
        413,
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawText);
    } catch {
      return c.json(
        errorResponse(null, JSON_RPC_ERROR.PARSE_ERROR, "无效的 JSON 请求体"),
        400,
      );
    }

    let isAdmin = false;
    try {
      isAdmin = await isUserAdmin(userId);
    } catch {
      isAdmin = false;
    }

    const outcome = await handleJsonRpcPayload(payload, adapter, {
      userId,
      isAdmin,
    });

    if (outcome.kind === "accepted") {
      return c.body(null, 202);
    }
    return c.json(outcome.body, 200);
  });

  router.get("/mcp", authMiddleware, (c) => {
    c.header("Allow", "POST, DELETE");
    return c.json(
      {
        error: "该 MCP 端点仅支持 Streamable HTTP POST JSON-RPC 请求",
        code: "METHOD_NOT_ALLOWED",
      },
      405,
    );
  });

  router.delete("/mcp", authMiddleware, (c) => {
    return c.body(null, 204);
  });

  return router;
}

export const learningMcpRouter = createLearningMcpRouter();
