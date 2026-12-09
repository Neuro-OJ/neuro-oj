/**
 * 压测与混沌测试共享辅助模块：统一 HTTP mock 路由、认证流仿真与 CLI 运行器。
 *
 * 注意：文件名故意不以 `_test.ts` / `.test.ts` 结尾，避免被 Deno 测试发现器当作空测试文件。
 */

import { assert } from "jsr:@std/assert@^1";
import {
  type LoadTestConfig,
  type LoadTestReport,
  runContestLoadTest,
} from "./contest-load-test.ts";

export interface StressTestCase {
  name: string;
  fn: () => Promise<void> | void;
}

/** 向 Deno.test 注册一组用例。 */
export function registerStressCases(cases: readonly StressTestCase[]): void {
  for (const tc of cases) {
    Deno.test(tc.name, tc.fn);
  }
}

/** 顺序执行全部用例并输出汇总（供 `deno run -A stress/stress_test.ts` 使用）。 */
export async function runStressCases(
  cases: readonly StressTestCase[],
): Promise<number> {
  let failed = 0;
  for (const tc of cases) {
    try {
      await tc.fn();
      console.log(`PASS: ${tc.name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL: ${tc.name}\n`, err);
    }
  }
  console.log(
    `\n[stress_test] ${cases.length - failed}/${cases.length} passed`,
  );
  return failed > 0 ? 1 : 0;
}

export interface MockCall {
  method: string;
  path: string;
  auth: string;
  body: Record<string, unknown> | undefined;
  url: URL;
  signal?: AbortSignal | null;
}

export interface MockContestFetchHelpers {
  nextSubId: () => string;
  nextJobId: () => string;
  recordSubCreated: (id: string) => void;
  isSubReady: (id: string, holdMs?: number) => boolean;
}

export interface MockContestFetchOptions {
  domainSlug?: string;
  contestId?: string;
  problems?: Record<string, string>;
  contestProblems?: Array<{
    label: string;
    display_id: string;
    version_id?: string;
  }>;
  seedSubmissions?: unknown[];
  submissionPollHoldMs?: number;
  subIdPrefix?: string;
  rejudgeStatus?: number;
  onRequest?: (
    ctx: MockCall,
    helpers: MockContestFetchHelpers,
  ) => Response | undefined | void | Promise<Response | undefined | void>;
}

export interface MockContestFetchController {
  fetch: typeof fetch;
  calls: MockCall[];
}

/**
 * 构造可复用的 mock `fetch`：内置域成员检查、题目版本查询、竞赛信息/报名/交题、
 * 提交状态轮询与重测任务默认路由，并支持通过 `onRequest` 覆写任意端点行为。
 */
