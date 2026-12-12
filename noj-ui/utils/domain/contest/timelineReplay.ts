import type { ContestTimelineEvent, ContestTimelineResponse } from '../../generated/api-contracts.ts';

export interface ReplayProblemCell {
  problem_id: string;
  label: string;
  score: number | null;
  accepted: boolean;
  pending: boolean;
  attempts: number;
  penalty_ms: number;
  last_event_seq: string | null;
}

export interface ReplayStandingRow {
  rank: number;
  user_id: string;
  username: string;
  total_score: number;
  solved: number;
  penalty_ms: number;
  pending: boolean;
  last_improvement_at: string | null;
  cells: ReplayProblemCell[];
}

/** 将相对开赛毫秒偏移格式化为 `+HH:MM:SS`。 */
export function formatElapsedClock(elapsedMs: number): string {
  const safe = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `+${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/**
 * 纯函数确定性回放：给定赛后时间轴与已回放事件条数 `eventCount`（0..events.length），
 * 计算截止该 `receipt_sequence` 的完整实时榜单（与后端 `scoreContest` 五赛制语义对齐）。
 */
export function computeReplayStandings(
  timeline: ContestTimelineResponse,
  eventCount: number,
): ReplayStandingRow[] {
  const clamped = Math.max(0, Math.min(eventCount, timeline.events.length));
  const slice = timeline.events.slice(0, clamped);

  const byUserProblem = new Map<string, Map<string, ContestTimelineEvent[]>>();
  for (const event of slice) {
    let userMap = byUserProblem.get(event.user_id);
    if (!userMap) {
      userMap = new Map();
      byUserProblem.set(event.user_id, userMap);
    }
    const list = userMap.get(event.problem_id) ?? [];
    list.push(event);
    userMap.set(event.problem_id, list);
  }

  const rows: ReplayStandingRow[] = timeline.participants.map((participant) => {
    let lastImprovement: string | null = null;
    const cells: ReplayProblemCell[] = timeline.problems.map((problem) => {
      const candidates = byUserProblem.get(participant.user_id)?.get(problem.id) ?? [];
      const empty: ReplayProblemCell = {
        problem_id: problem.id,
        label: problem.label,
        score: null,
        accepted: false,
        pending: false,
        attempts: candidates.length,
        penalty_ms: 0,
        last_event_seq: candidates.length ? candidates[candidates.length - 1]!.receipt_sequence : null,
      };
      if (!candidates.length) return empty;

      if (timeline.type === 'acm') {
        const acIndex = candidates.findIndex((item) => item.state === 'graded' && item.accepted);
        const before = acIndex < 0 ? candidates : candidates.slice(0, acIndex);
        const pending = before.some((item) => item.state !== 'graded');
        const failures = before.filter(
          (item) =>
            item.state === 'graded' && !item.accepted &&
            item.verdict !== 'CE' && item.verdict !== 'CompileError' && item.verdict !== 'CompilationError',
        ).length;
        if (acIndex < 0) {
          return { ...empty, pending };
        }
        const accepted = candidates[acIndex]!;
        return {
          ...empty,
          score: problem.max_score,
          accepted: true,
          pending,
          penalty_ms: accepted.elapsed_ms + failures * timeline.penalty_minutes * 60_000,
          last_event_seq: accepted.receipt_sequence,
        };
      }

      if (timeline.type === 'kaggle') {
        const graded = candidates.filter((item) => item.state === 'graded' && item.score !== null);
        if (!graded.length) return { ...empty, pending: true };
        let chosen = graded[0]!;
        let bestRaw = -Infinity;
        for (const candidate of graded) {
          // 与主计分引擎 `scoreContest` 对齐：按加权四舍五入前的原始分判定刷新与平分时间。
          const selectionScore = candidate.raw_score ?? candidate.score!;
          if (selectionScore > bestRaw) {
            bestRaw = selectionScore;
            chosen = candidate;
            if (lastImprovement === null || candidate.received_at > lastImprovement) {
              lastImprovement = candidate.received_at;
            }
          }
        }
        return {
          ...empty,
          score: chosen.score,
          accepted: chosen.accepted,
          pending: candidates.some((item) => item.state !== 'graded'),
          last_event_seq: chosen.receipt_sequence,
        };
      }

      // OI / IOI / IOI_STRICT：取最后一次提交
      const latest = candidates[candidates.length - 1]!;
      if (latest.state !== 'graded') {
        return { ...empty, pending: true, last_event_seq: latest.receipt_sequence };
      }
      return {
        ...empty,
        score: latest.score,
        accepted: latest.accepted,
        pending: false,
        last_event_seq: latest.receipt_sequence,
      };
    });

    return {
      rank: 0,
      user_id: participant.user_id,
      username: participant.username,
      total_score: cells.reduce((sum, cell) => sum + (cell.score ?? 0), 0),
      solved: cells.filter((cell) => cell.accepted).length,
      penalty_ms: cells.reduce((sum, cell) => sum + cell.penalty_ms, 0),
      pending: cells.some((cell) => cell.pending),
      last_improvement_at: lastImprovement,
      cells,
    };
  });

  const compare = (a: ReplayStandingRow, b: ReplayStandingRow) => {
    if (timeline.type === 'acm') {
      return b.solved - a.solved || a.penalty_ms - b.penalty_ms;
    }
    const diff = b.total_score - a.total_score;
    if (diff || timeline.type !== 'kaggle') return diff;
    if (a.last_improvement_at === b.last_improvement_at) return 0;
    if (a.last_improvement_at === null) return 1;
    if (b.last_improvement_at === null) return -1;
    return a.last_improvement_at.localeCompare(b.last_improvement_at);
  };

  rows.sort((a, b) => compare(a, b) || a.user_id.localeCompare(b.user_id));
  for (let i = 0; i < rows.length; i++) {
    rows[i]!.rank = i > 0 && compare(rows[i - 1]!, rows[i]!) === 0 ? rows[i - 1]!.rank : i + 1;
  }
  return rows;
}

/** 计算当前回放榜单相对上一步的名次变化（正数=名次上升，负数=名次下降）。 */
export function computeRankDelta(
  current: readonly ReplayStandingRow[],
  previous: readonly ReplayStandingRow[],
): Map<string, number> {
  const prevRank = new Map(previous.map((row) => [row.user_id, row.rank]));
  const delta = new Map<string, number>();
  for (const row of current) {
    const prev = prevRank.get(row.user_id);
    if (prev !== undefined) {
      delta.set(row.user_id, prev - row.rank);
    }
  }
  return delta;
}
