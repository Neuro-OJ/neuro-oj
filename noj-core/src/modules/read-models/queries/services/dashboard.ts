import { unifiedSubmissionSources } from "../../../../shared/versioning/submission-sources.ts";
import { sql } from "drizzle-orm";
import { getDb } from "../../../../shared/db/connection.ts";
// deno-lint-ignore no-unused-vars -- referenced inside raw SQL template
import { problems } from "../../../../shared/db/schema.ts";
// deno-lint-ignore no-unused-vars -- referenced inside raw SQL template
import { submissions } from "../../../../shared/db/schema.ts";
// deno-lint-ignore no-unused-vars -- referenced inside raw SQL template
import { tags } from "../../../../shared/db/schema.ts";
// deno-lint-ignore no-unused-vars -- referenced inside raw SQL template
import { users } from "../../../../shared/db/schema.ts";
import { AppError } from "../../../../shared/base/errors.ts";
import {
  _resetReadCacheForTest,
  cachedRead,
} from "../../../../shared/cache/redis-read-cache.ts";
import { readProjectionRevision } from "./domain-query.ts";

/**
 * 仪表盘统计数据响应。
 */
export interface DashboardStats {
  total_users: number;
  total_problems: number;
  total_submissions: number;
  valid_submissions: number;
  total_tags: number;
  total_accepted: number;
  total_pending: number;
  acceptance_rate: number;
  recent_submissions_24h: number;
  active_users_24h: number;
}

/**
 * 获取仪表盘统计指标。
 *
 * 执行 4 次独立查询聚合各表数据，服务层组合后返回。
 * 所有查询均在主键/索引上执行，复杂度 O(log N)。
 *
 * @throws {Error} 数据库连接异常时抛出
 */
export async function getDashboardStats(): Promise<DashboardStats> {
  try {
    return await queryDashboardStats();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      "获取统计数据失败，请稍后重试",
      500,
      "DASHBOARD_STATS_ERROR",
    );
  }
}

/**
 * 实际执行统计查询的内部函数。
 * 由 getDashboardStats() 调用，异常由外层统一转换为 DASHBOARD_STATS_ERROR。
 */

/**
 * 统一取查询结果的首行。
 *
 * postgres.js RowList 在运行时是数组，统一取第一条记录。
 *
 * @param result 查询结果（数组或 { rows } 结构）
 * @returns 首行数据；结果为空时返回 undefined
 */
function executeRow<T>(result: T[]): T | undefined {
  return result[0];
}

/**
 * 实际执行仪表盘统计查询（内部函数）。
 *
 * 带 5 秒基础缓存（NOJ-084），避免管理首页反复全表 COUNT。
 * 单条聚合 SQL 汇总各表计数，计算通过率，返回 DashboardStats。
 *
 * @returns 仪表盘统计数据
 * @throws {Error} 数据库查询失败时抛出（由 getDashboardStats 统一转换）
 */
async function queryDashboardStats(): Promise<DashboardStats> {
  const rev = await readProjectionRevision("global");
  return await cachedRead({
    key: `noj:cache:dashboard:r${rev}`,
    ttlSeconds: 5,
    fetcher: async () => {
      const now = Date.now();
      const db = getDb();
      const twentyFourHoursAgo = new Date(now - 24 * 60 * 60 * 1000)
        .toISOString();

      // 原先 7 次串行 COUNT 合并为 1 次查询；子查询仍走各自表计数，
      // 提交侧聚合用一次扫描完成。
      const result = await db.execute<{
        total_users: string;
        total_problems: string;
        total_tags: string;
        total_submissions: string;
        total_accepted: string;
        total_judged: string;
        total_pending: string;
        recent_submissions_24h: string;
        active_users_24h: string;
      }>(sql`
        SELECT
          (SELECT count(*)::text FROM users WHERE id <> '0') AS total_users,
          (SELECT count(*)::text FROM problems) AS total_problems,
          (SELECT count(*)::text FROM tags) AS total_tags,
          count(*)::text AS total_submissions,
          count(*) FILTER (WHERE ${sql`submissions.is_accepted`})::text AS total_accepted,
          count(*) FILTER (WHERE submissions.is_valid)::text AS total_judged,
          count(*) FILTER (WHERE submissions.status = 'pending')::text AS total_pending,
          count(*) FILTER (WHERE submissions.created_at >= ${twentyFourHoursAgo})::text AS recent_submissions_24h,
          count(DISTINCT submissions.user_id) FILTER (WHERE submissions.created_at >= ${twentyFourHoursAgo})::text AS active_users_24h
        FROM ${unifiedSubmissionSources}
      `);

      const row = executeRow(result);
      const totalUsers = Number(row?.total_users ?? 0);
      const totalProblems = Number(row?.total_problems ?? 0);
      const totalTags = Number(row?.total_tags ?? 0);
      const totalSubmissions = Number(row?.total_submissions ?? 0);
      const totalAccepted = Number(row?.total_accepted ?? 0);
      const totalJudged = Number(row?.total_judged ?? 0);
      const totalPending = Number(row?.total_pending ?? 0);
      const recentSubmissions24h = Number(row?.recent_submissions_24h ?? 0);
      const activeUsers24h = Number(row?.active_users_24h ?? 0);
      const acceptanceRate = totalJudged > 0
        ? Math.round((totalAccepted / totalJudged) * 1000) / 1000
        : 0;

      return {
        total_users: totalUsers,
        total_problems: totalProblems,
        total_submissions: totalSubmissions,
        valid_submissions: totalJudged,
        total_tags: totalTags,
        total_accepted: totalAccepted,
        total_pending: totalPending,
        acceptance_rate: acceptanceRate,
        recent_submissions_24h: recentSubmissions24h,
        active_users_24h: activeUsers24h,
      };
    },
  });
}

/** 测试用：清空仪表盘缓存。 */
export function _resetDashboardCacheForTest(): void {
  _resetReadCacheForTest();
}
