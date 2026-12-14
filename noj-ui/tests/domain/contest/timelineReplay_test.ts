// deno-lint-ignore no-import-prefix
import { assertEquals } from 'jsr:@std/assert@^1';
import type { ContestTimelineResponse } from '../../../utils/generated/api-contracts.ts';
import {
  computeRankDelta,
  computeReplayStandings,
  formatElapsedClock,
} from '../../../utils/domain/contest/timelineReplay.ts';

Deno.test('timelineReplay: formatElapsedClock 格式化相对赛时', () => {
  assertEquals(formatElapsedClock(0), '+00:00:00');
  assertEquals(formatElapsedClock(-5000), '+00:00:00');
  assertEquals(formatElapsedClock(3_661_000), '+01:01:01');
});

Deno.test('timelineReplay: Kaggle 逐事件回放排名与名次变化', () => {
  const timeline: ContestTimelineResponse = {
    contest_id: 'c1',
    type: 'kaggle',
    start_time: '2026-01-01T00:00:00.000Z',
    end_time: '2026-01-01T03:00:00.000Z',
    penalty_minutes: 20,
    total_events: 3,
    truncated: false,
    problems: [
      { id: 'p1', label: 'A', title: 'Alpha', kind: 'ai', max_score: 10000 },
    ],
    participants: [
      { user_id: 'u1', username: 'alice' },
      { user_id: 'u2', username: 'bob' },
    ],
    events: [
      {
        receipt_sequence: '1',
        submission_id: 's1',
        user_id: 'u1',
        username: 'alice',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:10:00.000Z',
        elapsed_ms: 600_000,
        state: 'graded',
        score: 6000,
        raw_score: 6000,
        accepted: false,
        verdict: 'PA',
        is_improvement: true,
      },
      {
        receipt_sequence: '2',
        submission_id: 's2',
        user_id: 'u2',
        username: 'bob',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:20:00.000Z',
        elapsed_ms: 1_200_000,
        state: 'graded',
        score: 9000,
        raw_score: 9000,
        accepted: false,
        verdict: 'PA',
        is_improvement: true,
      },
      {
        receipt_sequence: '3',
        submission_id: 's3',
        user_id: 'u1',
        username: 'alice',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:30:00.000Z',
        elapsed_ms: 1_800_000,
        state: 'graded',
        score: 5000,
        raw_score: 5000,
        accepted: false,
        verdict: 'PA',
        is_improvement: false,
      },
    ],
  };

  const step1 = computeReplayStandings(timeline, 1);
  assertEquals(step1.map((r) => [r.username, r.rank, r.total_score]), [
    ['alice', 1, 6000],
    ['bob', 2, 0],
  ]);

  const step2 = computeReplayStandings(timeline, 2);
  assertEquals(step2.map((r) => [r.username, r.rank, r.total_score]), [
    ['bob', 1, 9000],
    ['alice', 2, 6000],
  ]);

  const delta = computeRankDelta(step2, step1);
  assertEquals(delta.get('u2'), 1);
  assertEquals(delta.get('u1'), -1);

  // 第 3 条提交分数更低，Kaggle 保持历史最高分 6000
  const step3 = computeReplayStandings(timeline, 3);
  assertEquals(step3[1]!.total_score, 6000);
});

Deno.test('timelineReplay: ACM 罚时忽略 CE 并按首次 AC 计算', () => {
  const timeline: ContestTimelineResponse = {
    contest_id: 'c-acm',
    type: 'acm',
    start_time: '2026-01-01T00:00:00.000Z',
    end_time: '2026-01-01T02:00:00.000Z',
    penalty_minutes: 20,
    total_events: 3,
    truncated: false,
    problems: [
      { id: 'p1', label: 'A', title: 'A', kind: 'oi', max_score: 10000 },
    ],
    participants: [{ user_id: 'u1', username: 'alice' }],
    events: [
      {
        receipt_sequence: '1',
        submission_id: 's1',
        user_id: 'u1',
        username: 'alice',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:05:00.000Z',
        elapsed_ms: 300_000,
        state: 'graded',
        score: 0,
        raw_score: 0,
        accepted: false,
        verdict: 'CE',
        is_improvement: false,
      },
      {
        receipt_sequence: '2',
        submission_id: 's2',
        user_id: 'u1',
        username: 'alice',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:10:00.000Z',
        elapsed_ms: 600_000,
        state: 'graded',
        score: 0,
        raw_score: 0,
        accepted: false,
        verdict: 'WA',
        is_improvement: false,
      },
      {
        receipt_sequence: '3',
        submission_id: 's3',
        user_id: 'u1',
        username: 'alice',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:30:00.000Z',
        elapsed_ms: 1_800_000,
        state: 'graded',
        score: 10000,
        raw_score: 10000,
        accepted: true,
        verdict: 'AC',
        is_improvement: true,
      },
    ],
  };

  const end = computeReplayStandings(timeline, 3);
  assertEquals(end[0]!.solved, 1);
  // 30 min + 1 WA * 20 min = 50 min（CE 不计罚时）
  assertEquals(end[0]!.penalty_ms, 50 * 60_000);
});

