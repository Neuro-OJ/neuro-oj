import { eq, sql } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import { unwrapRows } from "../../shared/base/sql-rows.ts";
import {
  contestParticipants,
  contestProblems,
  problems,
  problemVersions,
  users,
} from "../../shared/db/schema.ts";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import { loadDomainProblemProtection } from "../../modules/access/index.ts";
import {
  computeContestStatus,
  type ContestType,
  getLatestContestRankingSnapshot,
  loadDomainContest,
} from "../../modules/contests/index.ts";
import {
  buildContestTimeline,
  normalizeTimelineProblemKind,
  parseTimelineLimit,
} from "./replay.ts";
import type {
  ContestTimelineParticipant,
  ContestTimelineProblem,
  ContestTimelineResponse,
  RawContestTimelineSubmission,
} from "./types.ts";

export interface ContestReplayServiceDeps {
  loadContest?: typeof loadDomainContest;
  getLatestSnapshot?: (
    contestId: string,
  ) => Promise<
    | Awaited<ReturnType<typeof getLatestContestRankingSnapshot>>
    | null
    | undefined
  >;
  loadProtection?: (
    domainId: string,
    problemIds: string[],
  ) => ReturnType<typeof loadDomainProblemProtection>;
  loadDataset?: (
    contestId: string,
    startTime: string,
    endTime: string,
    limit?: number,
  ) => Promise<{
    problems: ContestTimelineProblem[];
    participants: ContestTimelineParticipant[];
    submissions: RawContestTimelineSubmission[];
    totalEvents?: number;
  }>;
}

function readPenaltyMinutes(config: unknown): number {
  if (typeof config === "object" && config !== null) {
    const raw = (config as Record<string, unknown>).penalty_minutes;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      return raw;
    }
  }
  return 20;
}

async function defaultLoadDataset(
  contestId: string,
  startTime: string,
  endTime: string,
  limit = 2000,
): Promise<{
  problems: ContestTimelineProblem[];
  participants: ContestTimelineParticipant[];
  submissions: RawContestTimelineSubmission[];
  totalEvents: number;
}> {
  const db = getDb();
  const [participantRows, problemRows, rawSubmissions] = await Promise.all([
    db.select({
      user_id: users.id,
      username: users.username,
    })
      .from(contestParticipants)
      .innerJoin(users, eq(users.id, contestParticipants.user_id))
      .where(eq(contestParticipants.contest_id, contestId)),
    db.select({
      id: contestProblems.problem_id,
      label: contestProblems.label,
      title: problems.title,
      kind: sql<string>`${problemVersions.content}->>'kind'`,
      max_score: contestProblems.score,
    })
      .from(contestProblems)
      .innerJoin(problems, eq(problems.id, contestProblems.problem_id))
      .innerJoin(
        problemVersions,
        eq(problemVersions.id, contestProblems.pinned_version_id),
      )
      .where(eq(contestProblems.contest_id, contestId))
      .orderBy(contestProblems.sort_order),
    db.execute(sql`
      WITH combined AS (
        SELECT s.id, s.user_id, s.problem_id, s.created_at AS received_at,
          s.receipt_sequence,
          CASE WHEN formal.id IS NOT NULL THEN 'graded'
            WHEN latest.result_kind = 'platform_error' OR latest.state = 'error' THEN 'platform_error'
            ELSE 'pending' END AS state,
          formal.score AS raw_score,
          coalesce(formal.accepted, false) AS accepted,
          coalesce(formal.details->'oi'->>'verdict', formal.result_status) AS verdict
        FROM submissions s
        INNER JOIN contest_participants cp
          ON cp.contest_id = s.contest_id AND cp.user_id = s.user_id
        INNER JOIN contest_problems cpr
          ON cpr.contest_id = s.contest_id AND cpr.problem_id = s.problem_id
        LEFT JOIN evaluation_attempts formal ON formal.id = s.contest_effective_attempt_id
        LEFT JOIN evaluation_attempts latest ON latest.id = coalesce(s.active_attempt_id, s.latest_attempt_id)
        WHERE s.contest_id = ${contestId}
          AND s.created_at >= ${startTime}
          AND s.created_at <= ${endTime}
        UNION ALL
        SELECT s.id, s.user_id, s.paper_id AS problem_id, s.created_at AS received_at,
          s.receipt_sequence,
          CASE WHEN formal.id IS NOT NULL THEN 'graded'
            WHEN latest.result_kind = 'platform_error' OR latest.state = 'error' THEN 'platform_error'
            ELSE 'pending' END AS state,
          formal.score AS raw_score,
          coalesce(formal.accepted, false) AS accepted,
          formal.result_status AS verdict
        FROM objective_submissions s
        INNER JOIN contest_participants cp
          ON cp.contest_id = s.contest_id AND cp.user_id = s.user_id
        INNER JOIN contest_problems cpr
          ON cpr.contest_id = s.contest_id AND cpr.problem_id = s.paper_id
        LEFT JOIN evaluation_attempts formal ON formal.id = s.contest_effective_attempt_id
        LEFT JOIN evaluation_attempts latest ON latest.id = coalesce(s.active_attempt_id, s.latest_attempt_id)
        WHERE s.contest_id = ${contestId}
          AND s.created_at >= ${startTime}
          AND s.created_at <= ${endTime}
      )
      SELECT id, user_id, problem_id, received_at,
        receipt_sequence::text AS receipt_sequence,
        state, raw_score, accepted, verdict,
        count(*) OVER()::int AS total_events
      FROM combined
      ORDER BY combined.receipt_sequence ASC, combined.id ASC
      LIMIT ${limit}
    `),
  ]);

  const rawRows = unwrapRows<Record<string, unknown>>(
    rawSubmissions as never,
  );
  const totalEvents = rawRows.length > 0
    ? Number(rawRows[0].total_events ?? rawRows.length)
    : 0;
  const submissions = rawRows.map((row): RawContestTimelineSubmission => ({
    id: String(row.id),
    user_id: String(row.user_id),
    problem_id: String(row.problem_id),
    received_at: String(row.received_at),
    receipt_sequence: String(row.receipt_sequence),
    state: row.state === "graded"
      ? "graded"
      : row.state === "platform_error"
      ? "platform_error"
      : "pending",
    raw_score: row.raw_score === null || row.raw_score === undefined
      ? null
      : Number(row.raw_score),
    accepted: Boolean(row.accepted),
    verdict: row.verdict === null || row.verdict === undefined
      ? null
      : String(row.verdict),
  }));

  return {
    participants: participantRows,
    problems: problemRows.map((item) => ({
      id: item.id,
      label: item.label,
      title: item.title,
      kind: normalizeTimelineProblemKind(item.kind),
      max_score: item.max_score,
    })),
    submissions,
    totalEvents,
  };
}

