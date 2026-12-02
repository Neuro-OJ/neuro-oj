import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import type { Db } from "../src/db.ts";
import type { EvalTokenPayload } from "../src/crypto.ts";
import {
  enforceAndCount,
  ipRatePrefix,
  prepareSettlementCounters,
  settleUsage,
} from "../src/limits.ts";
import type { RedisClient } from "../src/redis.ts";
import { incrByWithTtl, incrWithTtl } from "../src/redis.ts";

class FakeRedis implements RedisClient {
  data = new Map<string, number>();
  expires = new Map<string, number>();
  lastEvalArgs: (string | number)[] = [];
  lastEvalKeys: string[] = [];

  async incr(key: string): Promise<number> {
    const next = (this.data.get(key) ?? 0) + 1;
    this.data.set(key, next);
    return await Promise.resolve(next);
  }

  async incrby(key: string, amount: number): Promise<number> {
    const next = (this.data.get(key) ?? 0) + amount;
    this.data.set(key, next);
    return await Promise.resolve(next);
  }

  async expire(key: string, seconds: number): Promise<number> {
    this.expires.set(key, seconds);
    return await Promise.resolve(1);
  }

  async get(key: string): Promise<string | null> {
    const value = this.data.get(key);
    return await Promise.resolve(
      value === undefined ? null : String(value),
    );
  }

  async ping(): Promise<string> {
    return await Promise.resolve("PONG");
  }

  async set(key: string, value: string): Promise<unknown> {
    this.data.set(key, Number(value));
    return await Promise.resolve("OK");
  }

  async setNx(key: string, value: string): Promise<boolean> {
    if (this.data.has(key)) return await Promise.resolve(false);
    this.data.set(key, Number(value));
    return await Promise.resolve(true);
  }

  async sadd(_key: string, _member: string): Promise<number> {
    return await Promise.resolve(0);
  }

  async scard(_key: string): Promise<number> {
    return await Promise.resolve(0);
  }

  async eval(
    _script: string,
    keys: string[],
    args: (string | number)[],
  ): Promise<unknown> {
    await Promise.resolve();
    this.lastEvalArgs = args;
    this.lastEvalKeys = keys;
    // 按 Lua 的预扣/结算语义更新状态，确保测试能发现重复计数与错误额度。
    const reserving = args.length === 4;
    const meta = JSON.parse(String(args[reserving ? 3 : 0])) as {
      limits: number[];
      incs: number[];
      ttls: number[];
    };
    const counters = reserving ? keys.slice(2) : keys;
    // 与 Lua 一致：0 = 禁止调用，负数 = 不设限，正数才比较当前值。
    const exceedsLimit = () =>
      counters.some((key, i) => {
        const limit = meta.limits[i];
        if (limit === 0) return true;
        if (limit < 0) return false;
        return (this.data.get(key) ?? 0) + (reserving ? meta.incs[i] : 0) >
          limit;
      });
    if (reserving && exceedsLimit()) return "limit_exceeded";
    for (const [i, key] of counters.entries()) {
      const next = (this.data.get(key) ?? 0) + meta.incs[i];
      this.data.set(key, next);
      // SETTLE_SCRIPT 会把被负 delta 扣成负数的计数器归零。
      if (!reserving && next < 0) this.data.set(key, 0);
    }
    return !reserving && exceedsLimit() ? "limit_exceeded" : "ok";
  }
}

const emptyDb = ((
  _strings: TemplateStringsArray,
  ..._values: unknown[]
) => Promise.resolve([])) as unknown as Db;

const payload: EvalTokenPayload = {
  jti: "jti-1",
  domain_id: "00000000-0000-4000-8000-000000000001",
  protocol_version: 3,
  attempt_id: "att-1",
  submission_id: "submission-1",
  problem_id: "problem-1",
  user_id: "user-1",
  provider_id: "provider-1",
  allowed_models: ["model-1"],
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 60,
  max_calls: 10,
  max_tokens: 1000,
};

