/**
 * 知识图谱全站 Rating 与真实排名百分位查询。
 *
 * - 当前用户自身的 Rating 始终基于其最新掌握度实时计算，保证做题后立即可见；
 * - 全站 Rating 分布（仅用于计算 `rank / rated_users / top_percent`）采用
 *   「进程内短 TTL + singleflight 合并回源 + Redis 跨副本共享缓存」的有界刷新策略，
 *   避免每次登录首页访问都全表扫描并重算全站用户能力分。
 */
import { and, eq, gt } from "drizzle-orm";
import { logger } from "../../shared/base/logging.ts";
import { getDb } from "../../shared/db/connection.ts";
import type { DbRoot } from "../../shared/db/executor.ts";
import { userKnowledgeMastery } from "../../shared/db/schema.ts";
import { getRedis } from "../../shared/mq/connection.ts";
import {
  computeSiteRatingPercentile,
  computeUserAbilityRating,
  type MasteryState,
  type SiteRatingPercentile,
  type UserRatingCore,
  type UserRatingNodeInput,
  type UserRatingSummary,
} from "./ability.ts";

export type { UserRatingSummary } from "./ability.ts";

/** Redis 跨副本共享缓存键（存储已定级用户 `user_id -> rating` 精简映射）。 */
export const SITE_RATING_DISTRIBUTION_REDIS_KEY =
  "noj:knowledge:site-rating-distribution:v1";

/** Redis 共享缓存 TTL（5 分钟）。 */
export const SITE_RATING_DISTRIBUTION_TTL_SECONDS = 5 * 60;

/** 进程内 L1 缓存 TTL（60 秒，缓解 Redis 热键读压）。 */
export const SITE_RATING_LOCAL_CACHE_TTL_MS = 60 * 1000;

export interface SiteRatingDistribution {
  /** 已定级用户映射（`user_id -> rating`）。 */
  ratingsByUser: ReadonlyMap<string, number>;
}

interface LocalCacheEntry {
  distribution: SiteRatingDistribution;
  expiresAt: number;
}

let localCache: LocalCacheEntry | null = null;
let inflightLoad: Promise<SiteRatingDistribution> | null = null;

/** 清空进程内全站 Rating 分布缓存（测试重置用）。 */
export function invalidateSiteRatingDistributionCache(): void {
  localCache = null;
  inflightLoad = null;
}

/**
 * 将当前用户实时计算出的 `myRating` 合并进缓存的全站分布并计算真实排名与百分位。
 *
 * - 若当前用户在缓存中已有旧分，用实时 `myRating` 覆盖（或未定级时移除）；
 * - 若当前用户刚完成首题定级、尚未进缓存，实时计入 `rated_users` 与排名，保证单人榜与首次定级立即可见。
 */
export function computeUserRatingPercentileFromDistribution(
  userId: string,
  myRating: number | null,
  distribution: SiteRatingDistribution,
): SiteRatingPercentile {
  const ratings: number[] = [];
  for (const [uid, rating] of distribution.ratingsByUser) {
    if (uid === userId) continue;
    ratings.push(rating);
  }
  if (myRating !== null && Number.isFinite(myRating)) {
    ratings.push(myRating);
  }
  return computeSiteRatingPercentile(myRating, ratings);
}

/** 从数据库聚合全站已定级用户的 Rating 分布（无缓存回源）。 */
export async function loadSiteRatingDistributionFromDb(
  db: DbRoot = getDb(),
  now: Date = new Date(),
): Promise<SiteRatingDistribution> {
  const rows = await db
    .select({
      user_id: userKnowledgeMastery.user_id,
      ability_score: userKnowledgeMastery.ability_score,
      state: userKnowledgeMastery.state,
      evidence_weight: userKnowledgeMastery.evidence_weight,
      last_passed_at: userKnowledgeMastery.last_passed_at,
    })
    .from(userKnowledgeMastery)
    .where(gt(userKnowledgeMastery.ability_score, 0));

  const byUser = new Map<string, UserRatingNodeInput[]>();
  for (const row of rows) {
    const list = byUser.get(row.user_id) ?? [];
    list.push({
      ability_score: row.ability_score,
      state: row.state as MasteryState,
      evidence_weight: row.evidence_weight,
      last_passed_at: row.last_passed_at,
    });
    byUser.set(row.user_id, list);
  }

  const ratingsByUser = new Map<string, number>();
  for (const [uid, userNodes] of byUser) {
    const core = computeUserAbilityRating(userNodes, now);
    if (core.rating !== null) {
      ratingsByUser.set(uid, core.rating);
    }
  }
  return { ratingsByUser };
}

function serializeDistribution(distribution: SiteRatingDistribution): string {
  const entries: [string, number][] = [];
  for (const [uid, rating] of distribution.ratingsByUser) {
    entries.push([uid, rating]);
  }
  return JSON.stringify(entries);
}

function parseDistribution(raw: string): SiteRatingDistribution | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const ratingsByUser = new Map<string, number>();
    for (const item of parsed) {
      if (
        !Array.isArray(item) ||
        item.length !== 2 ||
        typeof item[0] !== "string" ||
        typeof item[1] !== "number" ||
        !Number.isFinite(item[1])
      ) {
        return null;
      }
      ratingsByUser.set(item[0], item[1]);
    }
    return { ratingsByUser };
  } catch {
    return null;
  }
}

async function readDistributionFromRedis(): Promise<
  SiteRatingDistribution | null
