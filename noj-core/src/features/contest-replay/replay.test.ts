import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { Hono } from "hono";
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import type { AuthEnv } from "../../modules/access/index.ts";
import {
  buildContestTimeline,
  type ContestReplayServiceDeps,
  createContestReplayRouter,
  DEFAULT_TIMELINE_LIMIT,
  getDomainContestTimeline,
  MAX_TIMELINE_LIMIT,
  normalizeTimelineProblemKind,
  parseTimelineLimit,
  weightedTimelineScore,
} from "./index.ts";

function makeContestAccess(options: {
  startTime?: string;
  endTime?: string;
  type?: "kaggle" | "oi" | "ioi" | "ioi_strict" | "acm";
  rankingVisibility?: "public" | "participants" | "hidden";
  organizer?: boolean;
  registered?: boolean;
  penaltyMinutes?: number;
} = {}) {
  return {
    domain: {
      id: "domain-1",
      slug: "main",
      name: "Main",
    },
    contest: {
      id: "contest-1",
      type: options.type ?? "kaggle",
      start_time: options.startTime ?? "2026-01-01T00:00:00.000Z",
      end_time: options.endTime ?? "2026-01-01T05:00:00.000Z",
      ranking_visibility: options.rankingVisibility ?? "public",
      config: options.penaltyMinutes !== undefined
        ? { penalty_minutes: options.penaltyMinutes }
        : {},
    },
    organizer: options.organizer ?? false,
    registered: options.registered ?? false,
  } as unknown as Awaited<
    ReturnType<NonNullable<ContestReplayServiceDeps["loadContest"]>>
  >;
}

Deno.test("contest-replay: parseTimelineLimit 参数校验与默认值", () => {
  assertEquals(parseTimelineLimit(undefined), DEFAULT_TIMELINE_LIMIT);
  assertEquals(parseTimelineLimit(""), DEFAULT_TIMELINE_LIMIT);
  assertEquals(parseTimelineLimit("100"), 100);
  assertEquals(
    parseTimelineLimit(String(MAX_TIMELINE_LIMIT)),
    MAX_TIMELINE_LIMIT,
  );

  for (
    const invalid of ["0", "-5", "abc", "12.3", String(MAX_TIMELINE_LIMIT + 1)]
  ) {
    let failed = false;
    try {
      parseTimelineLimit(invalid);
    } catch (error) {
      failed = error instanceof BadRequestError;
    }
    assertEquals(failed, true, `expected BadRequestError for ${invalid}`);
  }
});

Deno.test("contest-replay: normalizeTimelineProblemKind 与权重换算", () => {
  assertEquals(normalizeTimelineProblemKind("oi"), "oi");
  assertEquals(normalizeTimelineProblemKind("objective"), "objective");
  assertEquals(normalizeTimelineProblemKind("code"), "ai");
  assertEquals(normalizeTimelineProblemKind("llm"), "ai");
  assertEquals(normalizeTimelineProblemKind(null), "ai");

  // 客观题不按 10000 缩放
  assertEquals(
    weightedTimelineScore(8500, { kind: "objective", max_score: 5000 }),
    8500,
  );
  // AI/OI 按题目权重四舍五入（满分 10000 下得 7500，权重 20000 → 15000）
  assertEquals(
    weightedTimelineScore(7500, { kind: "ai", max_score: 20000 }),
    15000,
  );
  assertEquals(
    weightedTimelineScore(3333, { kind: "oi", max_score: 10000 }),
    3333,
  );
});