Deno.test("limits: incrWithTtl sets TTL on first increment", async () => {
  const redis = new FakeRedis();
  const first = await incrWithTtl(redis, "llm:test:count", 60);
  const second = await incrWithTtl(redis, "llm:test:count", 60);
  assertEquals(first, 1);
  assertEquals(second, 2);
  assertEquals(redis.expires.get("llm:test:count"), 60);
});

Deno.test("limits: incrByWithTtl increments and sets TTL", async () => {
  const redis = new FakeRedis();
  const value = await incrByWithTtl(redis, "llm:test:tokens", 25, 120);
  assertEquals(value, 25);
  assertEquals(redis.expires.get("llm:test:tokens"), 120);
});

Deno.test("limits: enforceAndCount passes independent minute limits", async () => {
  const redis = new FakeRedis();
  await enforceAndCount(emptyDb, redis, payload, {
    model: "model-1",
    promptTokens: 10,
    completionTokens: 5,
    estimatedCost: 1,
    ip: "127.0.0.1",
    ttlSeconds: 60,
    userRateLimitPerMinute: 120,
    ipRateLimitPerMinute: 30,
  });

  assertEquals(redis.lastEvalArgs[0], 120);
  assertEquals(redis.lastEvalArgs[1], 30);
  assertEquals(redis.lastEvalArgs[2], 60);
  const meta = JSON.parse(String(redis.lastEvalArgs[3])) as {
    limits: number[];
    incs: number[];
    ttls: number[];
  };
  assertEquals(meta.limits[0], payload.max_calls);
  assertEquals(meta.incs[0], 1);
});

Deno.test("limits: settleUsage 按 billedTotal 计算 delta", async () => {
  const redis = new FakeRedis();
  // 先 enforce 预占：估算 prompt=100, completion=50 => 预占 150
  await enforceAndCount(emptyDb, redis, { ...payload, max_tokens: 1000 }, {
    model: "model-1",
    promptTokens: 100,
    completionTokens: 50,
    estimatedCost: 1,
    ip: "127.0.0.1",
    ttlSeconds: 60,
    userRateLimitPerMinute: 120,
    ipRateLimitPerMinute: 30,
  });

  // 实际上游 billed total=30（prompt 20 未命中 + completion 10），应把 token 计数调低
  await settleUsage(emptyDb, redis, { ...payload, max_tokens: 1000 }, {
    promptTokens: 100,
    completionTokens: 50,
    estimatedCost: 1,
    actualPromptTokens: 200,
    actualCompletionTokens: 10,
    actualBilledTotalTokens: 30,
    actualCost: 0,
    ip: "127.0.0.1",
    ttlSeconds: 60,
  });

  const meta = JSON.parse(String(redis.lastEvalArgs[0])) as {
    incs: number[];
  };
  // SETTLE_SCRIPT 的 ARGV[0] 是 meta；第一个 token counter inc = -120
  assertEquals(meta.incs[0], -120);
});

const reserveOptions = {
  model: "model-1",
  promptTokens: 10,
  completionTokens: 5,
  estimatedCost: 1,
  ip: "127.0.0.1",
  ttlSeconds: 60,
  userRateLimitPerMinute: 120,
  ipRateLimitPerMinute: 30,
};

Deno.test("limits: 各作用域只预扣一次，结算后保留实际用量", async () => {
  const redis = new FakeRedis();
  await enforceAndCount(emptyDb, redis, payload, reserveOptions);
  assertEquals(new Set(redis.lastEvalKeys).size, redis.lastEvalKeys.length);
  const scopeKeys = [...redis.data.keys()].filter((key) =>
    !key.startsWith("llm:domain:00000000-0000-4000-8000-000000000001:attempt:")
  );
  assertEquals(scopeKeys.length, 30);
  for (const key of scopeKeys) {
    assertEquals(redis.data.get(key), key.endsWith(":tokens") ? 15 : 1, key);
  }
  await settleUsage(emptyDb, redis, payload, {
    ...reserveOptions,
    actualPromptTokens: 5,
    actualCompletionTokens: 2,
    actualBilledTotalTokens: 7,
    actualCost: 2,
  });
  assertEquals(new Set(redis.lastEvalKeys).size, redis.lastEvalKeys.length);
  for (const key of scopeKeys) {
    const expected = key.endsWith(":tokens")
      ? 7
      : key.endsWith(":cost")
      ? 2
      : 1;
    assertEquals(redis.data.get(key), expected, key);
  }
});