export function createMockContestFetch(
  options: MockContestFetchOptions = {},
): MockContestFetchController {
  const domain = options.domainSlug ?? "main";
  const prefix = `/api/v1/domains/${domain}`;
  const subPrefix = options.subIdPrefix ?? "sub-";
  const calls: MockCall[] = [];
  const subCreatedAt = new Map<string, number>();
  let subSeq = 0;
  let jobSeq = 0;

  const helpers: MockContestFetchHelpers = {
    nextSubId: () => `${subPrefix}${++subSeq}`,
    nextJobId: () => `job-${++jobSeq}`,
    recordSubCreated: (id: string) => {
      subCreatedAt.set(id, performance.now());
    },
    isSubReady: (id: string, holdMs = options.submissionPollHoldMs ?? 0) => {
      if (holdMs <= 0) return true;
      const started = subCreatedAt.get(id) ?? performance.now();
      return performance.now() - started >= holdMs;
    },
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("Authorization") ?? "";
    const body = typeof init?.body === "string"
      ? JSON.parse(init.body) as Record<string, unknown>
      : undefined;
    const ctx: MockCall = {
      method,
      path: url.pathname,
      auth,
      body,
      url,
      signal: init?.signal,
    };
    calls.push(ctx);

    const custom = await options.onRequest?.(ctx, helpers);
    if (custom) return custom;

    if (method === "GET" && ctx.path === prefix) {
      return Response.json({ data: { is_member: true } });
    }
    if (
      options.problems &&
      method === "GET" &&
      ctx.path.startsWith(`${prefix}/problems/`)
    ) {
      const pid = ctx.path.slice(`${prefix}/problems/`.length);
      const versionId = options.problems[pid];
      if (versionId) return Response.json({ version_id: versionId });
    }
    if (options.contestId) {
      const contestBase = `${prefix}/contests/${options.contestId}`;
      if (method === "GET" && ctx.path === contestBase) {
        return Response.json({ data: { status: "running" } });
      }
      if (method === "GET" && ctx.path === `${contestBase}/problems`) {
        return Response.json({ data: options.contestProblems ?? [] });
      }
      if (method === "POST" && ctx.path === `${contestBase}/register`) {
        return Response.json({ message: "竞赛注册成功" }, { status: 201 });
      }
      if (
        method === "POST" &&
        ctx.path.startsWith(`${contestBase}/problems/`) &&
        ctx.path.endsWith("/submissions")
      ) {
        const id = helpers.nextSubId();
        helpers.recordSubCreated(id);
        return Response.json({ data: { id } }, { status: 201 });
      }
    }
    if (method === "GET" && ctx.path === `${prefix}/submissions`) {
      return Response.json({ data: options.seedSubmissions ?? [] });
    }
    if (method === "POST" && ctx.path === `${prefix}/submissions`) {
      const id = helpers.nextSubId();
      helpers.recordSubCreated(id);
      return Response.json({ data: { id } }, { status: 201 });
    }
    if (
      method === "GET" &&
      ctx.path.startsWith(`${prefix}/submissions/${subPrefix}`)
    ) {
      const id = ctx.path.split("/").pop()!;
      const done = helpers.isSubReady(id);
      return Response.json({
        data: done
          ? { status: "finished", judge_started_at: new Date().toISOString() }
          : { status: "judging", judge_started_at: null },
      });
    }
    if (method === "POST" && ctx.path === `${prefix}/submission-jobs`) {
      if (options.rejudgeStatus && options.rejudgeStatus >= 400) {
        return new Response("forbidden", { status: options.rejudgeStatus });
      }
      return Response.json(
        { data: { job_id: helpers.nextJobId(), status: "queued" } },
        { status: 202 },
      );
    }
    if (
      method === "GET" &&
      ctx.path.startsWith(`${prefix}/submission-jobs/job-`)
    ) {
      return Response.json({
        data: { status: "completed", counts: { succeeded: 1 } },
      });
    }
    return new Response("not found", { status: 404 });
  };

  return { fetch: fetchImpl, calls };
}

export interface AuthFlowOptions {
  registerMode:
    | "public-verify"
    | "register-disabled"
    | "unverified-with-flag"
    | "unverified-omit-flag"
    | "deny-all";
  adminToken?: string;
  requireEmailVerifyBeforeLogin?: boolean;
  directVerifiedTokenOnRegister?: boolean;
  rateLimitFirstHit?: boolean;
  hitCounts?: Map<string, number>;
  onSubmitAuth?: (auth: string) => void;
}

/**
 * 构造认证相关端点（register / email/verify / login / change-password / admin import）
 * 的路由处理器，可传给 `createMockContestFetch({ onRequest })`。
 */
