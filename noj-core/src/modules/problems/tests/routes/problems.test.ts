import { assertEquals } from "jsr:@std/assert@^1";
import { eq } from "drizzle-orm";
import { initRedisForTest } from "../../../../../tests/helper.ts";
import { createApp } from "../../../../app.ts";
import { createProblem } from "../../index.ts";
import { getDb } from "../../../../shared/db/connection.ts";
import {
  domainProblemBindings,
  problems,
} from "../../../../shared/db/schema.ts";
import { createUserToken, jsonRequest } from "../../../../../tests/helper.ts";

// 独立测试数据库始终可用

const ts = Date.now();

// 模块级 setup：创建跨测试共享的测试题目
await resetDbForTest();
await initRedisForTest();
const MODULE_PROBLEM = await createProblem({
  title: `模块级测试题目 ${ts}`,
  description: "测试描述",
  difficulty: "easy",
  runtime_config: {
    evaluator: {
      image: "noj-evaluator-python",
      command: "python3 /workspace/evaluate.py",
      time_limit_ms: 5000,
      memory_limit_mb: 512,
    },

    solution: {
      image: "noj-solution-python",
      call_timeout_ms: 2000,
      memory_limit_mb: 512,
    },
  },
});
const TEST_PROBLEM_ID = MODULE_PROBLEM.id;

/** 创建测试题目并可按需写入可见性/支持包 URL（模拟服务端私有题）。 */
async function createProblemForTest(opts: {
  visibility?: "public" | "private";
  support_package_storage_url?: string;
  is_objective?: boolean;
} = {}): Promise<{ id: string; owner_id: string }> {
  const created = await createProblem({
    title: `路由可见性测试题 ${Date.now()}_${
      Math.random().toString(36).slice(2, 8)
    }`,
    description: "测试描述",
    difficulty: "easy",
    is_objective: opts.is_objective === true,
    ...(opts.is_objective === true ? {} : {
      runtime_config: {
        evaluator: {
          image: "noj-evaluator-python",
          command: "python3 /workspace/evaluate.py",
          time_limit_ms: 5000,
          memory_limit_mb: 512,
        },
        solution: {
          image: "noj-solution-python",
          call_timeout_ms: 2000,
          memory_limit_mb: 512,
        },
      },
    }),
  });
  const db = getDb();
  const updates: Partial<typeof problems.$inferSelect> = {};
  if (opts.visibility) {
    updates.visibility = opts.visibility;
    await db.update(domainProblemBindings).set({
      visibility: opts.visibility === "public" ? "public" : "members",
    })
      .where(eq(domainProblemBindings.problem_id, created.id));
  }
  if (opts.support_package_storage_url) {
    updates.support_package_storage_url = opts.support_package_storage_url;
  }
  if (Object.keys(updates).length > 0) {
    updates.updated_at = new Date().toISOString();
    await db.update(problems).set(updates).where(eq(problems.id, created.id));
  }
  await publishBaselineVersionForTest(created.id);
  return { id: created.id, owner_id: created.owner_id };
}

Deno.test({
  name: "problems route: GET /api/v1/problems 返回分页列表",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const app = createApp();
    const res = await jsonRequest(app, "/api/v1/problems");
    assertEquals(res.status, 200);

    const body = await res.json();
    assertEquals(Array.isArray(body.data), true);
    assertEquals(typeof body.total, "number");
    assertEquals(typeof body.page, "number");
    assertEquals(typeof body.limit, "number");
  },
});

Deno.test({
  name: "problems route: GET /api/v1/problems 支持分页参数",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const app = createApp();
    const res = await jsonRequest(app, "/api/v1/problems?page=1&limit=5");
    assertEquals(res.status, 200);

    const body = await res.json();
    assertEquals(body.page, 1);
    assertEquals(body.limit, 5);
  },
});

Deno.test({
  name: "problems route: GET /api/v1/problems 按难度筛选",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const app = createApp();
    const res = await jsonRequest(app, "/api/v1/problems?difficulty=easy");
    assertEquals(res.status, 200);

    const body = await res.json();
    assertEquals(
      body.data.every((i: { difficulty: string }) => i.difficulty === "easy"),
      true,
    );
  },
});

