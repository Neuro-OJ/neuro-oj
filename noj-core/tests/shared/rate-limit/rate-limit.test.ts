import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { Hono } from "hono";
import {
  _resetRateLimitFallbackForTest,
  _resetRateLimitForTest,
  checkRateLimitWith,
  rateLimit,
  rateLimitHeaders,
} from "../../../src/shared/rate-limit/rate-limit.ts";
import {
  AppError,
  ServiceUnavailableError,
} from "../../../src/shared/base/errors.ts";
import type { RedisClient } from "../../../src/shared/mq/connection.ts";

function createFailingRedis(): RedisClient {
  return {
    pipeline() {
      return {
        incr() {
          return this;
        },
        pttl() {
          return this;
        },
        exec() {
          return Promise.reject(new Error("ECONNREFUSED redis"));
        },
      };
    },
  } as unknown as RedisClient;
}

function createWorkingRedis(): RedisClient {
  const counts = new Map<string, number>();
  return {
    pipeline() {
      const ops: Array<() => [null, number]> = [];
      const pipe = {
        incr(key: string) {
          ops.push(() => {
            const next = (counts.get(key) ?? 0) + 1;
            counts.set(key, next);
            return [null, next];
          });
          return pipe;
        },
        pttl(key: string) {
          ops.push(() => [null, counts.has(key) ? 60_000 : -1]);
          return pipe;
        },
        exec() {
          return Promise.resolve(ops.map((fn) => fn()));
        },
      };
      return pipe;
    },
    pexpire() {
      return Promise.resolve(1);
    },
  } as unknown as RedisClient;
}

Deno.test("rate-limit: Redis 正常时按固定窗口计数与限流", async () => {
  _resetRateLimitForTest();
  const redis = createWorkingRedis();
  const cfg = { windowSec: 60, max: 2 };

  const r1 = await checkRateLimitWith("ok:k1", cfg, {
    getRedisClient: () => redis,
  });
  const r2 = await checkRateLimitWith("ok:k1", cfg, {
    getRedisClient: () => redis,
  });
  const r3 = await checkRateLimitWith("ok:k1", cfg, {
    getRedisClient: () => redis,
  });

  assertEquals(r1.allowed, true);
  assertEquals(r1.remaining, 1);
  assertEquals(r2.allowed, true);
  assertEquals(r2.remaining, 0);
  assertEquals(r3.allowed, false);
  assertEquals(r3.remaining, 0);
  assertEquals(r3.retryAfter > 0, true);
});

Deno.test("rate-limit: 默认 fallback 在 Redis 异常时降级到内存固定窗口且不抛 503", async () => {
  _resetRateLimitFallbackForTest();
  const brokenRedis = createFailingRedis();
  let now = 1_000_000;
  const cfg = { windowSec: 30, max: 2 };

  const r1 = await checkRateLimitWith("fb:k1", cfg, {
    getRedisClient: () => brokenRedis,
    now: () => now,
  });
  const r2 = await checkRateLimitWith("fb:k1", cfg, {
    getRedisClient: () => brokenRedis,
    now: () => now,
  });
  const r3 = await checkRateLimitWith("fb:k1", cfg, {
    getRedisClient: () => brokenRedis,
    now: () => now,
  });

  assertEquals(r1.allowed, true);
  assertEquals(r1.remaining, 1);
  assertEquals(r2.allowed, true);
  assertEquals(r2.remaining, 0);
  assertEquals(r3.allowed, false);
  assertEquals(r3.retryAfter, 30);

  // 窗口过期后重新计数
  now += 30_000;
  const r4 = await checkRateLimitWith("fb:k1", cfg, {
    getRedisClient: () => brokenRedis,
    now: () => now,
  });
  assertEquals(r4.allowed, true);
  assertEquals(r4.remaining, 1);
});

Deno.test("rate-limit: 显式 fail-closed 在 Redis 异常时仍抛 503", async () => {
  _resetRateLimitFallbackForTest();
  const brokenRedis = createFailingRedis();

  await assertRejects(
    () =>
      checkRateLimitWith("fc:k1", {
        windowSec: 30,
        max: 2,
        onRedisError: "fail-closed",
      }, {
        getRedisClient: () => brokenRedis,
      }),
    ServiceUnavailableError,
  );
});

Deno.test("rate-limit: 统一合并的 interval rateLimit 中间件可限流与重置", async () => {
  _resetRateLimitForTest();
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json(
        { error: err.message, code: err.code },
        err.statusCode as 429,
      );
    }
    return c.json({ error: "unexpected" }, 500);
  });
  app.get(
    "/ping",
    rateLimit({
      loggedInIntervalMs: 1000,
      loggedOutIntervalMs: 5000,
      isEnabled: () => true,
      getClientIp: () => "203.0.113.10",
    }),
    (c) => c.json({ ok: true }),
  );

  const r1 = await app.request("/ping");
  const r2 = await app.request("/ping");
  assertEquals(r1.status, 200);
  assertEquals(r2.status, 429);

  _resetRateLimitForTest();
  const r3 = await app.request("/ping");
  assertEquals(r3.status, 200);

  const headers = rateLimitHeaders(
    { windowSec: 60, max: 10 },
    { allowed: true, remaining: 9, resetAt: 100, retryAfter: 0 },
  );
  assertEquals(headers["X-RateLimit-Limit"], "10");
  assertEquals(headers["X-RateLimit-Remaining"], "9");
});
