import { BadRequestError } from "../../shared/base/errors.ts";
import type {
  ContestReplayContestType,
  ContestTimelineEvent,
  ContestTimelineParticipant,
  ContestTimelineProblem,
  ContestTimelineProblemKind,
  ContestTimelineResponse,
  RawContestTimelineSubmission,
} from "./types.ts";

/** 赛后提交时间轴默认返回事件上限。 */
export const DEFAULT_TIMELINE_LIMIT = 2000;

/** 赛后提交时间轴允许的最大事件上限。 */
export const MAX_TIMELINE_LIMIT = 5000;

/** 解析时间轴 query 中的 `limit` 参数，缺省取默认值。 */
export function parseTimelineLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_TIMELINE_LIMIT;
  if (!/^[1-9][0-9]*$/.test(raw.trim())) {
    throw new BadRequestError("limit 必须是正整数");
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMELINE_LIMIT) {
    throw new BadRequestError(
      `limit 必须在 1 到 ${MAX_TIMELINE_LIMIT} 之间`,
    );
  }
  return value;
}

/** 将题包 `kind` 归并到竞赛计分大类。 */
export function normalizeTimelineProblemKind(
  rawKind: string | null | undefined,
): ContestTimelineProblemKind {
  if (rawKind === "oi") return "oi";
  if (rawKind === "objective") return "objective";
  return "ai";
}

/**
 * 与竞赛主计分引擎一致的单题权重换算：客观题不换算，其余按整数四舍五入。
 */
export function weightedTimelineScore(
  rawScore: number,
  problem: Pick<ContestTimelineProblem, "kind" | "max_score">,
): number {
  if (problem.kind === "objective") return rawScore;
  return Number(
    (BigInt(rawScore) * BigInt(problem.max_score) + 5000n) / 10000n,
  );
}

function compareReceiptSequence(
  a: Pick<RawContestTimelineSubmission, "receipt_sequence" | "id">,
  b: Pick<RawContestTimelineSubmission, "receipt_sequence" | "id">,
): number {
  const first = BigInt(a.receipt_sequence);
  const second = BigInt(b.receipt_sequence);
  if (first < second) return -1;
  if (first > second) return 1;
  return a.id.localeCompare(b.id);
}

/**
 * 纯函数构建赛后提交时间轴：
 * 1. 仅纳入 `[start_time, end_time]` 窗内、属于本场参赛者与赛题的提交；
 * 2. 严格按 `BigInt(receipt_sequence)` 升序（同序按 `submission_id` 升序）排列；
 * 3. 按赛制标注每条提交是否刷新该选手该题有效成绩（`is_improvement`）；
 * 4. 按 `limit` 截断并给出 `total_events` 与 `truncated`。
 */
export function buildContestTimeline(input: {
  contest_id: string;
  type: ContestReplayContestType;
  start_time: string;
  end_time: string;
  penalty_minutes: number;
  problems: readonly ContestTimelineProblem[];
  participants: readonly ContestTimelineParticipant[];
  submissions: readonly RawContestTimelineSubmission[];
  limit?: number;
  /** SQL 层下推 LIMIT 时透传的原始事件总数；缺省取过滤后的 submissions.length。 */
  total_events?: number;
}): ContestTimelineResponse {
  const startMs = Date.parse(input.start_time);
  const endMs = Date.parse(input.end_time);
  const limit = input.limit ?? DEFAULT_TIMELINE_LIMIT;

  const problemMap = new Map(input.problems.map((item) => [item.id, item]));
  const participantMap = new Map(
    input.participants.map((item) => [item.user_id, item]),
  );

  const valid = input.submissions
    .filter((sub) => {
      if (!problemMap.has(sub.problem_id)) return false;
      if (!participantMap.has(sub.user_id)) return false;
      const receivedMs = Date.parse(sub.received_at);
      return Number.isFinite(receivedMs) && receivedMs >= startMs &&
        receivedMs <= endMs;
    })
    .sort(compareReceiptSequence);

  // 跟踪每位选手在每道题上的状态以计算 is_improvement
  // Kaggle 与权威计分引擎 `scoreContest` 一致：在加权四舍五入前按原始分比较刷新。
  const acAchieved = new Set<string>();
  const bestRawScoreByKey = new Map<string, number>();
  const lastScoreByKey = new Map<string, number>();

  const events: ContestTimelineEvent[] = [];
  for (const sub of valid) {
    const problem = problemMap.get(sub.problem_id)!;
    const participant = participantMap.get(sub.user_id)!;
    const receivedMs = Date.parse(sub.received_at);
    const key = `${sub.user_id}\0${sub.problem_id}`;

    let score: number | null = null;
    const rawScore = sub.state === "graded" ? sub.raw_score : null;
    if (sub.state === "graded") {
      if (input.type === "acm") {
        score = sub.accepted ? problem.max_score : 0;
      } else if (sub.raw_score !== null) {
        score = weightedTimelineScore(sub.raw_score, problem);
      }
    }

    let isImprovement = false;
    if (sub.state === "graded") {
      if (input.type === "acm") {
        if (sub.accepted && !acAchieved.has(key)) {
          acAchieved.add(key);
          isImprovement = true;
        }
      } else if (input.type === "kaggle") {
        if (rawScore !== null) {
          const prev = bestRawScoreByKey.get(key);
          if (prev === undefined || rawScore > prev) {
            bestRawScoreByKey.set(key, rawScore);
            isImprovement = true;
          }
        }
      } else if (score !== null) {
        const prev = lastScoreByKey.get(key);
        if (prev === undefined || score !== prev) {
          isImprovement = true;
        }
        lastScoreByKey.set(key, score);
      }
    }

    if (events.length < limit) {
      events.push({
        receipt_sequence: sub.receipt_sequence,
        submission_id: sub.id,
        user_id: sub.user_id,
        username: participant.username,
        problem_id: sub.problem_id,
        problem_label: problem.label,
        received_at: sub.received_at,
        elapsed_ms: Math.max(0, receivedMs - startMs),
        state: sub.state,
        score,
        raw_score: rawScore,
        accepted: sub.state === "graded" ? sub.accepted : false,
        verdict: sub.verdict,
        is_improvement: isImprovement,
      });
    }
  }

  const totalEvents = input.total_events !== undefined
    ? Math.max(input.total_events, valid.length)
    : valid.length;
  return {
    contest_id: input.contest_id,
    type: input.type,
    start_time: input.start_time,
    end_time: input.end_time,
    penalty_minutes: input.penalty_minutes,
    total_events: totalEvents,
    truncated: totalEvents > limit,
    problems: [...input.problems],
    participants: [...input.participants],
    events,
  };
}
