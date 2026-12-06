/**
 * 个人学习进度 MCP 端到端路由测试（真实 PostgreSQL + Redis）。
 *
 * 运行：`cd noj-core && deno task test:domain learning-mcp`
 */
import { assertEquals, assertExists } from "jsr:@std/assert@^1";
import { Hono } from "hono";
import { createApp } from "../../app.ts";
import { AppError, RateLimitedError } from "../../shared/base/errors.ts";
import type { AuthEnv } from "../../shared/http/hono-env.ts";
import { initRedisForTest } from "../../../tests/helper.ts";
import { resetDbForTest } from "../../../tests/helpers/db.ts";
import { getDb } from "../../shared/db/connection.ts";
import { users } from "../../shared/db/schema.ts";
import { userActorFromAuthenticatedId } from "../../shared/access/actor.ts";
import { _resetBanCacheForTest } from "../../modules/access/identity/services/security/banCache.ts";
import { signToken as signLiveToken } from "../../modules/access/identity/services/security/jwt.ts";
import { hashPassword } from "../../modules/access/identity/services/security/password.ts";
import { updateSetting } from "../../modules/platform/index.ts";
import {
  importPack,
  invalidateKnowledgeGraphCache,
  resolveOfficialPackDir,
} from "../knowledge/index.ts";
import {
  addDomainMember,
  createDomain,
} from "../../../tests/helpers/workspace-actors.ts";
import { createLearningMcpRouter } from "./routes.ts";
import { JSON_RPC_ERROR, MAX_MCP_BATCH_SIZE } from "./protocol.ts";

await resetDbForTest();
await initRedisForTest();

const admin = () => userActorFromAuthenticatedId("0");

async function createUserWithToken(
  prefix = "mcpuser",
): Promise<{ id: string; token: string }> {
  const db = getDb();
  const id = crypto.randomUUID();
  const suffix = id.slice(0, 8);
  const now = new Date().toISOString();
  await db.insert(users).values({
    id,
    username: `${prefix}_${suffix}`,
    email: `${prefix}_${suffix}@example.com`,
    password_hash: await hashPassword("Test123456!"),
    role: "user",
    created_at: now,
    updated_at: now,
  });
  const token = await signLiveToken(
    { sub: id, role: "user" },
    { expiresAt: Math.floor(Date.now() / 1000) + 3600 },
  );
  _resetBanCacheForTest();
  return { id, token };
}