Deno.test("limits: 跨日后可继续使用月额度且不能超过月上限", async () => {
  // 固定 UTC 日期，避免月末或测试执行时间影响窗口边界。
  const originalNow = Date.now;
  let now = Date.UTC(2026, 8, 10, 12);
  Date.now = () => now;
  const db = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    // P5：预占边界内读取实例政策（无额外上限），其余查询返回批量域配额行。
    if (sql.includes("llm_policy")) {
      return Promise.resolve(
        sql.includes("INSERT") ? [] : [{
          revision: 0,
          day_max_calls: null,
          day_max_tokens: null,
          day_max_cost: null,
          month_max_calls: null,
          month_max_tokens: null,
          month_max_cost: null,
          updated_at: new Date(0).toISOString(),
        }],
      );
    }
    const [domainId, userId, problemId, userProblemScopeId] = values.map(
      String,
    );
    const scopes: Array<[string, string, string]> = [
      ["", "global", ""],
      [domainId, "domain", ""],
      [domainId, "user", userId],
      [domainId, "problem", problemId],
      [domainId, "user_problem", userProblemScopeId],
    ];
    return Promise.resolve(
      scopes.flatMap(([d, scope_type, scope_id]) => [
        {
          domain_id: d,
          scope_type,
          scope_id,
          window_type: "day",
          max_calls: 2,
          max_tokens: 10000,
          max_cost: 100,
        },
        {
          domain_id: d,
          scope_type,
          scope_id,
          window_type: "month",
          max_calls: 3,
          max_tokens: 10000,
          max_cost: 100,
        },
      ]),
    );
  }) as unknown as Db;
  const redis = new FakeRedis();
  try {
    await enforceAndCount(db, redis, payload, reserveOptions);
    await enforceAndCount(db, redis, payload, reserveOptions);
    await assertRejects(
      () => enforceAndCount(db, redis, payload, reserveOptions),
      Error,
      "limit_exceeded",
    );
    now += 24 * 60 * 60 * 1000;
    await enforceAndCount(db, redis, payload, reserveOptions);
    await assertRejects(
      () => enforceAndCount(db, redis, payload, reserveOptions),
      Error,
      "limit_exceeded",
    );
    for (
      const prefix of [
        "llm:domain:00000000-0000-4000-8000-000000000001:user:user-1",
        "llm:global",
        "llm:domain:00000000-0000-4000-8000-000000000001:problem:problem-1",
        "llm:domain:00000000-0000-4000-8000-000000000001:user_problem:user-1:problem-1",
      ]
    ) {
      assertEquals(redis.data.get(`${prefix}:day:2026-09-10:calls`), 2);
      assertEquals(redis.data.get(`${prefix}:day:2026-09-11:calls`), 1);
      assertEquals(redis.data.get(`${prefix}:month:2026-09:calls`), 3);
    }
  } finally {
    Date.now = originalNow;
  }
});

Deno.test("limits: ipRatePrefix 无真实 IP 时按 submission 隔离（F-10）", () => {
  // 有真实 IP：按 IP 分桶
  assertEquals(ipRatePrefix("203.0.113.7", "sub-1"), "llm:rate:ip:203.0.113.7");
  // 缺失/占位：不再共用 unknown 桶，而是按 submission 隔离
  assertEquals(ipRatePrefix("", "sub-1"), "llm:rate:sub:sub-1");
  assertEquals(ipRatePrefix("unknown", "sub-2"), "llm:rate:sub:sub-2");
  // 不同 submission 得到不同桶，互不挤兑
  assertEquals(
    ipRatePrefix("", "sub-1") !== ipRatePrefix("", "sub-2"),
    true,
  );
});

