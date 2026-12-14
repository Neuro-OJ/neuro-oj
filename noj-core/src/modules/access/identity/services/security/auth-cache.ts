/**
 * 进程内短 TTL 认证用户快照缓存。
 *
 * 用于缓存每次请求在 authMiddleware / optionalAuthMiddleware / permissions 中读取的
 * 用户状态（session_version, role, deleted_at, email_verified, must_change_password），
 * 在生产与开发环境下默认缓存 10s（`NOJ_AUTH_CACHE_TTL_MS`），并严格限制容量上限
 * （10,000 条）防止内存无限增长。
 *
 * 测试环境（`NODE_ENV === "test"` 或 `NOJ_ENV === "test"`）且未显式设置
 * `NOJ_AUTH_CACHE_TTL_MS` 时自动旁路缓存，确保直接通过 SQL 改库的集成测试不会读到陈旧行；
 * 当 `NOJ_AUTH_CACHE_TTL_MS=0` 时同样禁用缓存。
 */

import { invalidateBanCache } from "./banCache.ts";
import {
  Channels,
  onEvent,
  publishEvent,
} from "../../../../../shared/sse/event-bus.ts";
import type { ManagedTask } from "../../../../../shared/runtime/managed-task.ts";

export interface AuthUserSnapshot {
  sessionVersion: number;
  role: string;
  deletedAt: string | null;
  emailVerified: boolean;
  mustChangePassword: boolean;
}

export const DEFAULT_AUTH_CACHE_TTL_MS = 10_000;
export const MAX_AUTH_CACHE_SIZE = 10_000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface BoundedTtlCacheOptions {
  maxEntries?: number;
  now?: () => number;
  resolveTtlMs?: () => number;
}

/**
 * 解析当前生效的认证缓存 TTL（毫秒）。
 *
 * - 显式配置 `NOJ_AUTH_CACHE_TTL_MS` 时以它为准（<= 0 或非法值视为 0 = 禁用）；
 * - 未显式配置时，在 `NODE_ENV=test` 或 `NOJ_ENV=test` 下默认返回 0（旁路）；
 * - 其余环境默认 10,000 ms。
 */
export function resolveAuthCacheTtlMs(): number {
  const raw = Deno.env.get("NOJ_AUTH_CACHE_TTL_MS");
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  if (
    Deno.env.get("NODE_ENV") === "test" ||
    Deno.env.get("NOJ_ENV") === "test"
  ) {
    return 0;
  }
  return DEFAULT_AUTH_CACHE_TTL_MS;
}

/** 有界 LRU + TTL 缓存实现；支持注入时钟与容量以便单元测试。 */
export class BoundedTtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly resolveTtlMs: () => number;

  constructor(options: BoundedTtlCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_AUTH_CACHE_SIZE);
    this.now = options.now ?? (() => Date.now());
    this.resolveTtlMs = options.resolveTtlMs ?? resolveAuthCacheTtlMs;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    if (this.resolveTtlMs() <= 0) return undefined;
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // 刷新 LRU 顺序：命中项移到 Map 尾部
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  set(key: string, value: T): void {
    const ttlMs = this.resolveTtlMs();
    if (ttlMs <= 0) return;
    const current = this.now();
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: current + ttlMs });
    this.evictIfNeeded(current);
  }

  async getOrLoad(key: string, loader: () => Promise<T>): Promise<T> {
    const ttlMs = this.resolveTtlMs();
    if (ttlMs <= 0) {
      return await loader();
    }
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > this.now()) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value;
    }
    if (hit) {
      this.entries.delete(key);
    }
    const value = await loader();
    // loader 返回期间 env 可能被测试调整，写入前重查 TTL
    const activeTtlMs = this.resolveTtlMs();
    if (activeTtlMs > 0) {
      const now = this.now();
      this.entries.delete(key);
      this.entries.set(key, { value, expiresAt: now + activeTtlMs });
      this.evictIfNeeded(now);
    }
    return value;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  private evictIfNeeded(currentNow: number): void {
    if (this.entries.size <= this.maxEntries) return;
    // 先清理已过期条目，避免把仍有效的热条目提前驱逐
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= currentNow) {
        this.entries.delete(k);
      }
      if (this.entries.size <= this.maxEntries) return;
    }
    // 仍超上限时按最久未使用（Map 头部）逐个驱逐
    for (const k of this.entries.keys()) {
      this.entries.delete(k);
      if (this.entries.size <= this.maxEntries) break;
    }
  }
}

const authUserCache = new BoundedTtlCache<AuthUserSnapshot | null>();

/** 读取（并短时缓存）用户鉴权快照；未启用缓存时直连 loader。 */
export function getCachedAuthUser(
  userId: string,
  loader: () => Promise<AuthUserSnapshot | null>,
): Promise<AuthUserSnapshot | null> {
  return authUserCache.getOrLoad(userId, loader);
}

let _authCacheInvalidationTask: ManagedTask | null = null;

/** 仅清理当前进程的用户鉴权与封禁缓存（供跨副本失效监听与本地失效共用）。 */
export function evictLocalAuthUserCache(userId: string): void {
  authUserCache.invalidate(userId);
  invalidateBanCache({ userId });
}

/**
 * 主动失效指定用户的鉴权与封禁缓存，并通过 Redis Pub/Sub 广播到其它 Core 副本。
 *
 * 在改密、改角色、注销、撤销会话、邮箱验证、封禁/解封后调用，
 * 使所有副本在 TTL 窗口内也立即感知状态变更。
 */
export function invalidateAuthUserCache(userId: string): void {
  evictLocalAuthUserCache(userId);
  publishEvent(Channels.authCache, JSON.stringify({ userId }));
}

/**
 * 主动失效当前进程及所有其它 Core 副本的 IP 黑名单缓存。
 */
export function invalidateIpBanCache(ipOrCidr = "*"): void {
  invalidateBanCache({ ipOrCidr });
  publishEvent(Channels.authCache, JSON.stringify({ ipBan: true }));
}

/**
 * 注册鉴权缓存跨副本失效监听（幂等），由 create-system 登记到后台任务组。
 */
export function registerAuthCacheInvalidationListener(): ManagedTask {
  if (_authCacheInvalidationTask) return _authCacheInvalidationTask;
  let stopped = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const unsubscribe = onEvent(Channels.authCache, (_channel, message) => {
    if (stopped) return;
    try {
      const parsed = JSON.parse(message) as {
        userId?: unknown;
        ipBan?: unknown;
      };
      if (parsed?.ipBan === true) {
        invalidateBanCache({ ipOrCidr: "*" });
      } else if (typeof parsed?.userId === "string" && parsed.userId) {
        evictLocalAuthUserCache(parsed.userId);
      } else {
        authUserCache.clear();
        invalidateBanCache({ all: true });
      }
    } catch {
      authUserCache.clear();
      invalidateBanCache({ all: true });
    }
  });
  const task: ManagedTask = {
    name: "auth-cache-invalidation",
    stop: () => {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      resolveDone();
    },
    done,
  };
  _authCacheInvalidationTask = task;
  void done.then(() => {
    if (_authCacheInvalidationTask === task) _authCacheInvalidationTask = null;
  }).catch(() => {});
  return task;
}

/** 测试辅助：清空全部用户鉴权缓存。 */
export function _resetAuthUserCacheForTest(): void {
  authUserCache.clear();
}