/**
 * 读取赛后提交时间轴。
 *
 * 门控：
 * 1. 比赛必须已结束（赛前/赛中返回 409，防止借时间轴绕过封榜或窥探他人提交）；
 * 2. 遵循比赛 `ranking_visibility`（hidden→404，participants→403）；
 * 3. 非组织者须等待正式成绩快照发布后才可读取（未发布返回 409，与 `getContestRankingView` 结算门控对齐）；
 * 4. 若非组织者且赛题仍受其他未结束比赛保护，返回 403 `CONTEST_PROBLEM_RESTRICTED`。
 */
export async function getDomainContestTimeline(
  slug: string,
  reference: string,
  actorId: string | null,
  options: { limit?: string } = {},
  deps: ContestReplayServiceDeps = {},
): Promise<ContestTimelineResponse> {
  const limit = parseTimelineLimit(options.limit);
  const loadContest = deps.loadContest ?? loadDomainContest;
  const access = await loadContest(slug, reference, actorId);

  const status = computeContestStatus(
    access.contest.start_time,
    access.contest.end_time,
  );
  if (status !== "ended") {
    throw new ConflictError(
      "比赛结束后才可查看赛后提交时间轴",
      "CONTEST_NOT_ENDED",
    );
  }
  if (!access.organizer && access.contest.ranking_visibility === "hidden") {
    throw new NotFoundError("竞赛排名不可见");
  }
  if (
    !access.organizer && access.contest.ranking_visibility === "participants" &&
    !access.registered
  ) {
    throw new ForbiddenError("仅参赛者可查看赛后提交时间轴");
  }
  if (!access.organizer) {
    const getLatestSnapshot = deps.getLatestSnapshot ??
      getLatestContestRankingSnapshot;
    const published = await getLatestSnapshot(access.contest.id);
    if (!published) {
      throw new ConflictError(
        "正式成绩尚未发布，暂不可查看赛后提交时间轴",
        "CONTEST_RESULTS_UNPUBLISHED",
      );
    }
  }

  const loadDataset = deps.loadDataset ?? defaultLoadDataset;
  const dataset = await loadDataset(
    access.contest.id,
    access.contest.start_time,
    access.contest.end_time,
    limit,
  );

  if (!access.organizer && dataset.problems.length > 0) {
    const loadProtection = deps.loadProtection ??
      ((domainId: string, problemIds: string[]) =>
        loadDomainProblemProtection(domainId, problemIds, getDb()));
    const protection = await loadProtection(
      access.domain.id,
      dataset.problems.map((item) => item.id),
    );
    const protectedContests = [
      ...new Map(
        [...protection.values()].flat().map((ref) => [ref.contestId, ref]),
      ).values(),
    ];
    if (protectedContests.length > 0) {
      throw new ForbiddenError(
        "赛题仍受其他比赛保护",
        "CONTEST_PROBLEM_RESTRICTED",
        { contests: protectedContests },
      );
    }
  }

  return buildContestTimeline({
    contest_id: access.contest.id,
    type: access.contest.type as ContestType,
    start_time: access.contest.start_time,
    end_time: access.contest.end_time,
    penalty_minutes: readPenaltyMinutes(access.contest.config),
    problems: dataset.problems,
    participants: dataset.participants,
    submissions: dataset.submissions,
    limit,
    total_events: dataset.totalEvents,
  });
}
