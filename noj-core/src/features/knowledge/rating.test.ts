import { assertEquals } from "jsr:@std/assert@^1";
import {
  computeUserRatingPercentileFromDistribution,
  invalidateSiteRatingDistributionCache,
  readSiteRatingDistribution,
  readUserRatingSummary,
  type SiteRatingDistribution,
} from "./rating.ts";

Deno.test("rating 分布缓存：TTL 内复用并合并并发回源（singleflight）", async () => {
  invalidateSiteRatingDistributionCache();
  let loadCalls = 0;
  const loader = async (): Promise<SiteRatingDistribution> => {
    loadCalls++;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return {
      ratingsByUser: new Map([
        ["u-1", 2100],
        ["u-2", 1800],
        ["u-3", 1500],
      ]),
    };
  };

  try {
    const [d1, d2, d3] = await Promise.all([
      readSiteRatingDistribution(undefined, undefined, {
        loader,
        useRedis: false,
        localTtlMs: 60_000,
      }),
      readSiteRatingDistribution(undefined, undefined, {
        loader,
        useRedis: false,
        localTtlMs: 60_000,
      }),
      readSiteRatingDistribution(undefined, undefined, {
        loader,
        useRedis: false,
        localTtlMs: 60_000,
      }),
    ]);

    assertEquals(loadCalls, 1);
    assertEquals(d1.ratingsByUser.size, 3);
    assertEquals(d2.ratingsByUser.get("u-1"), 2100);
    assertEquals(d3.ratingsByUser.get("u-3"), 1500);

    // TTL 内再次读取命中进程内缓存，不触发回源
    await readSiteRatingDistribution(undefined, undefined, {
      loader,
      useRedis: false,
      localTtlMs: 60_000,
    });
    assertEquals(loadCalls, 1);

    // 清空缓存后才重新回源
    invalidateSiteRatingDistributionCache();
    await readSiteRatingDistribution(undefined, undefined, {
      loader,
      useRedis: false,
      localTtlMs: 60_000,
    });
    assertEquals(loadCalls, 2);
  } finally {
    invalidateSiteRatingDistributionCache();
  }
});

Deno.test("rating 实时合并：当前用户更新分或首次定级立即反映在排名与百分位中", async () => {
  invalidateSiteRatingDistributionCache();
  const distribution: SiteRatingDistribution = {
    ratingsByUser: new Map([
      ["u-1", 2100],
      ["u-2", 1800],
      ["u-3", 1500],
    ]),
  };

  // u-3 刚刷题涨分到 2200：无需重建全站缓存即可立即排名第一
  assertEquals(
    computeUserRatingPercentileFromDistribution("u-3", 2200, distribution),
    { rank: 1, rated_users: 3, top_percent: 33 },
  );

  // 新用户 u-new 首次定级：即时计入 rated_users = 4
  assertEquals(
    computeUserRatingPercentileFromDistribution("u-new", 1900, distribution),
    { rank: 2, rated_users: 4, top_percent: 50 },
  );

  // 未定级用户：不计入额外人数
  assertEquals(
    computeUserRatingPercentileFromDistribution("u-new", null, distribution),
    { rank: null, rated_users: 3, top_percent: null },
  );

  // readUserRatingSummary 传入预加载 userNodes + 缓存分布：零额外用户表查询
  let loaderCalls = 0;
  try {
    const summary = await readUserRatingSummary("u-new", undefined, undefined, {
      userNodes: [
        {
          ability_score: 90,
          state: "mastered",
          evidence_weight: 3,
          last_passed_at: new Date().toISOString(),
        },
      ],
      loader: () => {
        loaderCalls++;
        return Promise.resolve(distribution);
      },
      useRedis: false,
    });
    assertEquals(loaderCalls, 1);
    assertEquals(summary.rated_users, 4);
    assertEquals(summary.assessed_nodes, 1);
    assertEquals(summary.rank !== null, true);
  } finally {
    invalidateSiteRatingDistributionCache();
  }
});
