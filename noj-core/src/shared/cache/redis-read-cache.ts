/**
 * 多副本安全的 Redis 读穿透缓存（带进程内单飞合并）。
 *
 * - 生产/开发环境下通过 Redis 共享缓存，所有副本读取一致快照并带短 TTL + revision 键；
 * - Redis 不可用时 fail-open 直接回源查询数据库；
 * - 测试环境（`NOJ_ENV=test`）默认旁路 TTL 读缓存（除非显式调用
 *   `_setReadCacheInTestForTest(true)`），避免直接改库测试观察到陈旧快照；
 * - 进程内只保留瞬时 `inFlight` 单飞表以合并同刻并发请求，不保存权威状态。
 */
import { getRedis } from "../mq/connection.ts";

const inFlight = new Map<string, Promise<unknown>>();
let _enableReadCacheInTest = false;

function isRedisCacheEnabled(): boolean {
  if (Deno.env.get("NOJ_ENV") === "test") {
    return _enableReadCacheInTest;
  }
  return true;
}

/** 测试用：显式开启或关闭测试环境下的 Redis 读穿透缓存。 */
export function _setReadCacheInTestForTest(enabled: boolean): void {
  _enableReadCacheInTest = enabled;
}

export async function cachedRead<T>(options: {
  key: string;
  ttlSeconds: number;
  fetcher: () => Promise<T>;
}): Promise<T> {
  const { key, ttlSeconds, fetcher } = options;
  const cacheEnabled = isRedisCacheEnabled() && ttlSeconds > 0;

  if (cacheEnabled) {
    try {
      const redis = getRedis();
      if (redis.status === "ready") {
        const raw = await redis.get(key);
        if (raw !== null) {
          return JSON.parse(raw) as T;
        }
      }
    } catch {
      // Redis 异常时 fail-open 回源
    }
  }

  const existing = inFlight.get(key);
  if (existing) {
    return (await existing) as T;
  }

  const load = (async () => {
    const value = await fetcher();
    if (cacheEnabled) {
      try {
        const redis = getRedis();
        if (redis.status === "ready") {
          await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
        }
      } catch {
        // 写缓存失败不影响结果返回
      }
    }
    return value;
  })();

  inFlight.set(key, load);
  try {
    return await load;
  } finally {
    if (inFlight.get(key) === load) {
      inFlight.delete(key);
    }
  }
}

/** 尽力而为地删除指定 Redis 读缓存键（fail-open）。 */
export function invalidateReadCacheKeys(keys: readonly string[]): void {
  if (keys.length === 0) return;
  try {
    const redis = getRedis();
    if (redis.status !== "ready") return;
    void redis.del(...keys).catch(() => {});
  } catch {
    // ignore
  }
}

/** 测试用：清空进行中的单飞表。 */
export function _resetReadCacheForTest(): void {
  inFlight.clear();
}