Deno.test({
  name: "problems route: GET /api/v1/problems 按关键词搜索",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const app = createApp();
    const res = await jsonRequest(
      app,
      "/api/v1/problems?keyword=" + encodeURIComponent("测试"),
    );
    assertEquals(res.status, 200);
  },
});

Deno.test({
  name: "problems route: GET /api/v1/problems/:id 返回题目详情含分类",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const app = createApp();
    const catId = `route-test-tag-${Date.now()}`;
    const db = getDb();
    const { tags } = await import("../../../../shared/db/schema.ts");
    const now = new Date().toISOString();
    await db.insert(tags).values({
      id: catId,
      name: `路由测试标签-${Date.now()}`,
      kind: "problem",
      created_at: now,
      updated_at: now,
    });
    const problem = await createProblem({
      title: "路由测试题目",
      description: "测试描述",
      difficulty: "easy",
      runtime_config: {
        evaluator: {
          image: "noj-evaluator-python",
          command: "python3 /workspace/evaluate.py",
          time_limit_ms: 5000,
          memory_limit_mb: 512,
        },

        solution: {
          image: "noj-solution-python",
          call_timeout_ms: 2000,
          memory_limit_mb: 512,
        },
      },
      tag_ids: [catId],
    });
    // 新建 U 型默认 private；本用例验证公开详情/标签，需转 public
    await db.update(problems).set({
      visibility: "public",
      updated_at: new Date().toISOString(),
    }).where(eq(problems.id, problem.id));
    await publishBaselineVersionForTest(problem.id);
    const res = await jsonRequest(app, `/api/v1/problems/${problem.id}`);
    assertEquals(res.status, 200);

    const body = await res.json();
    assertEquals(body.data.id, problem.id);
    assertEquals(Array.isArray(body.data.tags), true);
    assertEquals(body.data.tags.length, 1);
  },
});

Deno.test({
  name: "problems route: GET /api/v1/problems/:id 不存在的题目返回 404",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const app = createApp();
    const res = await jsonRequest(app, "/api/v1/problems/nonexistent");
    assertEquals(res.status, 404);

    const body = await res.json();
    assertEquals(body.error, "题目不存在");
  },
});

Deno.test({
  name: "problems route: 无域写入口已删除（0.11 起只有域入口）",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const app = createApp();
    const admin = await createUserToken("admin");
    // 无域 POST/PUT/DELETE 已在 0.11 删除：不再区分 401/403/201，
    // 任何身份都落到 404。真正的出题契约由
    // `/api/v1/domains/:slug/problems/**` 覆盖（domain-problem-authoring / -versioning）。
    for (
      const [method, path, token] of [
        ["POST", "/api/v1/problems", undefined],
        ["POST", "/api/v1/problems", admin],
        ["PUT", `/api/v1/problems/${TEST_PROBLEM_ID}`, admin],
        ["DELETE", `/api/v1/problems/${TEST_PROBLEM_ID}`, admin],
      ] as const
    ) {
      const res = await jsonRequest(app, path, {
        method,
        body: method === "POST" ? { title: "新题" } : { title: "改" },
        ...(token ? { token } : {}),
      });
      assertEquals(res.status, 404, `${method} ${path} 应已删除`);
    }
  },
});

Deno.test({
  name: "problems route: XSS 防护 — 响应格式为 JSON",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const app = createApp();
    const res = await jsonRequest(app, "/api/v1/problems");
    assertEquals(
      res.headers.get("content-type")?.includes("application/json"),
      true,
    );
  },
});

Deno.test({
  name: "problems route: 匿名读取 已发布旧 private U 题返回 200",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const p = await createProblemForTest({ visibility: "private" });
    const app = createApp();
    const res = await jsonRequest(app, `/api/v1/problems/${p.id}`);
    assertEquals(res.status, 200);
  },
});

Deno.test({
  name: "problems route: 非 owner 读取 public 题不含 storage/runtime/llm 字段",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const p = await createProblemForTest({
      visibility: "public",
      support_package_storage_url: "noj-storage://local/secret",
    });
    const app = createApp();
    const token = await createUserToken();
    const res = await jsonRequest(app, `/api/v1/problems/${p.id}`, { token });
    assertEquals(res.status, 200);
    const data = (await res.json()).data;
    assertEquals(data.support_package_storage_url, undefined);
    assertEquals(data.runtime_config, undefined);
    assertEquals(data.llm_config, undefined);
    assertEquals(data.visibility, "public");
  },
});

