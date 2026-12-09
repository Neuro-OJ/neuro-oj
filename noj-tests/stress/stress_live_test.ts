/**
 * `--live` 压测调度与 HTTP 契约单元测试：域提交、版本解析、重测队列、突发解耦、延迟计算与超时收敛。
 */

import { assert, assertEquals } from "jsr:@std/assert@^1";
import { parseLoadTestArgs } from "./contest-load-test.ts";
import {
  createMockContestFetch,
  registerStressCases,
  runLiveLoad,
  type StressTestCase,
} from "./mock_contest_server_helper.ts";

export const CASES: StressTestCase[] = [
  {
    name:
      "contest-load-test --live: 走真实域提交契约、自动解析 version_id 并触发重测 low 队列",
    fn: async () => {
      const mock = createMockContestFetch({
        domainSlug: "school",
        contestId: "c-live",
        problems: { P101: "ver-ai-101", P102: "ver-oi-102" },
        contestProblems: [
          { label: "A", display_id: "P101" },
          { label: "B", display_id: "P102" },
        ],
        onRequest: (ctx) => {
          if (
            ctx.method === "POST" &&
            (ctx.path === "/api/v1/domains/school/submissions" ||
              /^\/api\/v1\/domains\/school\/contests\/c-live\/problems\/[AB]\/submissions$/
                .test(ctx.path))
          ) {
            const body = ctx.body!;
            assert(typeof body.problem_ref === "string");
            assert(
              body.version_id === "ver-ai-101" ||
                body.version_id === "ver-oi-102",
            );
            assert(typeof body.language === "string");
            assertEquals(
              body.language,
              body.version_id === "ver-oi-102" ? "cc" : "python3",
            );
            assert(typeof body.code === "string");
          }
          if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/school/submission-jobs"
          ) {
            const body = ctx.body as {
              kind: string;
              scope: { type: string };
              target: { mode: string };
            };
            assertEquals(body.kind, "rejudge");
            assertEquals(body.scope.type, "selected");
            assertEquals(body.target.mode, "submitted");
          }
          return undefined;
        },
      });

      const report = await runLiveLoad({
        adminToken: "jwt-test",
        userTokens: ["jwt-u0", "jwt-u1", "jwt-u2"],
        domainSlug: "school",
        contestId: "c-live",
        aiProblemId: "P101",
        oiProblemId: "P102",
        users: 3,
        peakSubmissions: 7,
        aiRatio: 0.5,
        fetchFn: mock.fetch,
      });

      assertEquals(
        report.evaluation.passed,
        true,
        report.evaluation.violations.join("; "),
      );
      assertEquals(report.stats.totalSubmissions, 7);
      assertEquals(report.stats.succeeded, 7);
      assertEquals(report.stats.byPriority.high.total, 4);
      assertEquals(report.stats.byPriority.medium.total, 2);
      assertEquals(report.stats.byPriority.low.total, 1);
      assertEquals(report.stats.byPriority.low.succeeded, 1);
      const submitAuths = new Set(
        mock.calls
          .filter((c) => c.method === "POST" && c.path.endsWith("/submissions"))
          .map((c) => c.auth),
      );
      assertEquals(
        submitAuths,
        new Set(["Bearer jwt-u0", "Bearer jwt-u1", "Bearer jwt-u2"]),
      );
      const rejudgeCall = mock.calls.find((c) =>
        c.method === "POST" &&
        c.path === "/api/v1/domains/school/submission-jobs"
      );
      assert(rejudgeCall, "low 档任务必须走真实重测接口");
      assertEquals(rejudgeCall.auth, "Bearer jwt-test");
    },
  },
  {
    name:
      "contest-load-test --live: 无竞赛时按 medium 统计且重测无权限(403)时 low 不得虚假通过",
    fn: async () => {
      const mock = createMockContestFetch({
        seedSubmissions: [{ id: "seed-sub-1", status: "finished" }],
        rejudgeStatus: 403,
      });

      const report = await runLiveLoad({
        adminToken: "jwt-test",
        userTokens: ["jwt-u0", "jwt-u1"],
        versionId: "ver-explicit",
        users: 2,
        peakSubmissions: 7,
        fetchFn: mock.fetch,
      });

      // 未传 contestId：原本 plan 中的 high 提交在服务端实际进入 medium 队列
      assertEquals(report.stats.byPriority.high.total, 0);
      assertEquals(report.stats.byPriority.medium.total, 6);
      // 重测接口 403：low 队列不得虚假宣称通过
      assertEquals(report.stats.byPriority.low.total, 1);
      assertEquals(report.stats.byPriority.low.succeeded, 0);
      assertEquals(report.stats.priorityFairness.lowStarved, true);
      assertEquals(report.evaluation.passed, false);
    },
  },
  {
    name: "contest-load-test --live: 无可用重测目标时不回退普通提交并明确失败",
    fn: async () => {
      const mock = createMockContestFetch({ seedSubmissions: [] });

      const report = await runLiveLoad({
        adminToken: "jwt-test",
        versionId: "ver-explicit",
        priorityMix: { high: 0, medium: 0, low: 1 },
        users: 1,
        peakSubmissions: 1,
        fetchFn: mock.fetch,
      });

      const submittedNormal = mock.calls.some((c) =>
        c.method === "POST" && c.path === "/api/v1/domains/main/submissions"
      );
      assertEquals(submittedNormal, false);
      assertEquals(report.stats.byPriority.low.total, 1);
      assertEquals(report.stats.byPriority.low.succeeded, 0);
      assertEquals(report.stats.priorityFairness.lowStarved, true);
      assertEquals(report.evaluation.passed, false);
    },
  },
  {
    name:
      "contest-load-test --live: 解耦突发 POST 与慢轮询，peakSubmissions > users 时突发 POST 仍在 burstWindowMs 内发出",
    fn: async () => {
      const burstWindowMs = 80;
      const simulatedJudgeMs = 200;
      const postArrivals: Array<{ elapsedMs: number; auth: string }> = [];
      let testStart = 0;

      const mock = createMockContestFetch({
        contestId: "c-burst",
        subIdPrefix: "sub-burst-",
        submissionPollHoldMs: simulatedJudgeMs,
        onRequest: (ctx) => {
          if (testStart === 0) testStart = performance.now();
          if (
            ctx.method === "POST" &&
            (ctx.path === "/api/v1/domains/main/submissions" ||
              /^\/api\/v1\/domains\/main\/contests\/c-burst\/problems\/[AB]\/submissions$/
                .test(ctx.path))
          ) {
            postArrivals.push({
              elapsedMs: performance.now() - testStart,
              auth: ctx.auth,
            });
          }
          return undefined;
        },
      });

      const report = await runLiveLoad({
        userTokens: ["tok-u0", "tok-u1"],
        contestId: "c-burst",
        versionId: "v1",
        priorityMix: { high: 0.5, medium: 0.5, low: 0 },
        users: 2,
        peakSubmissions: 8,
        burstWindowMs,
        pollIntervalMs: 15,
        timeoutMs: 5000,
        fetchFn: mock.fetch,
      });

      assertEquals(report.stats.totalSubmissions, 8);
      assertEquals(report.stats.succeeded, 8);
      assertEquals(postArrivals.length, 8);

      const maxPostElapsed = Math.max(...postArrivals.map((p) => p.elapsedMs));
      assert(
        maxPostElapsed < simulatedJudgeMs,
        `突发 POST 被慢轮询阻塞: maxPostElapsed=${
          maxPostElapsed.toFixed(1)
        }ms >= simulatedJudgeMs=${simulatedJudgeMs}ms`,
      );
      assert(
        maxPostElapsed <= burstWindowMs + 60,
        `突发 POST 超出 burstWindowMs 窗口过多: maxPostElapsed=${
          maxPostElapsed.toFixed(1)
        }ms`,
      );

      const authCounts = new Map<string, number>();
      for (const p of postArrivals) {
        authCounts.set(p.auth, (authCounts.get(p.auth) ?? 0) + 1);
      }
      assertEquals(authCounts.get("Bearer tok-u0"), 4);
      assertEquals(authCounts.get("Bearer tok-u1"), 4);
      assert(
        report.stats.e2eLatencyMs.min >= simulatedJudgeMs - 20,
        `端到端延迟应真实包含异步轮询等待: min=${report.stats.e2eLatencyMs.min}ms`,
      );
    },
  },
  {
    name:
      "contest-load-test --live: 压测前自动完成域成员加入与竞赛报名（含 409 幂等与 /members 兜底）",
    fn: async () => {
      const eventLog: string[] = [];
      const mock = createMockContestFetch({
        domainSlug: "club",
        contestId: "c-reg",
        contestProblems: [{ label: "A", display_id: "P1", version_id: "v-c1" }],
        onRequest: (ctx) => {
          if (ctx.method === "GET" && ctx.path === "/api/v1/domains/club") {
            const isMember = ctx.auth === "Bearer tok-u0";
            eventLog.push(`domain-check:${ctx.auth}:${isMember}`);
            return Response.json({
              data: {
                is_member: isMember,
                actor_id: `uid-${ctx.auth.replace("Bearer ", "")}`,
                configuration: {
                  join_policy: ctx.auth === "Bearer tok-u2" ? "invite" : "open",
                },
              },
            });
          }
          if (
            ctx.method === "POST" && ctx.path === "/api/v1/domains/club/join"
          ) {
            eventLog.push(`domain-join:${ctx.auth}`);
            return Response.json({
              data: { membership: { status: "active" } },
            });
          }
          if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/club/invitations"
          ) {
            // 模拟未开邀请路由，触发 /members 管理员加人兜底
            return new Response("not found", { status: 404 });
          }
          if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/club/members"
          ) {
            assertEquals(ctx.auth, "Bearer tok-admin");
            eventLog.push(`domain-add-member:${ctx.body?.user_id}`);
            return Response.json({ data: { added: true } }, { status: 201 });
          }
          if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/club/contests/c-reg/register"
          ) {
            eventLog.push(`contest-register:${ctx.auth}`);
            if (ctx.auth === "Bearer tok-u0") {
              return Response.json(
                { message: "已注册该竞赛" },
                { status: 409 },
              );
            }
            return Response.json(
              { message: "竞赛注册成功" },
              { status: 201 },
            );
          }
          if (
            ctx.method === "POST" &&
            ctx.path ===
              "/api/v1/domains/club/contests/c-reg/problems/A/submissions"
          ) {
            eventLog.push(`submit:${ctx.auth}`);
          }
          return undefined;
        },
      });

      const report = await runLiveLoad({
        adminToken: "tok-admin",
        userTokens: ["tok-u0", "tok-u1", "tok-u2"],
        domainSlug: "club",
        contestId: "c-reg",
        oiProblemId: "P1",
        priorityMix: { high: 1, medium: 0, low: 0 },
        users: 3,
        peakSubmissions: 3,
        fetchFn: mock.fetch,
      });

      assertEquals(report.stats.succeeded, 3);
      assert(eventLog.includes("domain-join:Bearer tok-u1"));
      assert(eventLog.includes("domain-add-member:uid-tok-u2"));
      assert(!eventLog.includes("domain-join:Bearer tok-u0"));
      assert(eventLog.includes("contest-register:Bearer tok-u0"));
      assert(eventLog.includes("contest-register:Bearer tok-u1"));
      assert(eventLog.includes("contest-register:Bearer tok-u2"));

      const firstSubmitIdx = eventLog.findIndex((e) => e.startsWith("submit:"));
      const lastRegisterIdx = eventLog.reduce(
        (acc, e, i) => (e.startsWith("contest-register:") ? i : acc),
        -1,
      );
      assert(
        lastRegisterIdx >= 0 && firstSubmitIdx > lastRegisterIdx,
        "所有竞赛报名必须在并发提交前完成",
      );
    },
  },
  {
    name:
      "contest-load-test --live: 练习提交携带新版(v2)而竞赛提交携带竞赛锁定版(v1)",
    fn: async () => {
      const contestVersions: string[] = [];
      const practiceVersions: string[] = [];

      const mock = createMockContestFetch({
        domainSlug: "school",
        contestId: "c-ver",
        problems: { P101: "v2-ai", P102: "v2-oi" },
        contestProblems: [
          { label: "A", display_id: "P101", version_id: "v1-ai" },
          { label: "B", display_id: "P102", version_id: "v1-oi" },
        ],
        onRequest: (ctx) => {
          if (
            ctx.method === "POST" &&
            /^\/api\/v1\/domains\/school\/contests\/c-ver\/problems\/[AB]\/submissions$/
              .test(ctx.path)
          ) {
            contestVersions.push(String(ctx.body?.version_id));
          } else if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/school/submissions"
          ) {
            practiceVersions.push(String(ctx.body?.version_id));
          }
          return undefined;
        },
      });

      const report = await runLiveLoad({
        userTokens: ["tok-u0", "tok-u1"],
        domainSlug: "school",
        contestId: "c-ver",
        aiProblemId: "P101",
        oiProblemId: "P102",
        priorityMix: { high: 0.5, medium: 0.5, low: 0 },
        users: 2,
        peakSubmissions: 6,
        aiRatio: 0.5,
        fetchFn: mock.fetch,
      });

      assertEquals(report.stats.succeeded, 6);
      assertEquals(contestVersions.length, 3);
      assertEquals(practiceVersions.length, 3);
      assert(
        contestVersions.every((v) => v === "v1-ai" || v === "v1-oi"),
        `竞赛提交必须携带竞赛锁定版 v1，实际: ${contestVersions.join(",")}`,
      );
      assert(
        practiceVersions.every((v) => v === "v2-ai" || v === "v2-oi"),
        `练习提交必须携带练习版 v2，实际: ${practiceVersions.join(",")}`,
      );

      const cliParsed = parseLoadTestArgs([
        "--contest-version-id",
        "v1-cli",
        "--auth-pace-ms",
        "25",
        "--auth-max-retries",
        "4",
      ]);
      assertEquals(cliParsed.config.contestVersionId, "v1-cli");
      assertEquals(cliParsed.config.authPaceMs, 25);
      assertEquals(cliParsed.config.authMaxRetries, 4);
    },
  },
  {
    name:
      "contest-load-test --live: 混合负载预热 seed 不污染统计计数且 high/medium/low 同批并发派出",
    fn: async () => {
      const dispatchEvents: Array<{
        kind: "seed" | "high" | "medium" | "low";
        atMs: number;
        id?: string;
        targetId?: string;
      }> = [];
      let seq = 0;
      const pollHoldMs = 120;

      const mock = createMockContestFetch({
        domainSlug: "school",
        contestId: "c-mix",
        problems: { P101: "v2-ai", P102: "v2-oi" },
        contestProblems: [
          { label: "A", display_id: "P101", version_id: "v1-ai" },
          { label: "B", display_id: "P102", version_id: "v1-oi" },
        ],
        submissionPollHoldMs: pollHoldMs,
        onRequest: (ctx, helpers) => {
          if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/school/submissions"
          ) {
            const isSeed = typeof ctx.body?.code === "string" &&
              ctx.body.code.includes("stress-seed-");
            if (ctx.body?.problem_ref === "P102") {
              assertEquals(ctx.body.language, "cc");
            }
            const id = isSeed ? `seed-sub-${++seq}` : `timed-sub-${++seq}`;
            helpers.recordSubCreated(id);
            dispatchEvents.push({
              kind: isSeed ? "seed" : "medium",
              atMs: performance.now(),
              id,
            });
            return Response.json({ data: { id } }, { status: 201 });
          }
          if (
            ctx.method === "POST" &&
            /^\/api\/v1\/domains\/school\/contests\/c-mix\/problems\/[AB]\/submissions$/
              .test(ctx.path)
          ) {
            const id = `timed-sub-${++seq}`;
            helpers.recordSubCreated(id);
            dispatchEvents.push({
              kind: "high",
              atMs: performance.now(),
              id,
            });
            return Response.json({ data: { id } }, { status: 201 });
          }
          if (
            ctx.method === "GET" &&
            ctx.path.startsWith("/api/v1/domains/school/submissions/")
          ) {
            const id = ctx.path.split("/").pop()!;
            const done = id.startsWith("seed-sub-") || helpers.isSubReady(id);
            return Response.json({
              data: done
                ? {
                  status: "finished",
                  judge_started_at: new Date().toISOString(),
                }
                : { status: "judging", judge_started_at: null },
            });
          }
          if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/school/submission-jobs"
          ) {
            const scope = ctx.body?.scope as {
              submissions: Array<{ id: string }>;
            };
            dispatchEvents.push({
              kind: "low",
              atMs: performance.now(),
              targetId: scope.submissions[0].id,
            });
          }
          return undefined;
        },
      });

      const report = await runLiveLoad({
        adminToken: "tok-admin",
        userTokens: ["tok-u0", "tok-u1", "tok-u2"],
        domainSlug: "school",
        contestId: "c-mix",
        aiProblemId: "P101",
        oiProblemId: "P102",
        users: 3,
        peakSubmissions: 7,
        aiRatio: 0.5,
        burstWindowMs: 20,
        pollIntervalMs: 15,
        fetchFn: mock.fetch,
      });

      assertEquals(report.stats.totalSubmissions, 7);
      assertEquals(report.stats.succeeded, 7);
      assertEquals(report.stats.byPriority.high.total, 4);
      assertEquals(report.stats.byPriority.medium.total, 2);
      assertEquals(report.stats.byPriority.low.total, 1);

      const seeds = dispatchEvents.filter((e) => e.kind === "seed");
      const timed = dispatchEvents.filter((e) => e.kind !== "seed");
      const lows = timed.filter((e) => e.kind === "low");
      assertEquals(seeds.length, 1);
      assertEquals(lows.length, 1);
      assertEquals(lows[0]!.targetId, seeds[0]!.id);

      const minTimedAt = Math.min(...timed.map((e) => e.atMs));
      const maxTimedAt = Math.max(...timed.map((e) => e.atMs));
      assert(seeds[0]!.atMs <= minTimedAt, "seed 必须在计时窗口前发送");
      assert(
        maxTimedAt - minTimedAt < pollHoldMs,
        `high/medium/low 应在同一个突发窗口内并发发出，当前跨度=${
          (maxTimedAt - minTimedAt).toFixed(1)
        }ms >= ${pollHoldMs}ms`,
      );
    },
  },
  {
    name:
      "contest-load --live: 首次轮询即终态时仍按服务端 judge_started_at 计算 queueWaitMs，不混入执行与轮询耗时",
    fn: async () => {
      const pollHoldMs = 130;
      const serverTimestamps = new Map<
        string,
        { createdAtIso: string; judgeStartedAtIso: string }
      >();

      const mock = createMockContestFetch({
        domainSlug: "school",
        contestId: "c-term",
        subIdPrefix: "sub-term-",
        onRequest: async (ctx, helpers) => {
          if (
            ctx.method === "POST" &&
            (ctx.path === "/api/v1/domains/school/submissions" ||
              /^\/api\/v1\/domains\/school\/contests\/c-term\/problems\/[AB]\/submissions$/
                .test(ctx.path))
          ) {
            const isContestHigh = ctx.path.includes("/contests/c-term/");
            const id = helpers.nextSubId();
            const baseEpoch = Date.now();
            const waitMs = isContestHigh ? 8 : 35;
            const createdAtIso = new Date(baseEpoch).toISOString();
            const judgeStartedAtIso = new Date(baseEpoch + waitMs)
              .toISOString();
            serverTimestamps.set(id, { createdAtIso, judgeStartedAtIso });
            return Response.json(
              { data: { id, created_at: createdAtIso } },
              { status: 201 },
            );
          }
          if (
            ctx.method === "GET" &&
            ctx.path.startsWith("/api/v1/domains/school/submissions/sub-term-")
          ) {
            const id = ctx.path.split("/").pop()!;
            const ts = serverTimestamps.get(id)!;
            await new Promise((r) => setTimeout(r, pollHoldMs));
            return Response.json({
              data: {
                status: "finished",
                created_at: ts.createdAtIso,
                judge_started_at: ts.judgeStartedAtIso,
              },
            });
          }
          return undefined;
        },
      });

      const report = await runLiveLoad({
        userTokens: ["tok-u0", "tok-u1"],
        domainSlug: "school",
        contestId: "c-term",
        versionId: "v1",
        priorityMix: { high: 0.5, medium: 0.5, low: 0 },
        users: 2,
        peakSubmissions: 4,
        pollIntervalMs: 20,
        timeoutMs: 5000,
        fetchFn: mock.fetch,
      });

      assertEquals(report.stats.totalSubmissions, 4);
      assertEquals(report.stats.succeeded, 4);
      assert(report.stats.e2eLatencyMs.min >= pollHoldMs - 15);
      assertEquals(report.stats.byPriority.high.queueWaitMs.avg, 8);
      assertEquals(report.stats.byPriority.medium.queueWaitMs.avg, 35);
      assert(
        report.stats.queueWaitMs.max < pollHoldMs,
        `queueWaitMs 不应混入执行与轮询等待耗时: max=${report.stats.queueWaitMs.max}ms >= ${pollHoldMs}ms`,
      );
    },
  },
  {
    name:
      "contest-load --live: rejudge low 队列按关联 judging attempt 开始时间计算 queueWaitMs，而非按 job running 派发态",
    fn: async () => {
      const seedCreatedAt = "2026-11-26T00:00:00.000Z";
      const staleJudgeStartedAt = "2026-11-26T00:00:00.005Z";
      let rejudgeJobCreatedEpoch = 0;
      let rejudgePolls = 0;
      let jobRunningObserved = false;

      const mock = createMockContestFetch({
        domainSlug: "school",
        onRequest: (ctx) => {
          if (
            ctx.method === "GET" &&
            ctx.path === "/api/v1/domains/school/problems/P-OI"
          ) {
            return Response.json({ data: { current_version_id: "ver-oi-1" } });
          }
          if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/school/submissions"
          ) {
            assertEquals(ctx.body?.language, "cc");
            return Response.json(
              { data: { id: "sub-seed-cc", created_at: seedCreatedAt } },
              { status: 201 },
            );
          }
          if (
            ctx.method === "POST" &&
            ctx.path === "/api/v1/domains/school/submission-jobs"
          ) {
            rejudgeJobCreatedEpoch = Date.now();
            return Response.json(
              { data: { job_id: "job-low-1", status: "queued" } },
              { status: 202 },
            );
          }
          if (
            ctx.method === "GET" &&
            ctx.path === "/api/v1/domains/school/submission-jobs/job-low-1"
          ) {
            rejudgePolls++;
            const jobCreatedIso = new Date(rejudgeJobCreatedEpoch)
              .toISOString();
            if (rejudgePolls <= 2) {
              jobRunningObserved = true;
              return Response.json({
                data: {
                  id: "job-low-1",
                  status: "running",
                  created_at: jobCreatedIso,
                  counts: { dispatched: 1 },
                },
              });
            }
            return Response.json({
              data: {
                id: "job-low-1",
                status: "completed",
                created_at: jobCreatedIso,
                counts: { succeeded: 1 },
              },
            });
          }
          if (
            ctx.method === "GET" &&
            ctx.path ===
              "/api/v1/domains/school/submission-jobs/job-low-1/items"
          ) {
            return Response.json({
              data: [
                {
                  id: "item-1",
                  source_id: "sub-seed-cc",
                  status: rejudgePolls <= 2 ? "dispatched" : "succeeded",
                  attempt_id: "att-rejudge-2",
                },
              ],
            });
          }
          if (
            ctx.method === "GET" &&
            ctx.path === "/api/v1/domains/school/submissions/sub-seed-cc"
          ) {
            if (rejudgeJobCreatedEpoch === 0) {
              return Response.json({
                data: {
                  status: "finished",
                  created_at: seedCreatedAt,
                  judge_started_at: staleJudgeStartedAt,
                },
              });
            }
            const attemptCreatedIso = new Date(rejudgeJobCreatedEpoch + 2)
              .toISOString();
            const attemptStartedIso = new Date(rejudgeJobCreatedEpoch + 75)
              .toISOString();
            if (rejudgePolls <= 2) {
              return Response.json({
                data: {
                  status: "judging",
                  created_at: seedCreatedAt,
                  judge_started_at: staleJudgeStartedAt,
                  latest_attempt_id: "att-rejudge-2",
                  attempts: [
                    {
                      attempt_id: "att-initial-1",
                      state: "finished",
                      source: "initial",
                      created_at: seedCreatedAt,
                    },
                    {
                      attempt_id: "att-rejudge-2",
                      state: "queued",
                      source: "rejudge",
                      created_at: attemptCreatedIso,
                      started_at: null,
                    },
                  ],
                },
              });
            }
            return Response.json({
              data: {
                status: "finished",
                created_at: seedCreatedAt,
                judge_started_at: attemptStartedIso,
                latest_attempt_id: "att-rejudge-2",
                attempts: [
                  {
                    attempt_id: "att-rejudge-2",
                    state: "finished",
                    source: "rejudge",
                    created_at: attemptCreatedIso,
                    started_at: attemptStartedIso,
                  },
                ],
              },
            });
          }
          return undefined;
        },
      });

      const report = await runLiveLoad({
        adminToken: "tok-admin",
        userTokens: ["tok-u0"],
        domainSlug: "school",
        aiProblemId: undefined,
        oiProblemId: "P-OI",
        aiRatio: 0,
        priorityMix: { high: 0, medium: 0, low: 1 },
        rejudgeSubmissionIds: ["sub-seed-cc"],
        users: 1,
        peakSubmissions: 1,
        pollIntervalMs: 10,
        timeoutMs: 5000,
        fetchFn: mock.fetch,
      });

      assertEquals(jobRunningObserved, true);
      assertEquals(report.stats.totalSubmissions, 1);
      assertEquals(report.stats.succeeded, 1);
      assertEquals(report.stats.byPriority.low.queueWaitMs.avg, 75);
    },
  },
  {
    name:
      "contest-load --live: 轮询响应体挂起、请求头挂起或信号量阻塞超过 timeoutMs 时按超时收敛不挂死",
    fn: async () => {
      // 场景 1：连接已建立但响应体读取永久挂起（直至 AbortSignal 取消）
      let abortedCount = 0;
      const stallBodyMock = createMockContestFetch({
        subIdPrefix: "sub-stall-",
        onRequest: (ctx) => {
          if (
            ctx.method === "GET" &&
            ctx.path.startsWith("/api/v1/domains/main/submissions/sub-stall-")
          ) {
            return new Response(
              new ReadableStream({
                start(controller) {
                  ctx.signal?.addEventListener("abort", () => {
                    abortedCount++;
                    try {
                      controller.error(new Error("aborted"));
                    } catch {
                      // ignore
                    }
                  });
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return undefined;
        },
      });

      const started = performance.now();
      const report = await runLiveLoad({
        userTokens: ["tok-u0"],
        versionId: "v1",
        priorityMix: { high: 0, medium: 1, low: 0 },
        users: 1,
        peakSubmissions: 1,
        pollIntervalMs: 10,
        timeoutMs: 80,
        fetchFn: stallBodyMock.fetch,
      });
      const elapsed = performance.now() - started;

      assertEquals(report.stats.totalSubmissions, 1);
      assertEquals(report.stats.timeouts, 1);
      assert(abortedCount >= 1, "超时应主动中止挂起中的轮询请求");
      assert(
        elapsed < 500,
        `挂起请求应在 timeoutMs 附近结束，实际耗时=${elapsed.toFixed(1)}ms`,
      );

      // 场景 2：响应头挂起（未遵循 signal）+ pollConcurrency=1 阻塞信号量
      const stallHeadersMock = createMockContestFetch({
        subIdPrefix: "sub-hang-",
        onRequest: (ctx) => {
          if (
            ctx.method === "GET" &&
            ctx.path.startsWith("/api/v1/domains/main/submissions/sub-hang-")
          ) {
            return new Promise<Response>(() => {});
          }
          return undefined;
        },
      });

      const started2 = performance.now();
      const report2 = await runLiveLoad({
        userTokens: ["tok-u0", "tok-u1"],
        versionId: "v1",
        priorityMix: { high: 0, medium: 1, low: 0 },
        users: 2,
        peakSubmissions: 2,
        pollConcurrency: 1,
        pollIntervalMs: 10,
        timeoutMs: 80,
        fetchFn: stallHeadersMock.fetch,
      });
      const elapsed2 = performance.now() - started2;
      assertEquals(report2.stats.totalSubmissions, 2);
      assertEquals(report2.stats.timeouts, 2);
      assert(
        elapsed2 < 500,
        `信号量/响应头挂起应在 timeoutMs 附近结束，实际耗时=${
          elapsed2.toFixed(1)
        }ms`,
      );
    },
  },
];

registerStressCases(CASES);
