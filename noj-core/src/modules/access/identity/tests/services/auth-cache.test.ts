import { assertEquals } from "jsr:@std/assert@^1";
import {
  _resetAuthUserCacheForTest,
  type AuthUserSnapshot,
  BoundedTtlCache,
  DEFAULT_AUTH_CACHE_TTL_MS,
  getCachedAuthUser,
  invalidateAuthUserCache,
  registerAuthCacheInvalidationListener,
  resolveAuthCacheTtlMs,
} from "../../services/security/auth-cache.ts";
import {
  _resetBanCacheForTest,
  getCached as getBanCached,
} from "../../services/security/banCache.ts";
import {
  _dispatchToLocalListenersForTest,
  Channels,
} from "../../../../../shared/sse/event-bus.ts";

function withAuthCacheEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> | T {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Deno.env.get(k));
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
  const restore = () => {
    for (const [k, v] of saved) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  };
  try {
    const out = fn();
    if (out instanceof Promise) {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeSnapshot(
  overrides: Partial<AuthUserSnapshot> = {},
): AuthUserSnapshot {
  return {
    sessionVersion: 1,
    role: "user",
    deletedAt: null,
    emailVerified: true,
    mustChangePassword: false,
    ...overrides,
  };
}

Deno.test("auth-cache: 命中缓存时不重复调用 loader", async () => {
  await withAuthCacheEnv({ NOJ_AUTH_CACHE_TTL_MS: "5000" }, async () => {
    _resetAuthUserCacheForTest();
    let loads = 0;
    const loader = () => {
      loads++;
      return Promise.resolve(makeSnapshot({ sessionVersion: loads }));
    };

    const first = await getCachedAuthUser("u1", loader);
    const second = await getCachedAuthUser("u1", loader);
    assertEquals(loads, 1);
    assertEquals(first?.sessionVersion, 1);
    assertEquals(second?.sessionVersion, 1);
  });
});

Deno.test("auth-cache: TTL 过期后重新加载", async () => {
  let now = 1_000;
  const cache = new BoundedTtlCache<AuthUserSnapshot | null>({
    maxEntries: 100,
    now: () => now,
    resolveTtlMs: () => 500,
  });

  let loads = 0;
  const loader = () => {
    loads++;
    return Promise.resolve(makeSnapshot({ sessionVersion: loads }));
  };

  const v1 = await cache.getOrLoad("u1", loader);
  assertEquals(v1?.sessionVersion, 1);
  assertEquals(loads, 1);

  now = 1_499;
  const v2 = await cache.getOrLoad("u1", loader);
  assertEquals(v2?.sessionVersion, 1);
  assertEquals(loads, 1);

  now = 1_500;
  const v3 = await cache.getOrLoad("u1", loader);
  assertEquals(v3?.sessionVersion, 2);
  assertEquals(loads, 2);
});

Deno.test("auth-cache: 超过 maxEntries 时按 LRU 淘汰最旧条目", async () => {
  let now = 10_000;
  const cache = new BoundedTtlCache<AuthUserSnapshot | null>({
    maxEntries: 3,
    now: () => now,
    resolveTtlMs: () => 10_000,
  });

  await cache.getOrLoad(
    "u1",
    () => Promise.resolve(makeSnapshot({ role: "1" })),
  );
  await cache.getOrLoad(
    "u2",
    () => Promise.resolve(makeSnapshot({ role: "2" })),
  );
  await cache.getOrLoad(
    "u3",
    () => Promise.resolve(makeSnapshot({ role: "3" })),
  );
  // 访问 u1 刷新其热度，使 u2 成为最久未访问条目
  await cache.getOrLoad(
    "u1",
    () => Promise.resolve(makeSnapshot({ role: "x" })),
  );
  // 写入 u4，应淘汰 u2 而保留 u1/u3/u4
  await cache.getOrLoad(
    "u4",
    () => Promise.resolve(makeSnapshot({ role: "4" })),
  );

  assertEquals(cache.size, 3);
  assertEquals(cache.get("u2"), undefined);
  assertEquals(cache.get("u1")?.role, "1");
  assertEquals(cache.get("u3")?.role, "3");
  assertEquals(cache.get("u4")?.role, "4");

  now += 1;
});

Deno.test("auth-cache: invalidateAuthUserCache 立即失效用户与封禁缓存", async () => {
  await withAuthCacheEnv({ NOJ_AUTH_CACHE_TTL_MS: "5000" }, async () => {
    _resetAuthUserCacheForTest();
    _resetBanCacheForTest();
    let userLoads = 0;
    let banLoads = 0;

    const loadUser = () => {
      userLoads++;
      return Promise.resolve(makeSnapshot({ sessionVersion: userLoads }));
    };
    const loadBan = () => {
      banLoads++;
      return Promise.resolve({ banned: banLoads > 1 });
    };

    const u1 = await getCachedAuthUser("u-inv", loadUser);
    const b1 = await getBanCached("user:u-inv", loadBan);
    assertEquals(u1?.sessionVersion, 1);
    assertEquals(b1.banned, false);
    assertEquals(userLoads, 1);
    assertEquals(banLoads, 1);

    invalidateAuthUserCache("u-inv");

    const u2 = await getCachedAuthUser("u-inv", loadUser);
    const b2 = await getBanCached("user:u-inv", loadBan);
    assertEquals(u2?.sessionVersion, 2);
    assertEquals(b2.banned, true);
    assertEquals(userLoads, 2);
    assertEquals(banLoads, 2);
  });
});

Deno.test("auth-cache: 跨副本 Redis Pub/Sub 失效事件立即驱逐本地用户与封禁缓存", async () => {
  await withAuthCacheEnv({ NOJ_AUTH_CACHE_TTL_MS: "5000" }, async () => {
    _resetAuthUserCacheForTest();
    _resetBanCacheForTest();
    const listener = registerAuthCacheInvalidationListener();
    try {
      let userLoads = 0;
      let banLoads = 0;
      const loadUser = () => {
        userLoads++;
        return Promise.resolve(makeSnapshot({ sessionVersion: userLoads }));
      };
      const loadBan = () => {
        banLoads++;
        return Promise.resolve({ banned: banLoads > 1 });
      };

      await getCachedAuthUser("u-remote", loadUser);
      await getBanCached("user:u-remote", loadBan);
      assertEquals(userLoads, 1);
      assertEquals(banLoads, 1);

      _dispatchToLocalListenersForTest(
        Channels.authCache,
        JSON.stringify({ userId: "u-remote" }),
      );

      const refreshed = await getCachedAuthUser("u-remote", loadUser);
      const refreshedBan = await getBanCached("user:u-remote", loadBan);
      assertEquals(refreshed?.sessionVersion, 2);
      assertEquals(refreshedBan.banned, true);
      assertEquals(userLoads, 2);
      assertEquals(banLoads, 2);
    } finally {
      listener.stop();
      await listener.done;
    }
  });
});

Deno.test("auth-cache: test 环境与 TTL=0 默认旁路缓存，显式设正数时启用", async () => {
  await withAuthCacheEnv(
    {
      NOJ_AUTH_CACHE_TTL_MS: undefined,
      NODE_ENV: "test",
      NOJ_ENV: "development",
    },
    async () => {
      _resetAuthUserCacheForTest();
      assertEquals(resolveAuthCacheTtlMs(), 0);
      let loads = 0;
      await getCachedAuthUser("u-bypass", () => {
        loads++;
        return Promise.resolve(makeSnapshot());
      });
      await getCachedAuthUser("u-bypass", () => {
        loads++;
        return Promise.resolve(makeSnapshot());
      });
      assertEquals(loads, 2);
    },
  );

  withAuthCacheEnv(
    {
      NOJ_AUTH_CACHE_TTL_MS: undefined,
      NODE_ENV: undefined,
      NOJ_ENV: "production",
    },
    () => {
      assertEquals(resolveAuthCacheTtlMs(), DEFAULT_AUTH_CACHE_TTL_MS);
    },
  );

  withAuthCacheEnv(
    {
      NOJ_AUTH_CACHE_TTL_MS: "0",
      NODE_ENV: undefined,
      NOJ_ENV: "production",
    },
    () => {
      assertEquals(resolveAuthCacheTtlMs(), 0);
    },
  );

  withAuthCacheEnv(
    {
      NOJ_AUTH_CACHE_TTL_MS: "2500",
      NODE_ENV: "test",
      NOJ_ENV: "test",
    },
    () => {
      assertEquals(resolveAuthCacheTtlMs(), 2500);
    },
  );
});
