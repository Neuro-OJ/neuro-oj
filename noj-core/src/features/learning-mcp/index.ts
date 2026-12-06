/**
 * 个人学习进度 MCP 功能对外出口（见 README.md）。
 *
 * 其他功能与旧模块只能从这里引用本切片能力；路由挂载在 `/api/v1/mcp`。
 */
import { defineFeature } from "../../shared/feature.ts";
import { createLearningMcpRouter, learningMcpRouter } from "./routes.ts";

export const feature = defineFeature({
  name: "learning-mcp",
  router: learningMcpRouter,
});

export { createLearningMcpRouter, learningMcpRouter };
export {
  createLearningMcpAdapter,
  LEARNING_MCP_RESOURCES,
  LEARNING_MCP_TOOLS,
} from "./tools.ts";
export {
  DEFAULT_PROTOCOL_VERSION,
  errorResponse,
  handleJsonRpcMessage,
  handleJsonRpcPayload,
  JSON_RPC_ERROR,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
  MCP_SERVER_INFO,
  MCP_SERVER_INSTRUCTIONS,
  type McpDispatchContext,
  type McpResourceDefinition,
  type McpResourceReadResult,
  type McpServerAdapter,
  type McpToolAnnotations,
  type McpToolCallResult,
  type McpToolDefinition,
  okResponse,
  SUPPORTED_PROTOCOL_VERSIONS,
  toolError,
  toolSuccess,
} from "./protocol.ts";
