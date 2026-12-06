/**
 * MCP (Model Context Protocol) Streamable HTTP JSON-RPC 2.0 协议层。
 *
 * 零外部依赖、无状态处理：支持 `2025-03-26` 与 `2024-11-05` 协议版本，
 * 实现 `initialize`、`ping`、`tools/list`、`tools/call`、
 * `resources/list`、`resources/read` 及通知消息（无 `id`）。
 */

import { AppError } from "../../shared/base/errors.ts";

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-03-26",
  "2024-11-05",
] as const;

export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

/** 单次 JSON-RPC 批量请求允许的最大消息条数，防止批处理放大负载。 */
export const MAX_MCP_BATCH_SIZE = 20;

export const MCP_SERVER_INFO = {
  name: "neuro-oj-learning-mcp",
  version: "0.1.0",
} as const;

export const MCP_SERVER_INSTRUCTIONS =
  "Neuro OJ 个人学习进度 MCP 服务。所有工具和资源均严格绑定当前认证用户，" +
  "可查询知识图谱掌握度、学习推荐、摸底诊断、每日打卡与工作空间作业进度，" +
  "并支持更新知识图谱摸底自评（不伪造真实做题记录）与执行每日学习打卡。";

/** JSON-RPC 2.0 标准错误码。 */
export const JSON_RPC_ERROR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  SERVER_ERROR: -32000,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpResourceReadResult {
  contents: Array<{
    uri: string;
    mimeType: string;
    text: string;
  }>;
}

export interface McpDispatchContext {
  userId: string;
  isAdmin: boolean;
}

export interface McpServerAdapter {
  listTools(): readonly McpToolDefinition[];
  callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: McpDispatchContext,
  ): Promise<McpToolCallResult>;
  listResources(): readonly McpResourceDefinition[];
  readResource(
    uri: string,
    ctx: McpDispatchContext,
  ): Promise<McpResourceReadResult | null>;
}

/** 构造成功 JSON-RPC 响应。 */
export function okResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

/** 构造失败 JSON-RPC 响应。 */
export function errorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

/** 构造文本 + 结构化内容的 MCP 工具成功结果。 */
export function toolSuccess(data: Record<string, unknown>): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError: false,
  };
}

/** 构造 MCP 工具业务错误结果（协议层仍返回 200，工具结果标记 isError: true）。 */
export function toolError(
  message: string,
  code?: string,
  details?: unknown,
): McpToolCallResult {
  const payload: Record<string, unknown> = { error: message };
  if (code) payload.code = code;
  if (details !== undefined) payload.details = details;
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value));
}

