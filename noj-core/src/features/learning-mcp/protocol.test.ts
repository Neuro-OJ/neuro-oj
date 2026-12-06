/**
 * MCP Streamable HTTP JSON-RPC 2.0 协议层纯逻辑单元测试（无需数据库/Redis）。
 */
import { assertEquals, assertExists } from "jsr:@std/assert@^1";
import { AppError } from "../../shared/base/errors.ts";
import {
  DEFAULT_PROTOCOL_VERSION,
  handleJsonRpcMessage,
  handleJsonRpcPayload,
  JSON_RPC_ERROR,
  MAX_MCP_BATCH_SIZE,
  MCP_SERVER_INFO,
  type McpServerAdapter,
  toolError,
  toolSuccess,
} from "./protocol.ts";

function makeStubAdapter(): McpServerAdapter {
  return {
    listTools: () => [
      {
        name: "echo_tool",
        description: "回显参数",
        inputSchema: {
          type: "object",
          properties: { msg: { type: "string" } },
        },
      },
      {
        name: "fail_tool",
        description: "返回业务错误",
        inputSchema: { type: "object" },
      },
    ],
    callTool(name, args, ctx) {
      if (name === "fail_tool") {
        return Promise.resolve(toolError("业务校验失败", "VALIDATION_ERROR"));
      }
      return Promise.resolve(
        toolSuccess({
          userId: ctx.userId,
          msg: args.msg ?? "default",
        }),
      );
    },
    listResources: () => [
      {
        uri: "noj://test/sample",
        name: "样例资源",
        description: "测试用资源",
        mimeType: "application/json",
      },
    ],
    readResource(uri, ctx) {
      if (uri !== "noj://test/sample") return Promise.resolve(null);
      return Promise.resolve({
        contents: [{
          uri,
          mimeType: "application/json",
          text: JSON.stringify({ userId: ctx.userId }),
        }],
      });
    },
  };
}

const CTX = { userId: "user-1", isAdmin: false };

Deno.test("protocol: initialize 协商协议版本与能力声明", async () => {
  const adapter = makeStubAdapter();
  const res = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    },
    adapter,
    CTX,
  );
  assertExists(res);
  assertEquals(res.id, 1);
  assertEquals(res.error, undefined);
  const result = res.result as Record<string, unknown>;
  assertEquals(result.protocolVersion, "2024-11-05");
  assertEquals(result.serverInfo, MCP_SERVER_INFO);

  // 未知版本回退到默认协议版本
  const fallback = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2099-01-01" },
    },
    adapter,
    CTX,
  );
  assertEquals(
    (fallback?.result as Record<string, unknown>).protocolVersion,
    DEFAULT_PROTOCOL_VERSION,
  );
});

Deno.test("protocol: notifications 返回 null（HTTP 202）", async () => {
  const adapter = makeStubAdapter();
  const res = await handleJsonRpcMessage(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    adapter,
    CTX,
  );
  assertEquals(res, null);

  const outcome = await handleJsonRpcPayload(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    adapter,
    CTX,
  );
  assertEquals(outcome, { kind: "accepted" });
});

Deno.test("protocol: ping、tools/list 与 tools/call 正常分发", async () => {
  const adapter = makeStubAdapter();

  const pingRes = await handleJsonRpcMessage(
    { jsonrpc: "2.0", id: "p1", method: "ping" },
    adapter,
    CTX,
  );
  assertEquals(pingRes?.result, {});

  const listRes = await handleJsonRpcMessage(
    { jsonrpc: "2.0", id: "l1", method: "tools/list" },
    adapter,
    CTX,
  );
  const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
  assertEquals(tools.map((t) => t.name), ["echo_tool", "fail_tool"]);

  const callRes = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: "c1",
      method: "tools/call",
      params: { name: "echo_tool", arguments: { msg: "hello" } },
    },
    adapter,
    CTX,
  );
  const callResult = callRes?.result as {
    isError: boolean;
    structuredContent: Record<string, unknown>;
  };
  assertEquals(callResult.isError, false);
  assertEquals(callResult.structuredContent, {
    userId: "user-1",
    msg: "hello",
  });

  const failRes = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: "c2",
      method: "tools/call",
      params: { name: "fail_tool", arguments: {} },
    },
    adapter,
    CTX,
  );
  const failResult = failRes?.result as {
    isError: boolean;
    structuredContent: Record<string, unknown>;
  };
  assertEquals(failResult.isError, true);
  assertEquals(failResult.structuredContent.code, "VALIDATION_ERROR");
});