Deno.test("contest-replay: Kaggle 赛制按 BigInt receipt_sequence 排序并标注刷新成绩", () => {
  const result = buildContestTimeline({
    contest_id: "c1",
    type: "kaggle",
    start_time: "2026-01-01T00:00:00.000Z",
    end_time: "2026-01-01T03:00:00.000Z",
    penalty_minutes: 20,
    problems: [
      { id: "p1", label: "A", title: "Alpha", kind: "ai", max_score: 10000 },
      {
        id: "p2",
        label: "B",
        title: "Beta",
        kind: "objective",
        max_score: 5000,
      },
    ],
    participants: [
      { user_id: "u1", username: "alice" },
      { user_id: "u2", username: "bob" },
    ],
    submissions: [
      // 故意乱序且带 10 位 vs 2 位数字验证 BigInt 排序（字符串排序会把 "10" 排在 "2" 前面）
      {
        id: "s-late",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T01:00:00.000Z",
        receipt_sequence: "10",
        state: "graded",
        raw_score: 8000,
        accepted: false,
        verdict: "PA",
      },
      {
        id: "s-first",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T00:10:00.000Z",
        receipt_sequence: "2",
        state: "graded",
        raw_score: 5000,
        accepted: false,
        verdict: "PA",
      },
      {
        id: "s-same",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T00:20:00.000Z",
        receipt_sequence: "5",
        state: "graded",
        raw_score: 5000,
        accepted: false,
        verdict: "PA",
      },
      // 赛后提交（窗外）应被过滤
      {
        id: "s-after",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T03:00:01.000Z",
        receipt_sequence: "11",
        state: "graded",
        raw_score: 10000,
        accepted: true,
        verdict: "AC",
      },
      // 非参赛者提交应被过滤
      {
        id: "s-outsider",
        user_id: "u-ghost",
        problem_id: "p1",
        received_at: "2026-01-01T00:15:00.000Z",
        receipt_sequence: "3",
        state: "graded",
        raw_score: 9000,
        accepted: false,
        verdict: "PA",
      },
    ],
  });

  assertEquals(result.total_events, 3);
  assertEquals(result.truncated, false);
  assertEquals(
    result.events.map((e) => e.receipt_sequence),
    ["2", "5", "10"],
  );
  // 首次 5000 → true；第二次同分 5000 → false；第三次 8000 → true
  assertEquals(
    result.events.map((e) => e.is_improvement),
    [true, false, true],
  );
  assertEquals(result.events[0]!.elapsed_ms, 10 * 60_000);
  assertEquals(result.events[2]!.score, 8000);
});

Deno.test("contest-replay: ACM 仅首次 AC 标注 is_improvement 并支持 limit 截断", () => {
  const result = buildContestTimeline({
    contest_id: "c-acm",
    type: "acm",
    start_time: "2026-01-01T00:00:00.000Z",
    end_time: "2026-01-01T02:00:00.000Z",
    penalty_minutes: 20,
    problems: [
      { id: "p1", label: "A", title: "A", kind: "oi", max_score: 10000 },
    ],
    participants: [{ user_id: "u1", username: "alice" }],
    submissions: [
      {
        id: "s1",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T00:05:00.000Z",
        receipt_sequence: "1",
        state: "graded",
        raw_score: 0,
        accepted: false,
        verdict: "WA",
      },
      {
        id: "s2",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T00:15:00.000Z",
        receipt_sequence: "2",
        state: "graded",
        raw_score: 10000,
        accepted: true,
        verdict: "AC",
      },
      {
        id: "s3",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T00:25:00.000Z",
        receipt_sequence: "3",
        state: "graded",
        raw_score: 10000,
        accepted: true,
        verdict: "AC",
      },
    ],
    limit: 2,
  });

  assertEquals(result.total_events, 3);
  assertEquals(result.truncated, true);
  assertEquals(result.events.length, 2);
  assertEquals(result.events.map((e) => e.is_improvement), [false, true]);
  assertEquals(result.events[1]!.score, 10000);
});