function negotiateProtocolVersion(requested: unknown): string {
  if (
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

/**
 * 分发单条 JSON-RPC 2.0 消息。
 *
 * - 通知（不含 `id` 字段）返回 `null`，由 HTTP 层返回 `202 Accepted`；
 * - 请求返回 {@link JsonRpcResponse}。
 */
export async function handleJsonRpcMessage(
  raw: unknown,
  adapter: McpServerAdapter,
  ctx: McpDispatchContext,
): Promise<JsonRpcResponse | null> {
  if (!isPlainObject(raw)) {
    return errorResponse(
      null,
      JSON_RPC_ERROR.INVALID_REQUEST,
      "无效的 JSON-RPC 请求",
    );
  }

  const hasId = Object.prototype.hasOwnProperty.call(raw, "id");
  const id: JsonRpcId = hasId && isValidId(raw.id) ? raw.id : null;

  if (raw.jsonrpc !== "2.0" || typeof raw.method !== "string" || !raw.method) {
    return errorResponse(
      id,
      JSON_RPC_ERROR.INVALID_REQUEST,
      "请求缺少有效的 jsonrpc='2.0' 或 method 字段",
    );
  }
  if (hasId && !isValidId(raw.id)) {
    return errorResponse(
      null,
      JSON_RPC_ERROR.INVALID_REQUEST,
      "无效的 JSON-RPC id 字段",
    );
  }
  if (raw.params !== undefined && !isPlainObject(raw.params)) {
    return errorResponse(
      id,
      JSON_RPC_ERROR.INVALID_PARAMS,
      "params 必须为 JSON 对象",
    );
  }

  const method = raw.method;
  const params = raw.params ?? {};

  // 客户端通知（无 id）：静默接受
  if (!hasId) {
    return null;
  }

  try {
    switch (method) {
      case "initialize": {
        const protocolVersion = negotiateProtocolVersion(
          params.protocolVersion,
        );
        return okResponse(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: MCP_SERVER_INFO,
          instructions: MCP_SERVER_INSTRUCTIONS,
        });
      }

      case "ping":
        return okResponse(id, {});

      case "tools/list":
        return okResponse(id, { tools: adapter.listTools() });

      case "tools/call": {
        const toolName = params.name;
        if (typeof toolName !== "string" || toolName.trim() === "") {
          return errorResponse(
            id,
            JSON_RPC_ERROR.INVALID_PARAMS,
            "tools/call 缺少有效的 name 参数",
          );
        }
        const rawArgs = params.arguments;
        if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
          return errorResponse(
            id,
            JSON_RPC_ERROR.INVALID_PARAMS,
            "tools/call 的 arguments 必须为 JSON 对象",
          );
        }
        const exists = adapter.listTools().some((t) => t.name === toolName);
        if (!exists) {
          return errorResponse(
            id,
            JSON_RPC_ERROR.INVALID_PARAMS,
            `未知工具：${toolName}`,
          );
        }
        const result = await adapter.callTool(toolName, rawArgs ?? {}, ctx);
        return okResponse(id, result);
      }

      case "resources/list":
        return okResponse(id, { resources: adapter.listResources() });

      case "resources/read": {
        const uri = params.uri;
        if (typeof uri !== "string" || uri.trim() === "") {
          return errorResponse(
            id,
            JSON_RPC_ERROR.INVALID_PARAMS,
            "resources/read 缺少有效的 uri 参数",
          );
        }
        const result = await adapter.readResource(uri, ctx);
        if (!result) {
          return errorResponse(
            id,
            JSON_RPC_ERROR.INVALID_PARAMS,
            `未知资源：${uri}`,
          );
        }
        return okResponse(id, result);
      }

      default:
        return errorResponse(
          id,
          JSON_RPC_ERROR.METHOD_NOT_FOUND,
          `不支持的 MCP 方法：${method}`,
        );
    }
  } catch (err) {
    if (err instanceof AppError) {
      return errorResponse(id, JSON_RPC_ERROR.SERVER_ERROR, err.message, {
        code: err.code,
        status: err.statusCode,
      });
    }
    return errorResponse(
      id,
      JSON_RPC_ERROR.INTERNAL_ERROR,
      "内部服务器错误",
    );
  }
}

/**
 * 处理单条或批量 JSON-RPC 2.0 载荷。
 *
 * 返回：
 * - `{ kind: "accepted" }`：全部为通知，HTTP 返回 202；
 * - `{ kind: "json", body }`：单条响应对象或非空批量响应数组，HTTP 返回 200。
 */
export async function handleJsonRpcPayload(
  payload: unknown,
  adapter: McpServerAdapter,
  ctx: McpDispatchContext,
): Promise<
  | { kind: "accepted" }
  | { kind: "json"; body: JsonRpcResponse | JsonRpcResponse[] }
> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return {
        kind: "json",
        body: errorResponse(
          null,
          JSON_RPC_ERROR.INVALID_REQUEST,
          "批量请求不能为空数组",
        ),
      };
    }
    if (payload.length > MAX_MCP_BATCH_SIZE) {
      return {
        kind: "json",
        body: errorResponse(
          null,
          JSON_RPC_ERROR.INVALID_REQUEST,
          `单次批量请求最多包含 ${MAX_MCP_BATCH_SIZE} 条消息`,
        ),
      };
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      const res = await handleJsonRpcMessage(item, adapter, ctx);
      if (res !== null) responses.push(res);
    }
    if (responses.length === 0) return { kind: "accepted" };
    return { kind: "json", body: responses };
  }

  const res = await handleJsonRpcMessage(payload, adapter, ctx);
  if (res === null) return { kind: "accepted" };
  return { kind: "json", body: res };
}
