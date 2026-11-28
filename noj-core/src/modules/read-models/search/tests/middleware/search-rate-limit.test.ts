import { assertEquals } from "jsr:@std/assert@^1";
import { Hono } from "hono";
import { searchRateLimit } from "../../middleware/search-rate-limit.ts";
import {
  _resetRateLimitFallbackForTest,
  checkRateLimitWith,
} from "../../../../../shared/rate-limit/rate-limit.ts";
import { AppError } from "../../../../../shared/base/errors.ts";
import type { RedisClient } from "../../../../../shared/mq/connection.ts";

function createBrokenRedis(): RedisClient {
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
          return Promise.reject(new Error("redis connection lost"));
        },
      };
    },
  } as unknown as RedisClient;
}

Deno.test("search-rate-limit: Redis 不可用时降级为内存限流而不抛 503", async () => {
  const prevNojEnv = Deno.env.get("NOJ_ENV");
  const prevRateLimitEnabled = Deno.env.get("RATE_LIMIT_ENABLED");
  Deno.env.set("NOJ_ENV", "development");
  Deno.env.delete("RATE_LIMIT_ENABLED");
  _resetRateLimitFallbackForTest();

  const brokenRedis = createBrokenRedis();

  try {
    const app = new Hono();
    app.onError((err, c) => {
      if (err instanceof AppError) {
        return c.json(
          { error: err.message, code: err.code },
          err.statusCode as 429 | 503,
        );
      }
      return c.json({ error: "unexpected" }, 500);
    });
    app.get(
      "/search",
      searchRateLimit("anon", {
        check: (key, cfg) =>
          checkRateLimitWith(key, cfg, {
            getRedisClient: () => brokenRedis,
          }),
      }),
      (c) => c.json({ ok: true }),
    );

    // rate_limit_search_max_anon 注册表默认值为 60
    for (let i = 0; i < 60; i++) {
      const res = await app.request("/search", {
        headers: { "x-forwarded-for": "198.51.100.7" },
      });
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("X-RateLimit-Limit"), "60");
    }

    const limited = await app.request("/search", {
      headers: { "x-forwarded-for": "198.51.100.7" },
    });
    assertEquals(limited.status, 429);
  } finally {
    _resetRateLimitFallbackForTest();
    if (prevNojEnv === undefined) Deno.env.delete("NOJ_ENV");
    else Deno.env.set("NOJ_ENV", prevNojEnv);
    if (prevRateLimitEnabled === undefined) {
      Deno.env.delete("RATE_LIMIT_ENABLED");
    } else Deno.env.set("RATE_LIMIT_ENABLED", prevRateLimitEnabled);
  }
});