async function mcpPost(
  app: ReturnType<typeof createApp>,
  token: string | null,
  body: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return await app.request("http://localhost/api/v1/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

Deno.test({
  name:
    "learning-mcp: 未认证返回 401；GET 返回 405；DELETE 返回 204；非法 JSON 返回 400",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await resetDbForTest();
    const app = createApp();
    const user = await createUserWithToken();

    const unauth = await mcpPost(app, null, {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    assertEquals(unauth.status, 401);

    const getRes = await app.request("http://localhost/api/v1/mcp", {
      method: "GET",
      headers: { Authorization: `Bearer ${user.token}` },
    });
    assertEquals(getRes.status, 405);
    assertEquals(getRes.headers.get("Allow"), "POST, DELETE");

    const delRes = await app.request("http://localhost/api/v1/mcp", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${user.token}` },
    });
    assertEquals(delRes.status, 204);

    const badJson = await app.request("http://localhost/api/v1/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.token}`,
        "Content-Type": "application/json",
      },
      body: "{not-json",
    });
    assertEquals(badJson.status, 400);
    const badBody = await badJson.json();
    assertEquals(badBody.error.code, -32700);
  },
});

Deno.test({
  name: "learning-mcp: 握手、查询/更新打卡与知识图谱摸底自评并保证用户隔离",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await resetDbForTest();
    await updateSetting("knowledge_enabled", true, admin());
    await importPack(resolveOfficialPackDir());
    invalidateKnowledgeGraphCache();

    const app = createApp();
    const userA = await createUserWithToken("mcpa");
    const userB = await createUserWithToken("mcpb");

    // 1. initialize + notifications/initialized + tools/list
    const initRes = await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assertEquals(initRes.status, 200);
    const initJson = await initRes.json();
    assertEquals(initJson.result.serverInfo.name, "neuro-oj-learning-mcp");

    const notifRes = await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assertEquals(notifRes.status, 202);

    const listRes = await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const listJson = await listRes.json();
    const toolNames = (listJson.result.tools as Array<{ name: string }>).map(
      (t) => t.name,
    );
    assertEquals(toolNames.includes("get_learning_overview"), true);
    assertEquals(toolNames.includes("update_knowledge_self_assessment"), true);
    assertEquals(toolNames.includes("daily_checkin"), true);

    // 2. daily_checkin（首次成功，重复幂等）
    const checkin1 = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "daily_checkin", arguments: {} },
    })).json();
    assertEquals(checkin1.result.isError, false);
    assertEquals(checkin1.result.structuredContent.checked_in, true);
    assertEquals(checkin1.result.structuredContent.already_checked_in, false);
    assertEquals(checkin1.result.structuredContent.streak, 1);

    const checkin2 = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "daily_checkin", arguments: {} },
    })).json();
    assertEquals(checkin2.result.isError, false);
    assertEquals(checkin2.result.structuredContent.already_checked_in, true);
    assertEquals(checkin2.result.structuredContent.streak, 1);

    // 3. 查询摸底诊断计划，取前两个检查点用于更新自评
    const diagRes = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_knowledge_diagnostic", arguments: {} },
    })).json();
    assertEquals(diagRes.result.isError, false);
    const checkpoints = diagRes.result.structuredContent
      .checkpoints as Array<{ node_id: string }>;
    assertEquals(checkpoints.length >= 2, true);
    const node1 = checkpoints[0].node_id;
    const node2 = checkpoints[1].node_id;

    // 4. 更新摸底自评（merge 模式）
    const assessMerge = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "update_knowledge_self_assessment",
        arguments: { node_ids: [node1, node2], mode: "merge" },
      },
    })).json();
    assertEquals(assessMerge.result.isError, false);
    assertEquals(assessMerge.result.structuredContent.total_placed, 2);
    assertEquals(
      (assessMerge.result.structuredContent.placed_nodes as string[]).includes(
        node1,
      ),
      true,
    );

    // 5. 更新摸底自评（replace 模式缩减为 1 个）
    const assessReplace = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "update_knowledge_self_assessment",
        arguments: { node_ids: [node1], mode: "replace" },
      },
    })).json();
    assertEquals(assessReplace.result.isError, false);
    assertEquals(assessReplace.result.structuredContent.total_placed, 1);
    assertEquals(assessReplace.result.structuredContent.placed_nodes, [node1]);

    // 6. 查询总览与节点诊断、资源读取
    const overviewA = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "get_learning_overview", arguments: {} },
    })).json();
    assertEquals(overviewA.result.isError, false);
    assertEquals(
      overviewA.result.structuredContent.checkin.today.checked_in,
      true,
    );
    assertEquals(overviewA.result.structuredContent.knowledge.placed_count, 1);

    const nodeDiag = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "diagnose_knowledge_node",
        arguments: { node_id: node1 },
      },
    })).json();
    assertEquals(nodeDiag.result.isError, false);
    assertEquals(nodeDiag.result.structuredContent.diagnosis.node_id, node1);

    const resourceRes = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 10,
      method: "resources/read",
      params: { uri: "noj://learning/checkin" },
    })).json();
    const checkinResource = JSON.parse(resourceRes.result.contents[0].text);
    assertEquals(checkinResource.today.checked_in, true);

    // 7. 用户隔离：userB 看不到 userA 的打卡与自评记录
    const overviewB = await (await mcpPost(app, userB.token, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "get_learning_overview", arguments: {} },
    })).json();
    assertEquals(overviewB.result.isError, false);
    assertEquals(
      overviewB.result.structuredContent.checkin.today.checked_in,
      false,
    );
    assertEquals(overviewB.result.structuredContent.knowledge.placed_count, 0);

    // 8. 非法知识点 ID 返回工具级 isError: true
    const invalidAssess = await (await mcpPost(app, userA.token, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "update_knowledge_self_assessment",
        arguments: { node_ids: ["does.not.exist"] },
      },
    })).json();
    assertEquals(invalidAssess.result.isError, true);
    assertExists(invalidAssess.result.structuredContent.error);
  },
});

