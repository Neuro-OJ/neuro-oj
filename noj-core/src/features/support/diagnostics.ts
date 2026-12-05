/**
 * 用户只读自诊断器与所属团队列表加载器。
 *
 * 严格零信任约束：
 * - 全部查询在服务端强绑定当前认证用户的 `userId`（LLM 不可指定或覆盖）；
 * - BYOK 仅暴露 host、模型名与启停状态，绝不暴露 API Key；
 * - 保密竞赛静默期（`contestRestricted = true`）自动屏蔽近期提交明细，防止泄露测试信息。
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import type { DbRoot } from "../../shared/db/executor.ts";
import {
  contestParticipants,
  contests,
  domainMemberships,
  domains,
  submissions,
  userBans,
} from "../../shared/db/schema.ts";
import { DEFAULT_DOMAIN_ID } from "../../shared/workspace/types.ts";
import { getNotificationUnreadCount } from "../../modules/communication/index.ts";
import { readByok } from "../byok/index.ts";
import { getTodayCheckIn } from "../checkin/index.ts";
import { isActorSilencedByRunningContest } from "../contest-community-silence/index.ts";

const CONTEST_TIME_ISO_REGEX_SQL =
  "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";

function runningContestWindowSql() {
  return sql`CASE
    WHEN ${contests.start_time} ~ ${CONTEST_TIME_ISO_REGEX_SQL}
     AND ${contests.end_time} ~ ${CONTEST_TIME_ISO_REGEX_SQL}
     AND pg_input_is_valid(${contests.start_time}, 'timestamptz')
     AND pg_input_is_valid(${contests.end_time}, 'timestamptz')
    THEN ${contests.start_time}::timestamptz <= now()
     AND ${contests.end_time}::timestamptz > now()
    ELSE true
  END`;
}

/**
 * 判定用户在客服侧是否应进入保密竞赛受限模式（独立于工单归属域）：
 * 1. 当前访问域命中 `isActorSilencedByRunningContest`；
 * 2. 或该用户在任意域存在正在进行中的保密竞赛参赛记录（`contest_participants`），
 *    或所属活跃团队域存在进行中的 `domain_all` 保密赛，防止切回主站/其他域绕过竞赛策略。
 */
export async function isSupportUserContestRestricted(input: {
  userId?: string | null;
  domainId?: string;
  db?: DbRoot;
}): Promise<boolean> {
  const db = input.db ?? getDb();
  const inCurrentDomain = await isActorSilencedByRunningContest(
    input.domainId,
    db,
    input.userId ?? null,
  ).catch(() => false);
  if (inCurrentDomain) return true;
  if (!input.userId) return false;

  const modeExpr =
    sql`COALESCE(${contests.config}->>'community_silence_mode', 'domain_all')`;
  const rows = await db
    .select({ id: contests.id })
    .from(contests)
    .where(and(
      eq(contests.secrecy_enabled, true),
      runningContestWindowSql(),
      sql`${modeExpr} <> 'none'`,
      sql`(
        EXISTS (
          SELECT 1 FROM ${contestParticipants} cp
          WHERE cp.contest_id = ${contests.id} AND cp.user_id = ${input.userId}
        )
        OR (
          ${modeExpr} = 'domain_all'
          AND EXISTS (
            SELECT 1 FROM ${domainMemberships} dm
            WHERE dm.domain_id = COALESCE(${contests.domain_id}, ${DEFAULT_DOMAIN_ID})
              AND dm.user_id = ${input.userId}
              AND dm.status = 'active'
          )
        )
      )`,
    ))
    .limit(1)
    .catch(() => []);

  return rows.length > 0;
}

export interface SupportTeamOption {
  id: string;
  slug: string;
  name: string;
  preset: string;
  role: string;
}