export function createAuthFlowHandler(
  options: AuthFlowOptions,
): NonNullable<MockContestFetchOptions["onRequest"]> {
  const verified = new Set<string>();
  const unverifiedUsers = new Set<string>();
  const hitCounts = options.hitCounts ?? new Map<string, number>();
  const adminAuth = `Bearer ${options.adminToken ?? "jwt-admin"}`;

  const bump = (key: string): number => {
    const next = (hitCounts.get(key) ?? 0) + 1;
    hitCounts.set(key, next);
    return next;
  };
  const rateLimit429 = () =>
    new Response("rate limited", {
      status: 429,
      headers: { "Retry-After": "0" },
    });

  return (ctx) => {
    const body = ctx.body ?? {};
    if (ctx.method === "POST" && ctx.path === "/api/v1/auth/register") {
      if (options.rateLimitFirstHit && bump("register") === 1) {
        return rateLimit429();
      }
      const username = String(body.username ?? "");
      if (
        options.registerMode === "register-disabled" ||
        options.registerMode === "deny-all"
      ) {
        return Response.json({ code: "REGISTER_DISABLED" }, { status: 403 });
      }
      if (options.registerMode === "public-verify") {
        if (options.directVerifiedTokenOnRegister) {
          return Response.json({
            data: { token: `reg-tok-${username}`, email_verified: true },
          }, { status: 201 });
        }
        return Response.json({
          data: {
            id: `id-${username}`,
            username,
            email_verification_token: `verify-${username}`,
          },
        }, { status: 201 });
      }
      unverifiedUsers.add(username);
      const extra = options.registerMode === "unverified-with-flag"
        ? { email_verified: false, email_verification_sent: true }
        : {};
      return Response.json({
        data: { id: `pub-${username}`, username, ...extra },
      }, { status: 201 });
    }

    if (ctx.method === "POST" && ctx.path === "/api/v1/auth/email/verify") {
      verified.add(String(body.token ?? "").replace(/^verify-/, ""));
      return Response.json({ data: { verified: true } });
    }

    if (ctx.method === "POST" && ctx.path === "/api/v1/auth/login") {
      const login = String(body.login ?? "");
      if (options.rateLimitFirstHit && bump(`login:${login}`) === 1) {
        return rateLimit429();
      }
      if (options.requireEmailVerifyBeforeLogin) {
        assert(verified.has(login), "必须先完成邮箱验证再登录");
      }
      if (options.registerMode === "register-disabled") {
        return Response.json({
          data: {
            token: `temp-${login}`,
            user: { must_change_password: true },
          },
        });
      }
      if (
        options.registerMode === "unverified-with-flag" ||
        options.registerMode === "unverified-omit-flag"
      ) {
        const isUnverified = unverifiedUsers.has(login);
        return Response.json({
          data: {
            token: isUnverified ? `unverified-${login}` : `verified-${login}`,
            user: {
              must_change_password: false,
              email_verified: !isUnverified,
            },
          },
        });
      }
      return Response.json({
        data: {
          token: `login-tok-${login}`,
          user: { must_change_password: false },
        },
      });
    }

    if (ctx.method === "POST" && ctx.path === "/api/v1/auth/change-password") {
      assert(ctx.auth.startsWith("Bearer temp-"));
      const uname = ctx.auth.replace(/^Bearer temp-/, "");
      return Response.json({ data: { token: `clean-${uname}` } });
    }

    if (
      ctx.method === "POST" &&
      ctx.path === "/api/v1/admin/identity/users/import"
    ) {
      if (options.registerMode === "deny-all") {
        return new Response("forbidden", { status: 403 });
      }
      assert(ctx.auth === adminAuth, `unexpected admin auth: ${ctx.auth}`);
      const users = body.users as Array<{
        username: string;
        email: string;
        password: string;
      }>;
      for (const u of users) {
        if (unverifiedUsers.has(u.username)) {
          return Response.json(
            { message: `用户名已存在: ${u.username}` },
            { status: 400 },
          );
        }
      }
      const created = users.map((u, i) => ({
        id: `adm-${i}`,
        username: u.username,
        email: u.email,
        password: u.password,
      }));
      return Response.json({ data: created }, { status: 201 });
    }

    if (
      options.rateLimitFirstHit &&
      ctx.method === "POST" &&
      ctx.path.endsWith("/register") &&
      ctx.path.includes("/contests/")
    ) {
      if (bump(`contest-reg:${ctx.auth}`) === 1) return rateLimit429();
    }

    if (ctx.method === "POST" && ctx.path.endsWith("/submissions")) {
      if (
        options.registerMode === "unverified-with-flag" &&
        ctx.auth.startsWith("Bearer unverified-")
      ) {
        return Response.json(
          { code: "EMAIL_VERIFICATION_REQUIRED", message: "请先验证邮箱" },
          { status: 403 },
        );
      }
      if (options.registerMode === "register-disabled") {
        assert(ctx.auth.startsWith("Bearer clean-"));
      }
      options.onSubmitAuth?.(ctx.auth);
    }

    return undefined;
  };
}

/** live mock 压测便捷包装，统一填好 mock baseUrl 与低延迟参数。 */
export function runLiveLoad(
  overrides: Partial<LoadTestConfig> & Pick<LoadTestConfig, "fetchFn">,
): Promise<LoadTestReport> {
  return runContestLoadTest({
    mode: "live",
    baseUrl: "http://mock.local",
    aiProblemId: "P1",
    oiProblemId: "P2",
    burstWindowMs: 0,
    pollIntervalMs: 1,
    ...overrides,
  });
}