/**
 * 构造只对满足 `match(scope_type, scope_id)` 的配额查询返回该行的假 Db。
 *
 * `loadQuotaBundle` 的模板参数顺序为 `(domainId, userId, problemId, userProblemScopeId)`，
 * 返回满足精确匹配条件的 `(domain_id, scope_type, scope_id, window_type)` 行集合。
 */
function dbWithQuota(
  match: (scopeType: string, scopeId: string) => boolean,
  row: { max_calls: number; max_tokens: number; max_cost: number },
): Db {
  return ((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join("?").includes("FROM llm_quotas")) {
      return Promise.resolve([]);
    }
    const [domainId, userId, problemId, userProblemScopeId] = values.map(
      String,
    );
    const candidates: Array<[string, string, string]> = [
      ["", "global", ""],
      [domainId, "domain", ""],
      [domainId, "user", userId],
      [domainId, "problem", problemId],
      [domainId, "user_problem", userProblemScopeId],
    ];
    return Promise.resolve(
      candidates
        .filter(([, scopeType, scopeId]) => match(scopeType, scopeId))
        .flatMap(([d, scope_type, scope_id]) => [
          {
            domain_id: d,
            scope_type,
            scope_id,
            window_type: "day",
            ...row,
          },
          {
            domain_id: d,
            scope_type,
            scope_id,
            window_type: "month",
            ...row,
          },
        ]),
    );
  }) as unknown as Db;
}

/** 取 PROM 计量表里 user_problem（day+month）6 个计数器的上限。 */
function userProblemLimits(redis: FakeRedis): number[] {
  const meta = JSON.parse(String(redis.lastEvalArgs[3])) as {
    limits: number[];
  };
  // 计数器顺序：sub(3) → user day/month → global day/month → problem day/month
  // → user_problem day/month（各 3 个字段），故 user_problem 位于 21..26。
  return meta.limits.slice(27, 33);
}

Deno.test("limits: user_problem 精确 scope_id 行优先于内置默认（F-06 解析顺序）", async () => {
  const redis = new FakeRedis();
  const db = dbWithQuota(
    (_scope, scopeId) => scopeId === "user-1:problem-1",
    { max_calls: 999, max_tokens: 12345, max_cost: 7 },
  );
  await enforceAndCount(db, redis, payload, reserveOptions);
  // 精确行命中：day/month 两个窗口的 3 个字段都取该行
  assertEquals(userProblemLimits(redis), [999, 12345, 7, 999, 12345, 7]);
});

Deno.test("limits: user_problem 占位行（scope_id=''）不参与限额计算（评审 2026-09-25）", async () => {
  const redis = new FakeRedis();
  // 模拟 seed.ts 曾写入的 scope_id="" 占位行：既然传入的是具体
  // `<userId>:<problemId>`，精确匹配下它永远不会命中，限额只能用内置默认值。
  const db = dbWithQuota(
    (scope, scopeId) => scope === "user_problem" && scopeId === "",
    { max_calls: 999, max_tokens: 12345, max_cost: 7 },
  );
  await enforceAndCount(db, redis, payload, reserveOptions);
  assertEquals(userProblemLimits(redis), [
    500,
    50_000,
    50,
    5_000,
    500_000,
    500,
  ]);
});