Deno.test("contest-replay: 门控校验（未结束 409 / hidden 404 / participants 403 / 跨赛保密 403）", async () => {
  const futureEnd = new Date(Date.now() + 3600_000).toISOString();
  const pastStart = new Date(Date.now() - 3600_000).toISOString();
  const emptyDataset = () =>
    Promise.resolve({ problems: [], participants: [], submissions: [] });

  // 1. 进行中比赛拒绝
  await assertRejects(
    () =>
      getDomainContestTimeline("main", "c1", "u1", {}, {
        loadContest: () =>
          Promise.resolve(
            makeContestAccess({ startTime: pastStart, endTime: futureEnd }),
          ),
        loadDataset: emptyDataset,
      }),
    ConflictError,
    "比赛结束后才可查看赛后提交时间轴",
  );

  // 2. hidden 榜单非组织者 404
  await assertRejects(
    () =>
      getDomainContestTimeline("main", "c1", "u1", {}, {
        loadContest: () =>
          Promise.resolve(
            makeContestAccess({
              rankingVisibility: "hidden",
              organizer: false,
            }),
          ),
        loadDataset: emptyDataset,
      }),
    NotFoundError,
    "竞赛排名不可见",
  );

  // 3. participants 榜单非参赛者 403
  await assertRejects(
    () =>
      getDomainContestTimeline("main", "c1", "u1", {}, {
        loadContest: () =>
          Promise.resolve(
            makeContestAccess({
              rankingVisibility: "participants",
              organizer: false,
              registered: false,
            }),
          ),
        loadDataset: emptyDataset,
      }),
    ForbiddenError,
    "仅参赛者可查看赛后提交时间轴",
  );

  // 4. 受其他未结束比赛保护的赛题 → 非组织者 403 CONTEST_PROBLEM_RESTRICTED
  await assertRejects(
    () =>
      getDomainContestTimeline("main", "c1", "u1", {}, {
        loadContest: () =>
          Promise.resolve(makeContestAccess({ organizer: false })),
        loadDataset: () =>
          Promise.resolve({
            problems: [
              {
                id: "p1",
                label: "A",
                title: "Secret",
                kind: "ai",
                max_score: 10000,
              },
            ],
            participants: [],
            submissions: [],
          }),
        loadProtection: () =>
          Promise.resolve(
            new Map([
              [
                "p1",
                [{
                  contestId: "other-c",
                  title: "另一场进行中比赛",
                  endTime: futureEnd,
                }],
              ],
            ]),
          ) as unknown as ReturnType<
            NonNullable<ContestReplayServiceDeps["loadProtection"]>
          >,
      }),
    ForbiddenError,
    "赛题仍受其他比赛保护",
  );
});

Deno.test("contest-replay: 路由正常返回 200 与 Cache-Control: no-store", async () => {
  const deps: ContestReplayServiceDeps = {
    loadContest: () => Promise.resolve(makeContestAccess({ organizer: true })),
    loadDataset: () =>
      Promise.resolve({
        problems: [
          {
            id: "p1",
            label: "A",
            title: "Prob A",
            kind: "ai",
            max_score: 10000,
          },
        ],
        participants: [{ user_id: "u1", username: "alice" }],
        submissions: [
          {
            id: "sub-1",
            user_id: "u1",
            problem_id: "p1",
            received_at: "2026-01-01T00:30:00.000Z",
            receipt_sequence: "42",
            state: "graded",
            raw_score: 10000,
            accepted: true,
            verdict: "AC",
          },
        ],
      }),
  };

  const app = new Hono<AuthEnv>();
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json({ error: err.message, code: err.code }, err.status as 400);
    }
    throw err;
  });
  app.route(
    "/api/v1",
    createContestReplayRouter(deps, async (c, next) => {
      c.set("userId", "u1");
      await next();
    }),
  );

  const res = await app.request(
    "/api/v1/domains/main/contests/contest-1/timeline?limit=50",
  );
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Cache-Control"), "no-store");
  const body = await res.json();
  assertEquals(body.data.contest_id, "contest-1");
  assertEquals(body.data.total_events, 1);
  assertEquals(body.data.events[0].receipt_sequence, "42");
  assertEquals(body.data.events[0].is_improvement, true);
});