> {
  try {
    const redis = getRedis();
    if ((redis.status as string) !== "ready") return null;
    const raw = await redis.get(SITE_RATING_DISTRIBUTION_REDIS_KEY);
    if (!raw) return null;
    return parseDistribution(raw);
  } catch (err) {
    logger.warn("读取知识图谱全站 Rating Redis 缓存失败，降级回源 DB", {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function writeDistributionToRedis(
  distribution: SiteRatingDistribution,
): Promise<void> {
  try {
    const redis = getRedis();
    if ((redis.status as string) !== "ready") return;
    await redis.set(
      SITE_RATING_DISTRIBUTION_REDIS_KEY,
      serializeDistribution(distribution),
      "EX",
      SITE_RATING_DISTRIBUTION_TTL_SECONDS,
    );
  } catch (err) {
    logger.warn("写入知识图谱全站 Rating Redis 缓存失败，忽略", {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface ReadSiteRatingDistributionOptions {
  /** 测试注入自定义加载器（替代默认 DB 全站聚合）。 */
  loader?: () => Promise<SiteRatingDistribution>;
  /** 是否跳过缓存强制回源（显式指定历史/未来 `now` 或隔离 `db` 时自动开启）。 */
  bypassCache?: boolean;
  /** 是否启用 Redis L2 缓存（默认启用；单测可显式关闭）。 */
  useRedis?: boolean;
  /** 本地缓存 TTL（毫秒），默认 {@link SITE_RATING_LOCAL_CACHE_TTL_MS}。 */
  localTtlMs?: number;
}

function isCustomDbInstance(db: DbRoot | undefined): boolean {
  if (db === undefined) return false;
  try {
    return db !== getDb();
  } catch {
    return true;
  }
}

/**
 * 读取全站 Rating 分布（L1 进程内缓存 + singleflight + Redis 跨副本共享缓存）。
 */
export async function readSiteRatingDistribution(
  db?: DbRoot,
  now?: Date,
  options: ReadSiteRatingDistributionOptions = {},
): Promise<SiteRatingDistribution> {
  const effectiveNow = now ?? new Date();
  const isCustomContext = now !== undefined || isCustomDbInstance(db);
  const bypassCache = options.bypassCache ?? isCustomContext;
  const loadFromSource = options.loader ??
    (() => loadSiteRatingDistributionFromDb(db ?? getDb(), effectiveNow));

  if (bypassCache) {
    return await loadFromSource();
  }

  const nowMs = Date.now();
  if (localCache && localCache.expiresAt > nowMs) {
    return localCache.distribution;
  }

  if (inflightLoad) {
    return await inflightLoad;
  }

  const ttlMs = options.localTtlMs ?? SITE_RATING_LOCAL_CACHE_TTL_MS;
  const useRedis = options.useRedis ?? true;

  const task = (async (): Promise<SiteRatingDistribution> => {
    if (useRedis) {
      const fromRedis = await readDistributionFromRedis();
      if (fromRedis) {
        localCache = {
          distribution: fromRedis,
          expiresAt: Date.now() + ttlMs,
        };
        return fromRedis;
      }
    }

    const fresh = await loadFromSource();
    localCache = {
      distribution: fresh,
      expiresAt: Date.now() + ttlMs,
    };
    if (useRedis) {
      await writeDistributionToRedis(fresh);
    }
    return fresh;
  })();

  inflightLoad = task;
  try {
    return await task;
  } finally {
    if (inflightLoad === task) {
      inflightLoad = null;
    }
  }
}

async function loadSingleUserRatingCore(
  userId: string,
  db: DbRoot,
  now: Date,
): Promise<UserRatingCore> {
  const rows = await db
    .select({
      ability_score: userKnowledgeMastery.ability_score,
      state: userKnowledgeMastery.state,
      evidence_weight: userKnowledgeMastery.evidence_weight,
      last_passed_at: userKnowledgeMastery.last_passed_at,
    })
    .from(userKnowledgeMastery)
    .where(
      and(
        eq(userKnowledgeMastery.user_id, userId),
        gt(userKnowledgeMastery.ability_score, 0),
      ),
    );

  const nodes: UserRatingNodeInput[] = rows.map((row) => ({
    ability_score: row.ability_score,
    state: row.state as MasteryState,
    evidence_weight: row.evidence_weight,
    last_passed_at: row.last_passed_at,
  }));
  return computeUserAbilityRating(nodes, now);
}

export interface ReadUserRatingSummaryOptions
  extends ReadSiteRatingDistributionOptions {
  /** 调用方已加载的当前用户掌握度节点，传入后免去二次查询单用户记录。 */
  userNodes?: readonly UserRatingNodeInput[];
}

/**
 * 读取指定用户的综合 Elo Rating 与全站真实排名百分位（`TOP XX%`）。
 *
 * 当前用户的 Rating 始终按最新掌握度实时计算；全站排名分布通过有界缓存复用。
 */
export async function readUserRatingSummary(
  userId: string,
  db?: DbRoot,
  now?: Date,
  options: ReadUserRatingSummaryOptions = {},
): Promise<UserRatingSummary> {
  const effectiveNow = now ?? new Date();
  const [myCore, distribution] = await Promise.all([
    options.userNodes !== undefined
      ? Promise.resolve(
        computeUserAbilityRating(options.userNodes, effectiveNow),
      )
      : loadSingleUserRatingCore(userId, db ?? getDb(), effectiveNow),
    readSiteRatingDistribution(db, now, options),
  ]);

  const percentile = computeUserRatingPercentileFromDistribution(
    userId,
    myCore.rating,
    distribution,
  );
  return {
    ...myCore,
    ...percentile,
  };
}