Deno.test("limits: 仅 8 个 GLOBAL/USER CALLS/TOKENS 环境变量生效，已移除项不生效", async () => {
  const keys = [
    "NOJ_LLM_DEFAULT_USER_PROBLEM_DAY_CALLS",
    "NOJ_LLM_DEFAULT_GLOBAL_DAY_COST",
    "NOJ_LLM_DEFAULT_USER_DAY_CALLS",
    "NOJ_LLM_DEFAULT_GLOBAL_MONTH_TOKENS",
  ] as const;
  const originals = Object.fromEntries(keys.map((k) => [k, Deno.env.get(k)]));
  Deno.env.set("NOJ_LLM_DEFAULT_USER_PROBLEM_DAY_CALLS", "321");
  Deno.env.set("NOJ_LLM_DEFAULT_GLOBAL_DAY_COST", "9999");
  Deno.env.set("NOJ_LLM_DEFAULT_USER_DAY_CALLS", "456");
  Deno.env.set("NOJ_LLM_DEFAULT_GLOBAL_MONTH_TOKENS", "7654321");
  try {
    const redis = new FakeRedis();
    await enforceAndCount(emptyDb, redis, payload, reserveOptions);
    const meta = JSON.parse(String(redis.lastEvalArgs[3])) as {
      limits: number[];
    };
    // 已移除的 USER_PROBLEM / *_COST env 不再生效，维持内置默认
    assertEquals(userProblemLimits(redis), [
      500,
      50_000,
      50,
      5_000,
      500_000,
      500,
    ]);
    assertEquals(meta.limits[17], 1000);
    // 保留的 8 项中 GLOBAL/USER CALLS/TOKENS 正常生效
    assertEquals(meta.limits[9], 456);
    assertEquals(meta.limits[19], 7_654_321);
  } finally {
    for (const k of keys) {
      if (originals[k] === undefined) Deno.env.delete(k);
      else Deno.env.set(k, originals[k]!);
    }
  }
});

Deno.test("limits: 跨 UTC 零点/跨月结算必须落回原始预占窗口", async () => {
  const redis = new FakeRedis();
  const reservedBeforeMidnight = Date.UTC(2026, 10, 30, 23, 59, 59);
  const { reservedAt } = await enforceAndCount(emptyDb, redis, payload, {
    ...reserveOptions,
    now: reservedBeforeMidnight,
  });
  assertEquals(reservedAt, reservedBeforeMidnight);
  const counters = await prepareSettlementCounters(emptyDb, payload, {
    promptTokens: 500,
    completionTokens: 500,
    estimatedCost: 0.1,
    actualBilledTotalTokens: 100,
    actualCost: 0.01,
    ttlSeconds: 300,
    sharedQuotas: true,
    reservedAt,
  });
  const dayTokenCounter = counters.find((c) =>
    c.key.includes(":user:user-1:day:") && c.key.endsWith(":tokens")
  );
  const monthTokenCounter = counters.find((c) =>
    c.key.includes(":user:user-1:month:") && c.key.endsWith(":tokens")
  );
  assertEquals(dayTokenCounter?.key.includes(":2026-11-30:"), true);
  assertEquals(monthTokenCounter?.key.includes(":2026-11:"), true);
  assertEquals(dayTokenCounter?.inc, -900);
});

Deno.test("limits: 配额 max_calls=0 禁止调用、-1 不设限（产品决策 2026-09-29）", async () => {
  const userRow = (maxCalls: number) =>
    dbWithQuota(
      (scope, scopeId) => scope === "user" && scopeId === "user-1",
      { max_calls: maxCalls, max_tokens: 100_000, max_cost: 100 },
    );

  // 0 = 禁止调用：首次调用即拒绝，且不预扣任何计数器
  const blocked = new FakeRedis();
  await assertRejects(
    () => enforceAndCount(userRow(0), blocked, payload, reserveOptions),
    Error,
    "limit_exceeded",
  );
  assertEquals(
    [...blocked.data.keys()].filter((key) => !key.startsWith("llm:rate:")),
    [],
  );

  // -1 = 不设限：即使当前计数已很大也放行（固定时间避免跨日改变窗口 key）
  const originalNow = Date.now;
  Date.now = () => Date.UTC(2026, 8, 10, 12);
  try {
    const unlimited = new FakeRedis();
    const dayCallsKey =
      "llm:domain:00000000-0000-4000-8000-000000000001:user:user-1:day:2026-09-10:calls";
    unlimited.data.set(dayCallsKey, 1_000_000);
    await enforceAndCount(userRow(-1), unlimited, payload, reserveOptions);
    assertEquals(unlimited.data.get(dayCallsKey), 1_000_001);
  } finally {
    Date.now = originalNow;
  }
});