Deno.test({
  name:
    "learning-mcp: 带工作空间查询推荐、作业列表，以及知识图谱关闭时的优雅降级",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await resetDbForTest();
    await updateSetting("knowledge_enabled", true, admin());
    await importPack(resolveOfficialPackDir());
    invalidateKnowledgeGraphCache();

    const app = createApp();
    const user = await createUserWithToken("mcpdom");
    const slug = `mcp-dom-${crypto.randomUUID().slice(0, 6)}`;
    const domain = await createDomain(
      { slug, name: "MCP 测试域", preset: "education" },
      "0",
      { approved: true },
    );
    await addDomainMember(getDb(), domain.id, user.id);

    const recRes = await (await mcpPost(app, user.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_learning_recommendations",
        arguments: { domain: slug, limit: 3 },
      },
    })).json();
    assertEquals(recRes.result.isError, false);
    assertEquals(recRes.result.structuredContent.domain.slug, slug);

    const assignRes = await (await mcpPost(app, user.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "get_assignment_progress",
        arguments: { domain: slug },
      },
    })).json();
    assertEquals(assignRes.result.isError, false);
    assertEquals(assignRes.result.structuredContent.domain, slug);
    assertEquals(
      Array.isArray(assignRes.result.structuredContent.assignments),
      true,
    );

    // 关闭知识图谱后：总览仍可用（knowledge.enabled = false），知识图谱工具返回 KNOWLEDGE_DISABLED
    await updateSetting("knowledge_enabled", false, admin());

    const overviewDisabled = await (await mcpPost(app, user.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_learning_overview", arguments: { domain: slug } },
    })).json();
    assertEquals(overviewDisabled.result.isError, false);
    assertEquals(
      overviewDisabled.result.structuredContent.knowledge.enabled,
      false,
    );

    const masteryDisabled = await (await mcpPost(app, user.token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_knowledge_mastery", arguments: {} },
    })).json();
    assertEquals(masteryDisabled.result.isError, true);
    assertEquals(
      masteryDisabled.result.structuredContent.code,
      "KNOWLEDGE_DISABLED",
    );

    // 资源读取在知识图谱关闭时应返回 HTTP 200 + JSON-RPC 错误（带原 id），且不丢弃同批成功写操作
    const batchRes = await mcpPost(app, user.token, [
      {
        jsonrpc: "2.0",
        id: "checkin-1",
        method: "tools/call",
        params: { name: "daily_checkin", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: "res-mastery",
        method: "resources/read",
        params: { uri: "noj://learning/mastery" },
      },
    ]);
    assertEquals(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assertEquals(Array.isArray(batchJson), true);
    assertEquals(batchJson.length, 2);
    assertEquals(batchJson[0].id, "checkin-1");
    assertEquals(batchJson[0].result.isError, false);
    assertEquals(batchJson[0].result.structuredContent.checked_in, true);
    assertEquals(batchJson[1].id, "res-mastery");
    assertEquals(batchJson[1].error.code, JSON_RPC_ERROR.SERVER_ERROR);
    assertEquals(batchJson[1].error.data.code, "KNOWLEDGE_DISABLED");

    // 超过 MAX_MCP_BATCH_SIZE 的批次直接返回 INVALID_REQUEST
    const oversized = Array.from(
      { length: MAX_MCP_BATCH_SIZE + 1 },
      (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }),
    );
    const oversizedRes = await mcpPost(app, user.token, oversized);
    assertEquals(oversizedRes.status, 200);
    const oversizedJson = await oversizedRes.json();
    assertEquals(oversizedJson.error.code, JSON_RPC_ERROR.INVALID_REQUEST);
  },
});

Deno.test({
  name: "learning-mcp: 批量请求在分发前按消息条数计入用户限流配额",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    await resetDbForTest();
    const user = await createUserWithToken("mcplimit");

    let charged = 0;
    const budget = 4;
    const testApp = new Hono<AuthEnv>();
    testApp.onError((err, c) => {
      if (err instanceof AppError) {
        return c.json(
          { error: err.message, code: err.code },
          err.statusCode as 400 | 401 | 403 | 404 | 429 | 500,
        );
      }
      return c.json({ error: "内部错误" }, 500);
    });
    testApp.route(
      "/api/v1",
      createLearningMcpRouter(undefined, {
        rateLimiter: () => {
          charged++;
          if (charged > budget) {
            return Promise.reject(new RateLimitedError("请求过于频繁", 60));
          }
          return Promise.resolve();
        },
      }),
    );

    // 3 条批量请求消耗 3 单位配额（<= 4）→ 成功
    const okBatch = await testApp.request("http://localhost/api/v1/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: 3, method: "ping" },
      ]),
    });
    assertEquals(okBatch.status, 200);
    assertEquals(charged, 3);

    // 再发 2 条批量请求（累计 5 > 4）→ 分发前即返回 429
    const limitedBatch = await testApp.request("http://localhost/api/v1/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 4, method: "ping" },
        { jsonrpc: "2.0", id: 5, method: "ping" },
      ]),
    });
    assertEquals(limitedBatch.status, 429);
  },
});
