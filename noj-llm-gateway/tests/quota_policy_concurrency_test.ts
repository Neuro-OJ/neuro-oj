/**
 * 政策与 Redis 预占并发边界（使用本 run 的真实 PostgreSQL 与 Redis）。
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import IORedis from "ioredis";
import { createDb } from "../src/db.ts";
import { runMigrations } from "../src/db/migrate.ts";
import type { EvalTokenPayload } from "../src/crypto.ts";
import type { RedisClient } from "../src/redis.ts";
import { enforceAndCount, settleUsage } from "../src/limits.ts";
import { TOKEN_REVOCATIONS_READY_KEY } from "../src/revocation.ts";
import { readCurrentPolicy, updatePolicy } from "../src/quota-policy.ts";
import {
  gatewayTestDatabaseUrl as databaseUrl,
  gatewayTestRedisUrl as redisUrl,
  runRedisPrefix,
} from "./integration-env.ts";

type RedisConnection = {
  info(section: string): Promise<string>;
  set(key: string, value: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  eval(
    script: string,
    keyCount: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
  quit(): Promise<unknown>;
};

interface Resources {
  admin: ReturnType<typeof createDb>;
  db: ReturnType<typeof createDb>;
  redis: RedisClient;
  connection: RedisConnection;
  schema: string;
  url: string;
  prefix: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createResources(): Promise<Resources> {
  const admin = createDb(databaseUrl);
  const schema = "gw_policy_concurrency_" +
    crypto.randomUUID().replaceAll("-", "");
  await admin.unsafe(`CREATE SCHEMA "${schema}"`);
  const url = new URL(databaseUrl);
  url.searchParams.set("options", "-csearch_path=" + schema);
  const db = createDb(url.toString());
  // @ts-ignore - Deno 对 ioredis 构造函数的类型解析限制
  const connection = new IORedis(redisUrl, {
    maxRetriesPerRequest: 1,
  }) as unknown as RedisConnection;
  const prefix = runRedisPrefix("policy-concurrency");
  const epoch = (await connection.info("server")).match(/^run_id:(.+)\r?$/m)![1]
    .trim();
  await connection.set(prefix + TOKEN_REVOCATIONS_READY_KEY, epoch);
  const redis = {
    serverId: () => Promise.resolve(epoch),
    get: (key: string) => connection.get(prefix + key),
    eval: (script: string, keys: string[], args: (string | number)[]) =>
      connection.eval(
        script,
        keys.length,
        ...keys.map((key: string) => prefix + key),
        ...args,
      ),
  } as unknown as RedisClient;
  try {
    await runMigrations(url.toString());
    return {
      admin,
      db,
      redis,
      connection,
      schema,
      url: url.toString(),
      prefix,
    };
  } catch (error) {
    await connection.quit().catch(() => undefined);
    await db.end({ timeout: 1 }).catch(() => undefined);
    await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`).catch(() =>
      undefined
    );
    await admin.end({ timeout: 1 }).catch(() => undefined);
    throw error;
  }
}

async function cleanup(resources: Resources): Promise<void> {
  await resources.connection.quit().catch(() => undefined);
  await resources.db.end({ timeout: 1 }).catch(() => undefined);
  await resources.admin.unsafe(`DROP SCHEMA "${resources.schema}" CASCADE`)
    .catch(() => undefined);
  await resources.admin.end({ timeout: 1 }).catch(() => undefined);
}

const payload: EvalTokenPayload = {
  domain_id: "policy-school",
  attempt_id: "policy-attempt",
  protocol_version: 3,
  jti: "policy-test",
  submission_id: "policy-submission",
  problem_id: "policy-problem",
  user_id: "policy-user",
  provider_id: "policy-provider",
  allowed_models: ["policy-model"],
  iat: 0,
  exp: Number.MAX_SAFE_INTEGER,
  max_calls: 10,
  max_tokens: 1000,
};

const reserveOptions = {
  model: "policy-model",
  promptTokens: 2,
  completionTokens: 8,
  estimatedCost: 5,
  ip: "unknown",
  ttlSeconds: 60,
  userRateLimitPerMinute: 100,
  ipRateLimitPerMinute: 100,
};

Deno.test({
  name:
    "Token PG/Redis：预占 Lua 在最终边界拒绝新吊销、过期和旧世代，不增加额度",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const r = await createResources();
    try {
      for (
        const mode of [
          "token_revoked",
          "invalid_token",
          "revocations_unavailable",
        ] as const
      ) {
        const attempt = {
          ...payload,
          attempt_id: mode,
          exp: mode === "invalid_token"
            ? Math.floor(Date.now() / 1000) + 2
            : payload.exp,
        };
        const redis: RedisClient = {
          ...r.redis,
          async eval(script, keys, args) {
            if (JSON.parse(String(args[3] ?? "{}")).auth) {
              if (mode === "token_revoked") {
                await r.connection.set(
                  r.prefix + "llm:attempt:revoked:" + attempt.attempt_id,
                  "1",
                );
              }
              if (mode === "invalid_token") {
                await sleep(Math.max(0, attempt.exp * 1000 - Date.now() + 20));
              }
              if (mode === "revocations_unavailable") {
                await r.connection.set(
                  r.prefix + TOKEN_REVOCATIONS_READY_KEY,
                  "old-server",
                );
              }
            }
            return await r.redis.eval(script, keys, args);
          },
        };
        await assertRejects(
          () =>
            enforceAndCount(r.db, redis, attempt, {
              ...reserveOptions,
              callId: mode,
            }),
          Error,
          mode,
        );
        const day = new Date().toISOString().slice(0, 10);
        assertEquals(
          await r.redis.get(
            "llm:domain:policy-school:domain::day:" + day + ":calls",
          ),
          null,
        );
      }
    } finally {
      await cleanup(r);
    }
  },
});

const strictCaps = {
  day: { max_calls: 1, max_tokens: null, max_cost: null },
  month: { max_calls: null, max_tokens: null, max_cost: null },
};

Deno.test({
  name: "PG/Redis：降额后新预占受限、已完成预占按实际用量结算",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const resources = await createResources();
    try {
      const initial = await updatePolicy(resources.db, 0, strictCaps);
      assertEquals(initial.ok, true);

      await enforceAndCount(resources.db, resources.redis, payload, {
        ...reserveOptions,
        callId: "policy-inflight",
      });

      const lowered = await updatePolicy(resources.db, 1, {
        ...strictCaps,
        day: { ...strictCaps.day, max_calls: 0 },
      });
      assertEquals(lowered.ok, true);

      await assertRejects(
        () =>
          enforceAndCount(resources.db, resources.redis, payload, {
            ...reserveOptions,
            callId: "policy-after-lower",
          }),
        Error,
        "limit_exceeded",
      );

      await settleUsage(resources.db, resources.redis, payload, {
        ...reserveOptions,
        actualPromptTokens: 2,
        actualCompletionTokens: 3,
        actualBilledTotalTokens: 5,
        actualCost: 2,
      });
      const day = new Date().toISOString().slice(0, 10);
      assertEquals(
        await resources.redis.get(
          "llm:domain:policy-school:domain::day:" + day + ":tokens",
        ),
        "5",
      );
    } finally {
      await cleanup(resources);
    }
  },
});

Deno.test({
  name: "PG 政策并发 CAS：同 revision 并发修改只有一个成功，其余冲突",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const resources = await createResources();
    try {
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          updatePolicy(resources.db, 0, {
            day: { max_calls: index + 1, max_tokens: null, max_cost: null },
            month: { max_calls: null, max_tokens: null, max_cost: null },
          })),
      );
      assertEquals(results.filter((r) => r.ok).length, 1);
      assertEquals(results.filter((r) => !r.ok).length, 4);
      const current = await readCurrentPolicy(resources.db);
      assertEquals(current.revision, 1);
    } finally {
      await cleanup(resources);
    }
  },
});
