/**
 * 通用速率限制器（issue #73 / #807）。
 *
 * 1. `checkRateLimit`：Redis 固定窗口（INCR + PEXPIRE）。
 *    - 默认 `onRedisError: "fallback"`：Redis 异常时记录节流告警，并自动降级为
 *      进程内有界固定窗口计数，继续限流而不把整站打成 503。
 *    - 关键安全入口（如登录暴破防护、worker 额度延期）可显式传
 *      `onRedisError: "fail-closed"` 维持 503 fail-closed 语义。
 * 2. `rateLimit`：统一合并后的轻量级内存最小间隔限流中间件（用于公开列表等）。
 */

import type { Context, Next } from "hono";
import { getLogger } from "@logtape/logtape";
import { getRedis, type RedisClient } from "../mq/connection.ts";
import { RateLimitedError, ServiceUnavailableError } from "../base/errors.ts";

const logger = getLogger(["noj", "rate-limit"]);

export type RateLimitRedisErrorPolicy = "fallback" | "fail-closed";

/** 时间窗口（秒） */
export interface RateLimitConfig {
  windowSec: number;
  /** 窗口内最大允许请求数 */
  max: number;
  /** Redis 不可用时的策略；默认 "fallback"（降级为进程内固定窗口）。 */
  onRedisError?: RateLimitRedisErrorPolicy;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** 时间戳（秒） */
  resetAt: number;
  /** 距离下次允许的秒数（0 表示已允许） */
  retryAfter: number;
}

export interface CheckRateLimitOptions {
  onRedisError?: RateLimitRedisErrorPolicy;
  getRedisClient?: () => RedisClient;
  now?: () => number;
}

const PREFIX = "ratelimit";
const MAX_FALLBACK_KEYS = 10_000;
const FALLBACK_WARN_THROTTLE_MS = 30_000;

/**
 * 单次 RTT 原子固定窗口限流脚本：INCR 并在首次或无 TTL 时立即 PEXPIRE，
 * 消除首次命中的二次往返与 INCR/PEXPIRE 之间崩溃导致的永不过期键窗口。
 */
const RATE_LIMIT_LUA = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

interface FallbackWindowEntry {
  count: number;
  expiresAt: number;
}

const fallbackCounters = new Map<string, FallbackWindowEntry>();
let lastFallbackWarnAt = 0;

function evictFallbackCountersIfNeeded(now: number): void {
  if (fallbackCounters.size <= MAX_FALLBACK_KEYS) return;
  for (const [k, entry] of fallbackCounters) {
    if (entry.expiresAt <= now) {
      fallbackCounters.delete(k);
    }
    if (fallbackCounters.size <= MAX_FALLBACK_KEYS) return;
  }
  for (const k of fallbackCounters.keys()) {
    fallbackCounters.delete(k);
    if (fallbackCounters.size <= MAX_FALLBACK_KEYS) break;
  }
}

function logFallbackWarning(fullKey: string, err: unknown, now: number): void {
  if (now - lastFallbackWarnAt < FALLBACK_WARN_THROTTLE_MS) return;
  lastFallbackWarnAt = now;
  logger.warn("Redis 限流不可用，已降级为进程内固定窗口限流", {
    key_prefix: fullKey.split(":").slice(0, 3).join(":"),
    err: err instanceof Error ? err.message : String(err),
  });
}

function checkInMemoryFixedWindow(
  fullKey: string,
  cfg: RateLimitConfig,
  now: number,
): RateLimitResult {
  const windowMs = Math.max(1, cfg.windowSec * 1000);
  const existing = fallbackCounters.get(fullKey);
  const entry: FallbackWindowEntry = !existing || existing.expiresAt <= now
    ? { count: 1, expiresAt: now + windowMs }
    : { count: existing.count + 1, expiresAt: existing.expiresAt };

  fallbackCounters.delete(fullKey);
  fallbackCounters.set(fullKey, entry);
  evictFallbackCountersIfNeeded(now);

  const ttlMs = Math.max(1, entry.expiresAt - now);
  const allowed = entry.count <= cfg.max;
  return {
    allowed,
    remaining: Math.max(0, cfg.max - entry.count),
    resetAt: Math.floor((now + ttlMs) / 1000),
    retryAfter: allowed ? 0 : Math.ceil(ttlMs / 1000),
  };
}

/**
 * 可注入 Redis 客户端 provider 的固定窗口检查（供单测覆盖 Redis 故障分支）。
 */
export async function checkRateLimitWith(
  key: string,
  cfg: RateLimitConfig,
  options: CheckRateLimitOptions = {},
): Promise<RateLimitResult> {
  const fullKey = `${PREFIX}:${key}`;
  const nowFn = options.now ?? (() => Date.now());
  const now = nowFn();
  const windowMs = cfg.windowSec * 1000;
  const policy = options.onRedisError ?? cfg.onRedisError ?? "fallback";
  const resolveRedis = options.getRedisClient ?? getRedis;

  let count: number;
  let ttlMs: number;
  try {
    const redis = resolveRedis();
    if (typeof redis.eval === "function") {
      const raw = await redis.eval(RATE_LIMIT_LUA, 1, fullKey, windowMs) as
        | unknown
        | [number, number];
      if (!Array.isArray(raw) || raw.length < 2) {
        throw new Error("限流 Lua 返回格式异常");
      }
      count = Number(raw[0]);
      ttlMs = Number(raw[1]);
    } else {
      const pipe = redis.pipeline();
      pipe.incr(fullKey);
      pipe.pttl(fullKey);
      const results = await pipe.exec();
      // ioredis pipeline exec 返回 [err, value] 元组数组
      const incrErr = results[0]?.[0];
      if (incrErr) throw incrErr;
      count = results[0][1] as number;
      ttlMs = (results[1]?.[1] as number) ?? -1;

      // 首次 INCR（count=1）且无 TTL：设过期
      if (count === 1 || ttlMs < 0) {
        await redis.pexpire(fullKey, windowMs);
        ttlMs = windowMs;
      }
    }
  } catch (err) {
    if (policy === "fail-closed") {
      throw new ServiceUnavailableError("限流服务暂时不可用", { cause: err });
    }
    logFallbackWarning(fullKey, err, now);
    return checkInMemoryFixedWindow(fullKey, cfg, now);
  }

  const allowed = count <= cfg.max;
  const resetAt = Math.floor((now + ttlMs) / 1000);

  return {
    allowed,
    remaining: Math.max(0, cfg.max - count),
    resetAt,
    retryAfter: allowed ? 0 : Math.ceil(ttlMs / 1000),
  };
}