Deno.test('timelineReplay: Kaggle 加权四舍五入相同时按原始分刷新决定平分名次', () => {
  const timeline: ContestTimelineResponse = {
    contest_id: 'c-round',
    type: 'kaggle',
    start_time: '2026-01-01T00:00:00.000Z',
    end_time: '2026-01-01T03:00:00.000Z',
    penalty_minutes: 20,
    total_events: 3,
    truncated: false,
    problems: [
      { id: 'p1', label: 'A', title: 'Weighted', kind: 'ai', max_score: 5000 },
    ],
    participants: [
      { user_id: 'u1', username: 'alice' },
      { user_id: 'u2', username: 'bob' },
    ],
    events: [
      {
        receipt_sequence: '1',
        submission_id: 's1',
        user_id: 'u1',
        username: 'alice',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:01:00.000Z',
        elapsed_ms: 60_000,
        state: 'graded',
        score: 2501,
        raw_score: 5001,
        accepted: false,
        verdict: 'PA',
        is_improvement: true,
      },
      {
        receipt_sequence: '2',
        submission_id: 's2',
        user_id: 'u2',
        username: 'bob',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:02:00.000Z',
        elapsed_ms: 120_000,
        state: 'graded',
        score: 2501,
        raw_score: 5001,
        accepted: false,
        verdict: 'PA',
        is_improvement: true,
      },
      {
        receipt_sequence: '3',
        submission_id: 's3',
        user_id: 'u1',
        username: 'alice',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:03:00.000Z',
        elapsed_ms: 180_000,
        state: 'graded',
        score: 2501,
        raw_score: 5002,
        accepted: false,
        verdict: 'PA',
        is_improvement: true,
      },
    ],
  };

  // 第 3 条提交原始分 5002 > 5001 刷新了 alice 的 last_improvement_at（00:03），
  // 尽管加权总分与 bob 同为 2501，bob 最后刷新更早（00:02），应排第 1。
  const end = computeReplayStandings(timeline, 3);
  assertEquals(end.map((r) => [r.username, r.rank, r.total_score, r.last_improvement_at]), [
    ['bob', 1, 2501, '2026-01-01T00:02:00.000Z'],
    ['alice', 2, 2501, '2026-01-01T00:03:00.000Z'],
  ]);
});

Deno.test('timelineReplay: Kaggle 同为 0 分时已提交者排在未提交者之前（NULLS LAST）', () => {
  const timeline: ContestTimelineResponse = {
    contest_id: 'c-kaggle-nulls-last',
    type: 'kaggle',
    start_time: '2026-01-01T00:00:00.000Z',
    end_time: '2026-01-01T02:00:00.000Z',
    penalty_minutes: 20,
    total_events: 1,
    truncated: false,
    problems: [{ id: 'p1', label: 'A', title: 'A', kind: 'oi', max_score: 10000 }],
    participants: [
      { user_id: 'u1', username: 'alice' },
      { user_id: 'u2', username: 'bob' },
    ],
    events: [
      {
        receipt_sequence: '1',
        submission_id: 's1',
        user_id: 'u1',
        username: 'alice',
        problem_id: 'p1',
        problem_label: 'A',
        received_at: '2026-01-01T00:05:00.000Z',
        elapsed_ms: 300_000,
        state: 'graded',
        score: 0,
        raw_score: 0,
        accepted: false,
        verdict: 'WA',
        is_improvement: true,
      },
    ],
  };

  const rows = computeReplayStandings(timeline, 1);
  assertEquals(rows.map((r) => [r.username, r.rank, r.last_improvement_at]), [
    ['alice', 1, '2026-01-01T00:05:00.000Z'],
    ['bob', 2, null],
  ]);
});