Deno.test("域配额：最后一个名额并发只受理一次，另一学校同源题不共用域预算", async () => {
  const redis = new FakeRedis();
  const db = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join("?").includes("FROM llm_quotas")) {
      return Promise.resolve([]);
    }
    if (values[0] !== "school-a") return Promise.resolve([]);
    return Promise.resolve([
      {
        domain_id: "school-a",
        scope_type: "domain",
        scope_id: "",
        window_type: "day",
        max_calls: 1,
        max_tokens: null,
        max_cost: null,
      },
      {
        domain_id: "school-a",
        scope_type: "domain",
        scope_id: "",
        window_type: "month",
        max_calls: 1,
        max_tokens: null,
        max_cost: null,
      },
    ]);
  }) as unknown as Db;
  const schoolA = { ...payload, domain_id: "school-a", max_calls: 100 };
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      enforceAndCount(
        db,
        redis,
        { ...schoolA, attempt_id: "a-" + i },
        reserveOptions,
      )),
  );
  assertEquals(results.filter((item) => item.status === "fulfilled").length, 1);
  await enforceAndCount(db, redis, {
    ...schoolA,
    domain_id: "school-b",
    attempt_id: "b",
  }, reserveOptions);
  const day = new Date().toISOString().slice(0, 10);
  assertEquals(
    redis.data.get("llm:domain:school-a:domain::day:" + day + ":calls"),
    1,
  );
  assertEquals(
    redis.data.get("llm:domain:school-b:domain::day:" + day + ":calls"),
    1,
  );
});

Deno.test("域配额：实例总量同时约束两个学校，null与零额度含义不同", async () => {
  const redis = new FakeRedis();
  const db = ((strings: TemplateStringsArray) => {
    if (!strings.join("?").includes("FROM llm_quotas")) {
      return Promise.resolve([]);
    }
    return Promise.resolve([
      {
        domain_id: "",
        scope_type: "global",
        scope_id: "",
        window_type: "day",
        max_calls: 1,
        max_tokens: null,
        max_cost: null,
      },
      {
        domain_id: "",
        scope_type: "global",
        scope_id: "",
        window_type: "month",
        max_calls: 1,
        max_tokens: null,
        max_cost: null,
      },
    ]);
  }) as unknown as Db;
  await enforceAndCount(
    db,
    redis,
    { ...payload, domain_id: "school-a" },
    reserveOptions,
  );
  await assertRejects(
    () =>
      enforceAndCount(
        db,
        redis,
        { ...payload, domain_id: "school-b" },
        reserveOptions,
      ),
    Error,
    "limit_exceeded",
  );
  const zeroDb = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join("?").includes("FROM llm_quotas")) {
      return Promise.resolve([]);
    }
    if (values[0] !== "school-b") return Promise.resolve([]);
    return Promise.resolve([
      {
        domain_id: "school-b",
        scope_type: "domain",
        scope_id: "",
        window_type: "day",
        max_calls: 0,
        max_tokens: null,
        max_cost: null,
      },
      {
        domain_id: "school-b",
        scope_type: "domain",
        scope_id: "",
        window_type: "month",
        max_calls: 0,
        max_tokens: null,
        max_cost: null,
      },
    ]);
  }) as unknown as Db;
  await assertRejects(
    () =>
      enforceAndCount(zeroDb, new FakeRedis(), {
        ...payload,
        domain_id: "school-b",
      }, reserveOptions),
    Error,
    "limit_exceeded",
  );
});

Deno.test("limits: 共享配额合并为单次 SQL 查询，BYOK 跳过共享配额查询", async () => {
  let quotaQueries = 0;
  let policyQueries = 0;
  const countingDb = ((strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    if (sql.includes("FROM llm_quotas")) quotaQueries++;
    if (sql.includes("llm_policy")) policyQueries++;
    return Promise.resolve([]);
  }) as unknown as Db;
  await enforceAndCount(countingDb, new FakeRedis(), payload, reserveOptions);
  assertEquals(quotaQueries, 1);
  assertEquals(policyQueries, 1);
  await enforceAndCount(countingDb, new FakeRedis(), payload, {
    ...reserveOptions,
    sharedQuotas: false,
  });
  assertEquals(quotaQueries, 1);
  assertEquals(policyQueries, 1);
});
