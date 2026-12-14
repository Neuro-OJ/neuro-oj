/**
 * 个人学习进度 MCP Streamable HTTP 路由（挂在 `/api/v1/mcp`）。
 *
 * - `POST /mcp`：鉴权（Bearer JWT）+ 按用户限流 + JSON-RPC 2.0 分发；
 * - `GET /mcp`：无独立 SSE 流，按 MCP Streamable HTTP 规范返回 405；
 * - `DELETE /mcp`：无状态服务端，返回 204 以便客户端优雅结束会话。
 */
import { Hono } from "hono";
import { authMiddleware, isUserAdmin } from "../../modules/access/index.ts";
import { enforceRateLimit } from "../../modules/platform/index.ts";
import type { AuthEnv } from "../../shared/http/hono-env.ts";
import {
  errorResponse,
  handleJsonRpcPayload,
  JSON_RPC_ERROR,
  MAX_MCP_BATCH_SIZE,
  type McpServerAdapter,
} from "./protocol.ts";
import { createLearningMcpAdapter } from "./tools.ts";

/** MCP 单次请求体上限（64 KiB，足以承载合法自评列表，防止滥用）。 */
const MAX_MCP_BODY_BYTES = 64 * 1024;

/** MCP 端点按用户维度的操作限流配置（批量请求按批内条数逐条计费）。 */
export const MCP_ENDPOINT_RATE_LIMIT = {
  windowSec: 60,
  max: 120,
} as const;

export interface LearningMcpRouterOptions {
  /** 可选自定义限流执行器，供单元测试验证批量请求配额扣减。 */
  rateLimiter?: (
    key: string,
    cfg: { windowSec: number; max: number },
  ) => Promise<void>;
}

export function createLearningMcpRouter(
  adapter: McpServerAdapter = createLearningMcpAdapter(),
  options: LearningMcpRouterOptions = {},
): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();
  const chargeLimit = options.rateLimiter ?? enforceRateLimit;

  router.post("/mcp", authMiddleware, async (c) => {
    const userId = c.var.userId;
    const rateLimitKey = `learning-mcp:user:${userId}`;
    // 先扣减 1 单位，确保非法 JSON、超限请求体与超长批次同样受限流保护
    await chargeLimit(rateLimitKey, MCP_ENDPOINT_RATE_LIMIT);

    c.header("Cache-Control", "no-store");

    const declaredLength = c.req.header("content-length");
    if (declaredLength !== undefined) {
      const parsedLength = Number(declaredLength);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_MCP_BODY_BYTES) {
        return c.json(
          errorResponse(
            null,
            JSON_RPC_ERROR.INVALID_REQUEST,
            "请求体超过允许大小上限",
          ),
          413,
        );
      }
    }

    let rawText = "";
    const bodyStream = c.req.raw.body;
    if (bodyStream) {
      const reader = bodyStream.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_MCP_BODY_BYTES) {
            await reader.cancel().catch(() => {});
            return c.json(
              errorResponse(
                null,
                JSON_RPC_ERROR.INVALID_REQUEST,
                "请求体超过允许大小上限",
              ),
              413,
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder().decode(merged);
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

    if (Array.isArray(payload)) {
      if (payload.length > MAX_MCP_BATCH_SIZE) {
        return c.json(
          errorResponse(
            null,
            JSON_RPC_ERROR.INVALID_REQUEST,
            `单次批量请求最多包含 ${MAX_MCP_BATCH_SIZE} 条消息`,
          ),
          200,
        );
      }
      // 批内剩余操作在分发前逐条计入用户配额，防止用批量请求绕过限流放大负载
      for (let i = 1; i < payload.length; i++) {
        await chargeLimit(rateLimitKey, MCP_ENDPOINT_RATE_LIMIT);
      }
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
