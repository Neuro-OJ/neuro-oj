/**
 * 压测认证与多用户账号准备单元测试：公开注册、管理员开号回退、凭据文件与 429 退避重试。
 */

import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { createAuthRequestRunner } from "./contest-load-auth.ts";
import {
  createAuthFlowHandler,
  createMockContestFetch,
  registerStressCases,
  runLiveLoad,
  type StressTestCase,
} from "./mock_contest_server_helper.ts";

export const CASES: StressTestCase[] = [
  {
    name:
      "contest-load-test --live: --auto-register 通过公开注册与管理员开号获取多用户独立 Bearer Token",
    fn: async () => {
      // 场景 1：仅传 --auto-register，走公开注册 -> 邮箱验证 -> 登录
      const submitAuthsPublic = new Set<string>();
      const pubMock = createMockContestFetch({
        onRequest: createAuthFlowHandler({
          registerMode: "public-verify",
          requireEmailVerifyBeforeLogin: true,
          onSubmitAuth: (auth) => submitAuthsPublic.add(auth),
        }),
      });
      const pubReport = await runLiveLoad({
        autoRegister: true,
        versionId: "v1",
        priorityMix: { high: 0, medium: 1, low: 0 },
        users: 3,
        peakSubmissions: 6,
        fetchFn: pubMock.fetch,
      });
      assertEquals(pubReport.stats.succeeded, 6);
      assertEquals(submitAuthsPublic.size, 3);

      // 场景 2：公开注册 403 关闭时，自动回退管理员批量开号 + 登录 + 强制改密
      const submitAuthsAdminFallback = new Set<string>();
      const admMock = createMockContestFetch({
        onRequest: createAuthFlowHandler({
          registerMode: "register-disabled",
          adminToken: "jwt-admin",
          onSubmitAuth: (auth) => submitAuthsAdminFallback.add(auth),
        }),
      });
      const admReport = await runLiveLoad({
        adminToken: "jwt-admin",
        versionId: "v1",
        priorityMix: { high: 0, medium: 1, low: 0 },
        users: 3,
        peakSubmissions: 6,
        fetchFn: admMock.fetch,
      });
      assertEquals(admReport.stats.succeeded, 6);
      assertEquals(submitAuthsAdminFallback.size, 3);
    },
  },
  {
    name:
      "contest-load-test --live: 缺少独立凭据且未启用 --allow-shared-user 时拒绝假多用户并发",
    fn: async () => {
      const denyAllMock = createMockContestFetch({
        onRequest: createAuthFlowHandler({ registerMode: "deny-all" }),
      });

      // 未显式允许共享单账号且无法获取独立账号时必须报错
      await assertRejects(
        () =>
          runLiveLoad({
            adminToken: "jwt-admin",
            versionId: "v1",
            priorityMix: { high: 0, medium: 1, low: 0 },
            users: 3,
            peakSubmissions: 3,
            fetchFn: denyAllMock.fetch,
          }),
        Error,
      );

      // 显式提供的 userTokens 数量少于 users 且未允许共享时同样报错
      await assertRejects(
        () =>
          runLiveLoad({
            userTokens: ["only-one"],
            versionId: "v1",
            priorityMix: { high: 0, medium: 1, low: 0 },
            users: 3,
            peakSubmissions: 3,
            fetchFn: denyAllMock.fetch,
          }),
        Error,
      );

      // 显式传入 allowSharedUser: true 后放行
      const sharedReport = await runLiveLoad({
        adminToken: "jwt-admin",
        allowSharedUser: true,
        versionId: "v1",
        priorityMix: { high: 0, medium: 1, low: 0 },
        users: 3,
        peakSubmissions: 3,
        fetchFn: denyAllMock.fetch,
      });
      assertEquals(sharedReport.stats.succeeded, 3);
    },
  },
  {
    name:
      "contest-load-test --live: 支持 --user-credentials-file（token 与 login/password）",
    fn: async () => {
      const credFile = await Deno.makeTempFile({ suffix: ".json" });
      try {
        await Deno.writeTextFile(
          credFile,
          JSON.stringify([
            { token: "file-tok-0" },
            { login: "user_one", password: "Password123!" },
          ]),
        );
        const submitAuths = new Set<string>();
        const mock = createMockContestFetch({
          onRequest: createAuthFlowHandler({
            registerMode: "public-verify",
            onSubmitAuth: (auth) => submitAuths.add(auth),
          }),
        });

        const report = await runLiveLoad({
          userCredentialsFile: credFile,
          versionId: "v1",
          priorityMix: { high: 0, medium: 1, low: 0 },
          users: 2,
          peakSubmissions: 4,
          fetchFn: mock.fetch,
        });
        assertEquals(report.stats.succeeded, 4);
        assertEquals(
          submitAuths,
          new Set(["Bearer file-tok-0", "Bearer login-tok-user_one"]),
        );
      } finally {
        await Deno.remove(credFile);
      }
    },
  },
  {
    name:
      "contest-load-auth: 登录、注册与竞赛报名遇 429 + Retry-After: 0 后退避重试成功",
    fn: async () => {
      const hitCounts = new Map<string, number>();
      const mock = createMockContestFetch({
        contestId: "c-rl",
        onRequest: createAuthFlowHandler({
          registerMode: "public-verify",
          directVerifiedTokenOnRegister: true,
          rateLimitFirstHit: true,
          hitCounts,
        }),
      });

      const report = await runLiveLoad({
        userCredentials: [{ login: "u_cred_1", password: "Password123!" }],
        autoRegister: true,
        authPaceMs: 0,
        authMaxRetries: 3,
        contestId: "c-rl",
        oiProblemId: "P1",
        contestVersionId: "v-c1",
        priorityMix: { high: 1, medium: 0, low: 0 },
        users: 2,
        peakSubmissions: 2,
        fetchFn: mock.fetch,
      });

      assertEquals(report.stats.succeeded, 2);
      assertEquals(hitCounts.get("login:u_cred_1"), 2);
      assertEquals(hitCounts.get("register"), 2);
      assertEquals(hitCounts.get("contest-reg:Bearer login-tok-u_cred_1"), 2);

      // maxRetries=0 时保留 429 响应不无限重试
      const noRetryRunner = createAuthRequestRunner(
        () =>
          Promise.resolve(
            new Response("still limited", {
              status: 429,
              headers: { "Retry-After": "0" },
            }),
          ),
        { paceMs: 0, maxRetries: 0 },
      );
      const res429 = await noRetryRunner("http://mock.local/api/v1/auth/login");
      assertEquals(res429.status, 429);
      await res429.body?.cancel();
    },
  },
  {
    name:
      "contest-load-auth: 非 E2E 公开注册缺少验证令牌且登录返回 email_verified=false 时回退管理员开号",
    fn: async () => {
      const submittedAuths = new Set<string>();
      const mock = createMockContestFetch({
        onRequest: createAuthFlowHandler({
          registerMode: "unverified-with-flag",
          adminToken: "jwt-admin",
          onSubmitAuth: (auth) => submittedAuths.add(auth),
        }),
      });

      const report = await runLiveLoad({
        adminToken: "jwt-admin",
        versionId: "v1",
        priorityMix: { high: 0, medium: 1, low: 0 },
        users: 2,
        peakSubmissions: 4,
        pollIntervalMs: 5,
        fetchFn: mock.fetch,
      });

      assertEquals(report.stats.totalSubmissions, 4);
      assertEquals(report.stats.succeeded, 4);
      assertEquals(submittedAuths.size, 2);
      for (const a of submittedAuths) {
        assert(a.startsWith("Bearer verified-"));
      }
    },
  },
  {
    name:
      "contest-load-auth: 公开注册省略 email_verified 且登录返回 email_verified=false 时拒绝接收并回退管理员开号",
    fn: async () => {
      const submittedAuths = new Set<string>();
      const mock = createMockContestFetch({
        onRequest: createAuthFlowHandler({
          registerMode: "unverified-omit-flag",
          adminToken: "jwt-admin",
          onSubmitAuth: (auth) => submittedAuths.add(auth),
        }),
      });

      const report = await runLiveLoad({
        adminToken: "jwt-admin",
        versionId: "v1",
        priorityMix: { high: 0, medium: 1, low: 0 },
        users: 2,
        peakSubmissions: 2,
        pollIntervalMs: 5,
        fetchFn: mock.fetch,
      });

      assertEquals(report.stats.succeeded, 2);
      assertEquals(submittedAuths.size, 2);
      for (const a of submittedAuths) {
        assert(a.startsWith("Bearer verified-"));
      }
    },
  },
];

registerStressCases(CASES);