Deno.test({
  name: "problems route: 非 owner 匿名读取 public 题同样不返回敏感字段",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const p = await createProblemForTest({ visibility: "public" });
    const app = createApp();
    const res = await jsonRequest(app, `/api/v1/problems/${p.id}`);
    assertEquals(res.status, 200);
    const data = (await res.json()).data;
    assertEquals(data.support_package_storage_url, undefined);
    assertEquals(data.runtime_config, undefined);
    assertEquals(data.llm_config, undefined);
  },
});

Deno.test("problems route: 匿名选手可读取 OI 语言白名单但看不到评测配置", async () => {
  const p = await createProblem({
    title: "OI 公开语言",
    description: "题面",
    runtime_config: {
      backend: "native",
      languages: ["c", "cc"],
      time_limit_ms: 1000,
      memory_limit_mb: 256,
      checker: { type: "default" },
      subtasks: [{
        id: "all",
        score: 100,
        cases: [{ input: "hidden/1.in", output: "hidden/1.out" }],
      }],
    },
  });
  await publishBaselineVersionForTest(p.id);
  const res = await jsonRequest(createApp(), `/api/v1/problems/${p.id}`);
  assertEquals(res.status, 200);
  const data = (await res.json()).data;
  assertEquals(data.judge_type, "oi");
  assertEquals(data.judge_backend, "oi-native");
  assertEquals(data.supported_languages, ["c", "cc"]);
  assertEquals(data.runtime_config, undefined);
  assertEquals(data.support_package_storage_url, undefined);
});

Deno.test({
  name: "problems route: 匿名读取 已发布旧 private 套卷 questions 返回 200",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const p = await createProblemForTest({
      visibility: "private",
      is_objective: true,
    });
    const app = createApp();
    const res = await jsonRequest(app, `/api/v1/problems/${p.id}/questions`);
    assertEquals(res.status, 200);
  },
});

Deno.test({
  name:
    "problems route: GET /api/v1/problems/:id/template?version_id= 禁止跨题或越权读取 UI 题保密模板",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const db = getDb();
    const baseRuntimeConfig = {
      evaluator: {
        image: "noj-evaluator-python",
        command: "python3 /workspace/evaluate.py",
        time_limit_ms: 5000,
        memory_limit_mb: 512,
      },
      solution: {
        image: "noj-solution-python",
        call_timeout_ms: 2000,
        memory_limit_mb: 512,
      },
    };
    const codeProblem = await createProblem({
      title: "公开代码题",
      description: "desc",
      visibility: "public",
      submission_mode: "code",
      runtime_config: baseRuntimeConfig,
    });
    await db
      .update(problems)
      .set({ template_content: "PUBLIC_CODE_TEMPLATE" })
      .where(eq(problems.id, codeProblem.id));
    await publishBaselineVersionForTest(codeProblem.id);
    const uiProblem = await createProblem({
      title: "公开 UI 题",
      description: "desc",
      visibility: "public",
      submission_mode: "ui",
      runtime_config: baseRuntimeConfig,
    });
    await db
      .update(problems)
      .set({ template_content: "SECRET_UI_EVALUATOR_SCRIPT" })
      .where(eq(problems.id, uiProblem.id));
    const uiVersionId = await publishBaselineVersionForTest(uiProblem.id);
    const app = createApp();
    const token = await createUserToken();

    // 正常读取 code 题自身模板返回 200
    const ownRes = await jsonRequest(
      app,
      `/api/v1/problems/${codeProblem.id}/template`,
      { token },
    );
    assertEquals(ownRes.status, 200);
    assertEquals((await ownRes.json()).data.content, "PUBLIC_CODE_TEMPLATE");

    // 传入另一道 UI 题的 version_id 必须返回 404，绝不可泄露其保密脚本
    const idorRes = await jsonRequest(
      app,
      `/api/v1/problems/${codeProblem.id}/template?version_id=${uiVersionId}`,
      { token },
    );
    assertEquals(idorRes.status, 404);
  },
});

import { resetDbForTest } from "../default-fixture.ts";

import { publishBaselineVersionForTest } from "../../../../../tests/helper.ts";
