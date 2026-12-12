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
  type ContestFinalRankingServiceDeps,
  type ContestReplayServiceDeps,
  createContestReplayRouter,
  DEFAULT_TIMELINE_LIMIT,
  getDomainContestFinalRanking,
  getDomainContestTimeline,
  MAX_TIMELINE_LIMIT,
  normalizeTimelineProblemKind,
  parseOfficialRankingVersion,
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
  const notEndedErr = await assertRejects(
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
  assertEquals(notEndedErr.code, "CONTEST_NOT_ENDED");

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

  // 4. 非组织者在正式成绩未发布前拒绝（409），防止绕过封榜/结算门控
  const unpublishedErr = await assertRejects(
    () =>
      getDomainContestTimeline("main", "c1", "u1", {}, {
        loadContest: () =>
          Promise.resolve(makeContestAccess({ organizer: false })),
        getLatestSnapshot: () => Promise.resolve(null),
        loadDataset: emptyDataset,
      }),
    ConflictError,
    "正式成绩尚未发布，暂不可查看赛后提交时间轴",
  );
  assertEquals(unpublishedErr.code, "CONTEST_RESULTS_UNPUBLISHED");

  // 4b. 组织者在未发布正式成绩时仍可预演回放
  const orgPreview = await getDomainContestTimeline(
    "main",
    "c1",
    "admin-1",
    {},
    {
      loadContest: () =>
        Promise.resolve(makeContestAccess({ organizer: true })),
      getLatestSnapshot: () => Promise.resolve(null),
      loadDataset: emptyDataset,
    },
  );
  assertEquals(orgPreview.contest_id, "contest-1");

  // 5. 受其他未结束比赛保护的赛题 → 非组织者 403 CONTEST_PROBLEM_RESTRICTED
  await assertRejects(
    () =>
      getDomainContestTimeline("main", "c1", "u1", {}, {
        loadContest: () =>
          Promise.resolve(makeContestAccess({ organizer: false })),
        getLatestSnapshot: () =>
          Promise.resolve(
            { version: 1 } as unknown as Awaited<
              ReturnType<
                NonNullable<ContestReplayServiceDeps["getLatestSnapshot"]>
              >
            >,
          ),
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
  assertEquals(body.data.events[0].raw_score, 10000);
  assertEquals(body.data.events[0].is_improvement, true);
});

Deno.test("contest-replay: Kaggle 在权重四舍五入碰撞时仍按原始分识别刷新", () => {
  const result = buildContestTimeline({
    contest_id: "c-round",
    type: "kaggle",
    start_time: "2026-01-01T00:00:00.000Z",
    end_time: "2026-01-01T03:00:00.000Z",
    penalty_minutes: 20,
    problems: [
      { id: "p1", label: "A", title: "Weighted", kind: "ai", max_score: 5000 },
    ],
    participants: [
      { user_id: "u1", username: "alice" },
      { user_id: "u2", username: "bob" },
    ],
    submissions: [
      {
        id: "s1",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T00:01:00.000Z",
        receipt_sequence: "1",
        state: "graded",
        raw_score: 5001,
        accepted: false,
        verdict: "PA",
      },
      {
        id: "s2",
        user_id: "u2",
        problem_id: "p1",
        received_at: "2026-01-01T00:02:00.000Z",
        receipt_sequence: "2",
        state: "graded",
        raw_score: 5001,
        accepted: false,
        verdict: "PA",
      },
      {
        id: "s3",
        user_id: "u1",
        problem_id: "p1",
        received_at: "2026-01-01T00:03:00.000Z",
        receipt_sequence: "3",
        state: "graded",
        raw_score: 5002,
        accepted: false,
        verdict: "PA",
      },
    ],
  });

  // 5001 与 5002 在 max_score=5000 下加权后同为 2501，但原始分刷新必须保留
  assertEquals(result.events.map((e) => e.score), [2501, 2501, 2501]);
  assertEquals(result.events.map((e) => e.raw_score), [5001, 5001, 5002]);
  assertEquals(result.events.map((e) => e.is_improvement), [true, true, true]);
});

Deno.test("contest-replay: 正式成绩多版本切换解析、门控与路由", async () => {
  assertEquals(parseOfficialRankingVersion(undefined), undefined);
  assertEquals(parseOfficialRankingVersion(""), undefined);
  assertEquals(parseOfficialRankingVersion("2"), 2);
  for (const invalid of ["0", "-1", "abc", "1.5"]) {
    let failed = false;
    try {
      parseOfficialRankingVersion(invalid);
    } catch (error) {
      failed = error instanceof BadRequestError;
    }
    assertEquals(failed, true, `expected BadRequestError for ${invalid}`);
  }

  const snapshots = [
    {
      version: 2,
      note: "rejudge",
      created_at: "2026-01-01T06:00:00.000Z",
      rows: [{ user_id: "u2", rank: 1 }],
    },
    {
      version: 1,
      note: "initial",
      created_at: "2026-01-01T05:30:00.000Z",
      rows: [{ user_id: "u1", rank: 1 }],
    },
  ];
  const finalDeps: ContestFinalRankingServiceDeps = {
    loadContest: () => Promise.resolve(makeContestAccess({ organizer: false })),
    getLatestSnapshot: () =>
      Promise.resolve(
        snapshots[0] as unknown as Awaited<
          ReturnType<
            NonNullable<ContestFinalRankingServiceDeps["getLatestSnapshot"]>
          >
        >,
      ),
    getSnapshotByVersion: (_contestId, version) =>
      Promise.resolve(
        (snapshots.find((item) => item.version === version) ??
          null) as unknown as Awaited<
            ReturnType<
              NonNullable<
                ContestFinalRankingServiceDeps["getSnapshotByVersion"]
              >
            >
          >,
      ),
    listSnapshots: () =>
      Promise.resolve(
        snapshots as unknown as Awaited<
          ReturnType<
            NonNullable<ContestFinalRankingServiceDeps["listSnapshots"]>
          >
        >,
      ),
    partitionClassroom: <T extends { user_id: string; rank: number }>(
      _contestId: string,
      rows: T[],
    ) =>
      Promise.resolve({
        rows,
        classrooms: [],
        classroom_rows: rows,
        other_rows: [] as T[],
      }),
  };

  const v1 = await getDomainContestFinalRanking(
    "main",
    "contest-1",
    "u1",
    undefined,
    1,
    finalDeps,
  );
  assertEquals(v1.snapshot.version, 1);
  assertEquals(v1.snapshots.map((item) => item.version), [2, 1]);

  await assertRejects(
    () =>
      getDomainContestFinalRanking(
        "main",
        "contest-1",
        "u1",
        undefined,
        99,
        finalDeps,
      ),
    NotFoundError,
    "正式成绩第 99 版不存在",
  );

  const app = new Hono<AuthEnv>();
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json({ error: err.message, code: err.code }, err.status as 400);
    }
    throw err;
  });
  app.route(
    "/api/v1",
    createContestReplayRouter(finalDeps, async (c, next) => {
      c.set("userId", "u1");
      await next();
    }),
  );

  const okRes = await app.request(
    "/api/v1/domains/main/contests/contest-1/final-ranking?version=1",
  );
  assertEquals(okRes.status, 200);
  assertEquals(okRes.headers.get("Cache-Control"), "no-store");
  const okBody = await okRes.json();
  assertEquals(okBody.snapshot.version, 1);
  assertEquals(okBody.snapshots.length, 2);

  const badRes = await app.request(
    "/api/v1/domains/main/contests/contest-1/final-ranking?version=0",
  );
  assertEquals(badRes.status, 400);

  // 超出 PostgreSQL INT4 上限的版本号必须返回 400 而非数据库 500
  const overflowRes = await app.request(
    "/api/v1/domains/main/contests/contest-1/final-ranking?version=2147483648",
  );
  assertEquals(overflowRes.status, 400);
});