/**
 * 原子执行一次固定窗口计数检查。
 * 第一次 INCR 时设置 PEXPIRE。
 *
 * 默认 `onRedisError: "fallback"`：Redis 异常时降级为进程内固定窗口计数；
 * 传入 `onRedisError: "fail-closed"` 时抛 ServiceUnavailableError (503)。
 */
export function checkRateLimit(
  key: string,
  cfg: RateLimitConfig,
  options?: Pick<CheckRateLimitOptions, "onRedisError">,
): Promise<RateLimitResult> {
  return checkRateLimitWith(key, cfg, options);
}

/**
 * 标准 429 响应头。
 */
export function rateLimitHeaders(
  cfg: RateLimitConfig,
  result: RateLimitResult,
): Record<string, string> {
  return {
    "X-RateLimit-Limit": String(cfg.max),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(result.resetAt),
    "Retry-After": String(result.retryAfter),
  };
}

// ── 轻量级内存间隔限流中间件（原 system/middleware/rate-limit.ts 合并至此）──

export interface IntervalRateLimitOptions {
  /** 登录用户两次请求的最小间隔（毫秒） */
  loggedInIntervalMs: number;
  /** 未登录用户两次请求的最小间隔（毫秒） */
  loggedOutIntervalMs: number;
  /** 可选开关判定（默认 NOJ_ENV=test 时看 RATE_LIMIT_ENABLED，其余开启） */
  isEnabled?: () => boolean;
  /** 可选客户端 IP 提取器（默认按 XFF/X-Real-IP 解析） */
  getClientIp?: (c: Context) => string;
}

const trackedRequests = new Map<string, number[]>();
const MAX_TRACKED_KEYS = 10_000;

function defaultIsRateLimitEnabled(): boolean {
  if (Deno.env.get("NOJ_ENV") === "test") {
    const v = Deno.env.get("RATE_LIMIT_ENABLED");
    return v === "true" || v === "1";
  }
  return true;
}

function defaultGetClientIp(c: Context): string {
  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = c.req.header("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "unknown";
}

function getIntervalClientKey(
  c: Context,
  resolveIp: (c: Context) => string,
): { key: string; isLoggedIn: boolean } {
  const path = c.req.path;
  const userId = c.get("userId");
  if (userId) {
    return { key: `${path}:user:${userId}`, isLoggedIn: true };
  }
  return { key: `${path}:ip:${resolveIp(c)}`, isLoggedIn: false };
}

function checkAndRecordInterval(key: string, intervalMs: number): boolean {
  const now = Date.now();
  const timestamps = trackedRequests.get(key) ?? [];
  const recent = timestamps.filter((t) => now - t < intervalMs);

  if (recent.length > 0) {
    trackedRequests.set(key, recent);
    return false;
  }

  recent.push(now);
  trackedRequests.set(key, recent);

  if (trackedRequests.size > MAX_TRACKED_KEYS) {
    for (const [k, ts] of trackedRequests) {
      if (ts.length === 0 || now - ts[ts.length - 1] > 60_000) {
        trackedRequests.delete(k);
      }
    }
    if (trackedRequests.size > MAX_TRACKED_KEYS) {
      const keysToDelete = Math.ceil(trackedRequests.size * 0.1);
      const keys = [...trackedRequests.keys()];
      for (let i = 0; i < keysToDelete && i < keys.length; i++) {
        trackedRequests.delete(keys[i]);
      }
    }
  }
  return true;
}

/** 测试辅助：清空进程内固定窗口降级计数（生产环境不应调用）。 */
export function _resetRateLimitFallbackForTest(): void {
  fallbackCounters.clear();
  lastFallbackWarnAt = 0;
}

/** 测试辅助：重置所有进程内限流记录（生产环境不应调用）。 */
export function _resetRateLimitForTest(): void {
  trackedRequests.clear();
  _resetRateLimitFallbackForTest();
}

/** 滑动间隔限流中间件（进程内 Map，区分登录用户与匿名 IP）。 */
export function rateLimit(opts: IntervalRateLimitOptions) {
  const checkEnabled = opts.isEnabled ?? defaultIsRateLimitEnabled;
  const resolveIp = opts.getClientIp ?? defaultGetClientIp;
  return async (c: Context, next: Next) => {
    if (!checkEnabled()) {
      await next();
      return;
    }
    const { key, isLoggedIn } = getIntervalClientKey(c, resolveIp);
    const intervalMs = isLoggedIn
      ? opts.loggedInIntervalMs
      : opts.loggedOutIntervalMs;

    if (!checkAndRecordInterval(key, intervalMs)) {
      const retryAfterSec = Math.ceil(intervalMs / 1000);
      throw new RateLimitedError("请求过于频繁，请稍后再试", retryAfterSec);
    }

    await next();
  };
}
