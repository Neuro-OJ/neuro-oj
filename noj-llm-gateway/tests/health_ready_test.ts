// /health/ready 就绪探针测试：注入假 DB/Redis，不建立真实连接、不启动真实定时器。
import { assertEquals, assertFalse } from "jsr:@std/assert@^1";
import type { Hono } from "hono";
import { createApp, createReadyProbe } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import type { RedisClient } from "../src/redis.ts";
import { testConfig } from "./helpers.ts";

/** /health/ready 响应体（只声明断言需要的字段）。 */
interface ReadyBody {
  status?: string;
  service?: string;
  detail?: string[];
  checks?: Record<string, string>;
  contract_version?: number;
  time?: string;
}

/** 可计数的假数据库：默认返回一行 SELECT 1 结果。 */
interface FakeDbHandle {
  db: Db;
  queries: () => number;
}

/** 构造假数据库连接（只实现就绪探针用到的查询能力）。 */
function createFakeDb(
  query: (sql?: string) => Promise<unknown> = (sql) =>
    Promise.resolve(sql?.includes("FROM llm_policy") ? [] : [{ ok: 1 }]),
): FakeDbHandle {
  let queries = 0;
  const db = ((strings: TemplateStringsArray) => {
    queries += 1;
    return query(strings.join("?"));
  }) as unknown as Db;
  return { db, queries: () => queries };
}

/** 可计数的假 Redis：默认 ping 返回 PONG。 */
interface FakeRedisHandle {
  redis: RedisClient;
  pings: () => number;
}

/** 构造假 Redis 连接（只实现就绪探针用到的 ping）。 */
function createFakeRedis(
  ping: () => Promise<string> = () => Promise.resolve("PONG"),
): FakeRedisHandle {
  let pings = 0;
  const redis = {
    ping: () => {
      pings += 1;
      return ping();
    },
  } as unknown as RedisClient;
  return { redis, pings: () => pings };
}

/** 用假依赖创建 app；必须关闭后台任务，避免真实定时器/连接。 */
function buildApp(
  deps: {
    db?: Db;
    redis?: RedisClient;
  } = {},
): Hono {
  return createApp(testConfig, {
    db: deps.db === undefined ? createFakeDb().db : deps.db,
    redis: deps.redis === undefined ? createFakeRedis().redis : deps.redis,
  });
}

/** 请求 /health/ready 并解析响应体。 */
async function requestReady(
  app: Hono,
): Promise<{ status: number; body: ReadyBody; raw: string }> {
  const res = await app.request("/health/ready");
  const raw = await res.text();
  return { status: res.status, body: JSON.parse(raw) as ReadyBody, raw };
}

Deno.test("health/ready: DB 查询、政策表与 Redis ping 全正常返回 200", async () => {
  const db = createFakeDb();
  const redis = createFakeRedis();
  const app = buildApp({
    db: db.db,
    redis: redis.redis,
  });

  const { status, body } = await requestReady(app);

  assertEquals(status, 200);
  assertEquals(body.status, "ready");
  assertEquals(body.service, "noj-llm-gateway");
  assertEquals(body.checks, {
    database: "ok",
    policy: "ok",
    redis: "ok",
  });
  assertEquals(body.detail, undefined);
  // 探针必须真实访问 DB、政策表与 Redis，而不是只读常量。
  assertEquals(db.queries(), 2);
  assertEquals(redis.pings(), 1);
});

Deno.test("health/ready: 数据库查询失败返回 503(db) 且不回显敏感错误", async () => {
  const db = createFakeDb(() =>
    Promise.reject(
      new Error("connect ECONNREFUSED db.internal:5432 password=secret"),
    )
  );
  const app = buildApp({ db: db.db });

  const { status, body, raw } = await requestReady(app);

  assertEquals(status, 503);
  assertEquals(body.status, "not_ready");
  assertEquals(body.checks, {
    database: "error",
    policy: "error",
    redis: "ok",
  });
  assertEquals(body.detail, ["database_unavailable", "policy_unavailable"]);
  assertFalse(raw.includes("ECONNREFUSED"));
  assertFalse(raw.includes("password=secret"));
});

Deno.test("health/ready: Redis ping 失败返回 503(redis)", async () => {
  const redis = createFakeRedis(() =>
    Promise.reject(new Error("redis connection refused"))
  );
  const app = buildApp({ redis: redis.redis });

  const { status, body, raw } = await requestReady(app);

  assertEquals(status, 503);
  assertEquals(body.checks, {
    database: "ok",
    policy: "ok",
    redis: "error",
  });
  assertEquals(body.detail, ["redis_unavailable"]);
  assertFalse(raw.includes("connection refused"));
});

Deno.test("health/ready: 多类依赖同时失败时 detail 区分 db/policy/redis", async () => {
  const app = buildApp({
    db: createFakeDb(() => Promise.reject(new Error("db down"))).db,
    redis: createFakeRedis(() => Promise.reject(new Error("redis down"))).redis,
  });

  const { status, body } = await requestReady(app);

  assertEquals(status, 503);
  assertEquals(body.checks, {
    database: "error",
    policy: "error",
    redis: "error",
  });
  assertEquals(body.detail, [
    "database_unavailable",
    "policy_unavailable",
    "redis_unavailable",
  ]);
});

Deno.test("health/ready: 本地持久政策不可读时返回 503(policy)", async () => {
  const app = buildApp({
    db: createFakeDb((sql) =>
      sql?.includes("FROM llm_policy")
        ? Promise.reject(new Error("policy table unavailable"))
        : Promise.resolve([{ ok: 1 }])
    ).db,
  });

  const { status, body } = await requestReady(app);

  assertEquals(status, 503);
  assertEquals(body.checks, {
    database: "ok",
    policy: "error",
    redis: "ok",
  });
  assertEquals(body.detail, ["policy_unavailable"]);
});

Deno.test("health/ready: 探针收到未配置 DB/Redis 时标明未配置", async () => {
  const report = await createReadyProbe({
    db: null,
    redis: null,
  })();

  assertEquals(report.ready, false);
  assertEquals(report.checks, {
    database: "error",
    policy: "error",
    redis: "error",
  });
  assertEquals(report.failures, [
    "database_not_configured",
    "policy_not_configured",
    "redis_not_configured",
  ]);
});

Deno.test("health/ready: /health 与 /health/live 语义不受就绪检查影响", async () => {
  const healthy = buildApp();
  const failing = buildApp({
    db: createFakeDb(() => Promise.reject(new Error("db down"))).db,
    redis: createFakeRedis(() => Promise.reject(new Error("redis down"))).redis,
  });

  for (const app of [healthy, failing]) {
    const healthRes = await app.request("/health");
    assertEquals(healthRes.status, 200);
    const health = await healthRes.json() as ReadyBody;
    assertEquals(health.status, "ok");
    assertEquals(health.service, "noj-llm-gateway");
    assertEquals(typeof health.time, "string");

    const liveRes = await app.request("/health/live");
    assertEquals(liveRes.status, 200);
    const live = await liveRes.json() as ReadyBody;
    assertEquals(live.status, "alive");
    assertEquals(live.contract_version, 1);
  }
});