export interface SupportReadOnlyDiagnostics {
  today_checked_in: boolean;
  unread_notifications: number;
  byok: {
    feature_enabled: boolean;
    configured: boolean;
    provider_enabled?: boolean;
    model?: string;
    host?: string;
  };
  active_ban: {
    scope: string;
    reason: string;
    until: string | null;
  } | null;
  teams: SupportTeamOption[];
  recent_submissions: {
    id: string;
    problem_id: string;
    status: string;
    language: string;
    created_at: string;
  }[];
}

function safeHost(rawUrl: string | undefined | null): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).host;
  } catch {
    return undefined;
  }
}

/** 查询当前用户已加入的活跃团队/工作空间（不含默认全站域），用于向指定团队发工单。 */
export async function listUserSupportTeams(
  userId: string,
  db: DbRoot = getDb(),
): Promise<SupportTeamOption[]> {
  const rows = await db
    .select({
      id: domains.id,
      slug: domains.slug,
      name: domains.name,
      preset: domains.preset,
      role: domainMemberships.role,
    })
    .from(domainMemberships)
    .innerJoin(domains, eq(domainMemberships.domain_id, domains.id))
    .where(
      and(
        eq(domainMemberships.user_id, userId),
        eq(domainMemberships.status, "active"),
        eq(domains.status, "active"),
      ),
    );

  return rows
    .filter((row) => row.id !== DEFAULT_DOMAIN_ID)
    .map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      preset: row.preset,
      role: row.role,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 采集当前用户本人的只读自诊断快照（任一子项异常均安全回退，绝不阻塞客服对话）。 */
export async function collectUserReadOnlyDiagnostics(input: {
  userId: string;
  contestRestricted: boolean;
  db?: DbRoot;
}): Promise<SupportReadOnlyDiagnostics> {
  const db = input.db ?? getDb();

  const [
    todayCheckin,
    unreadCount,
    byokState,
    teams,
    activeBanRow,
    recentSubs,
  ] = await Promise.all([
    getTodayCheckIn(input.userId).catch(() => null),
    getNotificationUnreadCount(input.userId).catch(() => 0),
    readByok(input.userId).catch(() => null),
    listUserSupportTeams(input.userId, db).catch(() => []),
    db
      .select({
        scope: userBans.scope,
        reason: userBans.reason,
        banned_until: userBans.banned_until,
      })
      .from(userBans)
      .where(
        and(
          eq(userBans.user_id, input.userId),
          isNull(userBans.unbanned_at),
        ),
      )
      .orderBy(desc(userBans.banned_at))
      .limit(1)
      .then((rows) => rows[0] ?? null)
      .catch(() => null),
    input.contestRestricted ? Promise.resolve([]) : db
      .select({
        id: submissions.id,
        problem_id: submissions.problem_id,
        status: submissions.status,
        language: submissions.language,
        created_at: submissions.created_at,
      })
      .from(submissions)
      .where(eq(submissions.user_id, input.userId))
      .orderBy(desc(submissions.created_at))
      .limit(5)
      .catch(() => []),
  ]);

  const activeBanStillValid = activeBanRow &&
      (!activeBanRow.banned_until ||
        Date.parse(activeBanRow.banned_until) > Date.now())
    ? {
      scope: activeBanRow.scope,
      reason: activeBanRow.reason,
      until: activeBanRow.banned_until,
    }
    : null;

  return {
    today_checked_in: Boolean(todayCheckin?.checked_in),
    unread_notifications: Number(unreadCount ?? 0),
    byok: {
      feature_enabled: Boolean(byokState?.enabled),
      configured: Boolean(byokState?.provider),
      ...(byokState?.provider
        ? {
          provider_enabled: byokState.provider.enabled,
          model: byokState.provider.model,
          host: safeHost(byokState.provider.base_url),
        }
        : {}),
    },
    active_ban: activeBanStillValid,
    teams,
    recent_submissions: recentSubs.map((s) => ({
      id: s.id,
      problem_id: s.problem_id,
      status: String(s.status),
      language: s.language,
      created_at: s.created_at,
    })),
  };
}