Deno.test("protocol: resources/list 与 resources/read 正常与未知 URI 校验", async () => {
  const adapter = makeStubAdapter();

  const listRes = await handleJsonRpcMessage(
    { jsonrpc: "2.0", id: 1, method: "resources/list" },
    adapter,
    CTX,
  );
  const resources =
    (listRes?.result as { resources: Array<{ uri: string }> }).resources;
  assertEquals(resources.length, 1);
  assertEquals(resources[0].uri, "noj://test/sample");

  const readRes = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri: "noj://test/sample" },
    },
    adapter,
    CTX,
  );
  const contents =
    (readRes?.result as { contents: Array<{ text: string }> }).contents;
  assertEquals(JSON.parse(contents[0].text), { userId: "user-1" });

  const unknownRes = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "noj://test/missing" },
    },
    adapter,
    CTX,
  );
  assertEquals(unknownRes?.error?.code, JSON_RPC_ERROR.INVALID_PARAMS);
});

Deno.test("protocol: 未知方法、非法参数与批量请求处理", async () => {
  const adapter = makeStubAdapter();

  const unknownMethod = await handleJsonRpcMessage(
    { jsonrpc: "2.0", id: 10, method: "prompts/list" },
    adapter,
    CTX,
  );
  assertEquals(unknownMethod?.error?.code, JSON_RPC_ERROR.METHOD_NOT_FOUND);

  const unknownTool = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "nonexistent" },
    },
    adapter,
    CTX,
  );
  assertEquals(unknownTool?.error?.code, JSON_RPC_ERROR.INVALID_PARAMS);

  const batch = await handleJsonRpcPayload(
    [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ],
    adapter,
    CTX,
  );
  assertEquals(batch.kind, "json");
  if (batch.kind === "json") {
    assertEquals(Array.isArray(batch.body), true);
    assertEquals((batch.body as unknown[]).length, 2);
  }

  const emptyBatch = await handleJsonRpcPayload([], adapter, CTX);
  assertEquals(emptyBatch.kind, "json");
  if (emptyBatch.kind === "json" && !Array.isArray(emptyBatch.body)) {
    assertEquals(emptyBatch.body.error?.code, JSON_RPC_ERROR.INVALID_REQUEST);
  }

  const oversized = Array.from({ length: MAX_MCP_BATCH_SIZE + 1 }, (_, i) => ({
    jsonrpc: "2.0",
    id: i + 1,
    method: "ping",
  }));
  const oversizedRes = await handleJsonRpcPayload(oversized, adapter, CTX);
  assertEquals(oversizedRes.kind, "json");
  if (oversizedRes.kind === "json" && !Array.isArray(oversizedRes.body)) {
    assertEquals(
      oversizedRes.body.error?.code,
      JSON_RPC_ERROR.INVALID_REQUEST,
    );
  }
});

Deno.test("protocol: 单条资源/工具抛错转为带原 id 的 JSON-RPC 错误且不丢弃批次中其他成功响应", async () => {
  const base = makeStubAdapter();
  const adapter: McpServerAdapter = {
    ...base,
    readResource(uri) {
      if (uri === "noj://test/disabled") {
        return Promise.reject(
          new AppError("知识图谱功能已关闭", 404, "KNOWLEDGE_DISABLED"),
        );
      }
      if (uri === "noj://test/boom") {
        return Promise.reject(new Error("unexpected db crash"));
      }
      return base.readResource(uri, CTX);
    },
  };

  const outcome = await handleJsonRpcPayload(
    [
      {
        jsonrpc: "2.0",
        id: "ok-1",
        method: "tools/call",
        params: { name: "echo_tool", arguments: { msg: "saved" } },
      },
      {
        jsonrpc: "2.0",
        id: "err-disabled",
        method: "resources/read",
        params: { uri: "noj://test/disabled" },
      },
      {
        jsonrpc: "2.0",
        id: "err-boom",
        method: "resources/read",
        params: { uri: "noj://test/boom" },
      },
    ],
    adapter,
    CTX,
  );

  assertEquals(outcome.kind, "json");
  if (outcome.kind === "json" && Array.isArray(outcome.body)) {
    assertEquals(outcome.body.length, 3);
    assertEquals(outcome.body[0].id, "ok-1");
    assertEquals(outcome.body[0].error, undefined);

    assertEquals(outcome.body[1].id, "err-disabled");
    assertEquals(outcome.body[1].error?.code, JSON_RPC_ERROR.SERVER_ERROR);
    assertEquals(outcome.body[1].error?.data, {
      code: "KNOWLEDGE_DISABLED",
      status: 404,
    });

    assertEquals(outcome.body[2].id, "err-boom");
    assertEquals(outcome.body[2].error?.code, JSON_RPC_ERROR.INTERNAL_ERROR);
    assertEquals(outcome.body[2].error?.message, "内部服务器错误");
  }
});
