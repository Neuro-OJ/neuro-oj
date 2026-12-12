import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { eq } from "drizzle-orm";
import { createApp } from "../../app.ts";
import { getDb } from "../../shared/db/connection.ts";
import {
  domainMemberships,
  domains,
  judgeTaskLeases,
  problems,
  selfTests,
  users,
} from "../../shared/db/schema.ts";
import { signToken } from "../../modules/access/identity/index.ts";
import {
  initRedisForTest,
  jsonRequest,
  problemExecutionForTest,
  publishBaselineVersionForTest,
} from "../../../tests/helper.ts";
import { resetDbForTest } from "../../../tests/helpers/db.ts";
import { requiredOfficialImageVersion } from "../../shared/judge/official-images.ts";
import {
  _setBeforeCompletePersistHookForTest,
  _setBeforeReclaimUpdateHookForTest,
  _setEnqueueJudgeLeaseHookForTest,
  cancelJudgeLeaseByRunId,
  enqueueJudgeLease,
  reclaimExpiredJudgeLeases,
  registerJudgeLeaseCallbacks,
} from "./leases.ts";
import {
  buildDeployCommands,
  ensureBuiltinJudgeNode,
  isBuiltinJudgeTokenPlaceholder,
  resolveJudgeAgentImageTag,
} from "./service.ts";
import type { JudgeTask } from "../../modules/evaluations/types/index.ts";

const TEAM_DOMAIN_CONFIG = {
  access: "public" as const,
  discoverable: true,
  join_policy: "open" as const,
};

async function seedDomainsAndUsers() {
  await resetDbForTest();
  await initRedisForTest();
  const db = getDb();
  const now = new Date().toISOString();

  const adminId = crypto.randomUUID();
  const ownerAId = crypto.randomUUID();
  const ownerBId = crypto.randomUUID();
  const memberAId = crypto.randomUUID();

  await db.insert(users).values([
    {
      id: adminId,
      username: "jn_admin",
      email: "jn_admin@test.local",
      password_hash: "x",
      role: "admin",
      created_at: now,
      updated_at: now,
    },
    {
      id: ownerAId,
      username: "jn_owner_a",
      email: "jn_owner_a@test.local",
      password_hash: "x",
      role: "user",
      created_at: now,
      updated_at: now,
    },
    {
      id: ownerBId,
      username: "jn_owner_b",
      email: "jn_owner_b@test.local",
      password_hash: "x",
      role: "user",
      created_at: now,
      updated_at: now,
    },
    {
      id: memberAId,
      username: "jn_member_a",
      email: "jn_member_a@test.local",
      password_hash: "x",
      role: "user",
      created_at: now,
      updated_at: now,
    },
  ]);

  const domainAId = crypto.randomUUID();
  const domainBId = crypto.randomUUID();
  await db.insert(domains).values([
    {
      id: domainAId,
      slug: "alpha-lab",
      name: "Alpha Lab",
      description: "",
      status: "active",
      owner_id: ownerAId,
      preset: "team",
      configuration: TEAM_DOMAIN_CONFIG,
      created_at: now,
      updated_at: now,
    },
    {
      id: domainBId,
      slug: "beta-lab",
      name: "Beta Lab",
      description: "",
      status: "active",
      owner_id: ownerBId,
      preset: "team",
      configuration: TEAM_DOMAIN_CONFIG,
      created_at: now,
      updated_at: now,
    },
  ]);

  await db.insert(domainMemberships).values([
    {
      id: crypto.randomUUID(),
      domain_id: domainAId,
      user_id: ownerAId,
      status: "active",
      role: "member",
      joined_at: now,
    },
    {
      id: crypto.randomUUID(),
      domain_id: domainAId,
      user_id: memberAId,
      status: "active",
      role: "member",
      joined_at: now,
    },
    {
      id: crypto.randomUUID(),
      domain_id: domainBId,
      user_id: ownerBId,
      status: "active",
      role: "member",
      joined_at: now,
    },
  ]);

  return {
    adminId,
    ownerAId,
    ownerBId,
    memberAId,
    domainAId,
    domainBId,
    adminToken: await signToken({ sub: adminId, role: "admin" }),
    ownerAToken: await signToken({ sub: ownerAId, role: "user" }),
    ownerBToken: await signToken({ sub: ownerBId, role: "user" }),
    memberAToken: await signToken({ sub: memberAId, role: "user" }),
  };
}

function makeOiTask(overrides: Partial<JudgeTask> = {}): JudgeTask {
  const runId = overrides.run_id ?? crypto.randomUUID();
  return {
    scheduling_version: 1,
    resource_pool: "oi-native",
    evaluation_protocol_version: 3,
    task_kind: "submission",
    run_id: runId,
    attempt_id: runId,
    problem_version_id: crypto.randomUUID(),
    submission_id: overrides.submission_id ?? crypto.randomUUID(),
    problem_id: crypto.randomUUID(),
    user_id: overrides.user_id ?? crypto.randomUUID(),
    priority: "medium",
    submission_mode: "code",
    judge_type: "oi",
    download_url:
      "noj-download://base64?data=&checksum_sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    language: "cc",
    code: "int main(){return 0;}",
    rejudge_seq: 0,
    runtime_config: {
      backend: "native",
      scoring_version: 2,
      languages: ["cc"],
      time_limit_ms: 1000,
      memory_limit_mb: 256,
      checker: { type: "default" },
      subtasks: [{
        id: "s1",
        score: 100,
        scoring: "sum",
        cases: [{ id: "1", input: "1.in", output: "1.out" }],
      }],
    },
    ...overrides,
  };
}

Deno.test({
  name:
    "judge-nodes: 域专属节点免审批即建即用、多域双向授权共享、全平台权限隔离",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const f = await seedDomainsAndUsers();
    const app = createApp();

    // 1. 普通域成员无法创建节点
    const forbiddenCreate = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      {
        method: "POST",
        token: f.memberAToken,
        body: { name: "unauthorized-node" },
      },
    );
    assertEquals(forbiddenCreate.status, 403);

    // 2. 域 A 管理员创建域专属节点：免平台审批、立即可用、返回一次性明文令牌与部署命令；
    //    校验 slug 仅允许常见 ASCII 字符（拒绝中文/空格/特殊符号）
    const badSlugResp = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      {
        method: "POST",
        token: f.ownerAToken,
        body: {
          name: "Alpha OI Runner",
          slug: "我的评测机 01",
          allowed_pools: ["oi-native"],
        },
      },
    );
    assertEquals(badSlugResp.status, 400);

    const createResp = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      {
        method: "POST",
        token: f.ownerAToken,
        body: {
          name: "Alpha OI Runner",
          slug: "alpha-oi-1",
          allowed_pools: ["oi-native"],
        },
      },
    );
    assertEquals(createResp.status, 201);
    const created = (await createResp.json()).data;
    // 域专属节点创建即自动生成有效域授权（无需平台审批），节点本身等待首次握手激活
    assertEquals(created.node.status, "pending");
    assertEquals(created.node.slug, "alpha-oi-1");

    // 同域重复 slug 被拒（409）
    const dupSlugResp = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      {
        method: "POST",
        token: f.ownerAToken,
        body: {
          name: "Alpha OI Runner 2",
          slug: "ALPHA-OI-1",
          allowed_pools: ["oi-native"],
        },
      },
    );
    assertEquals(dupSlugResp.status, 409);
    assertEquals(created.node.owner_type, "domain");
    assertEquals(created.node.scope, "domains");
    assert(created.node_token.startsWith("noj_jn_"));
    assert(created.deploy_commands.pull_images.length >= 1);
    assertEquals(created.node.grants.length, 1);
    assertEquals(created.node.grants[0].grant_status, "active");

    const nodeId = created.node.id as string;

    // 3. 列表接口绝不回显明文令牌
    const listResp = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      { token: f.ownerAToken },
    );
    assertEquals(listResp.status, 200);
    const listed = (await listResp.json()).data;
    assertEquals(listed.nodes.length, 1);
    assertEquals("node_token" in listed.nodes[0], false);

    // 4. 域 A 管理员将节点共享给域 B（不同管理员）：先进入 pending_domain，经域 B 同意后生效
    const shareResp = await jsonRequest(
      app,
      `/api/v1/domains/alpha-lab/judge-nodes/${nodeId}/grants`,
      {
        method: "POST",
        token: f.ownerAToken,
        body: { target_domain: "beta-lab", allowed_pools: ["oi-native"] },
      },
    );
    assertEquals(shareResp.status, 201);
    const grant = (await shareResp.json()).data;
    assertEquals(grant.grant_status, "pending_domain");

    // 4.1 域 B 在接受前可在列表中看到 pending_invitations，且待审批节点尚未进入可用 nodes 列表
    const betaListBeforeResp = await jsonRequest(
      app,
      "/api/v1/domains/beta-lab/judge-nodes",
      { token: f.ownerBToken },
    );
    assertEquals(betaListBeforeResp.status, 200);
    const betaListBefore = (await betaListBeforeResp.json()).data;
    assertEquals(betaListBefore.nodes.length, 0);
    assertEquals(betaListBefore.pending_invitations.length, 1);
    assertEquals(betaListBefore.pending_invitations[0].id, grant.id);
    assertEquals(
      betaListBefore.pending_invitations[0].node_name,
      "Alpha OI Runner",
    );
    assertEquals(
      betaListBefore.pending_invitations[0].owner_domain_slug,
      "alpha-lab",
    );

    // 4.2 跨域 URL 作用域隔离：在 beta-lab 路由下修改属于 alpha-lab 的节点必须返回 404
    const crossDomainPatch = await jsonRequest(
      app,
      `/api/v1/domains/beta-lab/judge-nodes/${nodeId}`,
      {
        method: "PATCH",
        token: f.ownerBToken,
        body: { name: "hijacked" },
      },
    );
    assertEquals(crossDomainPatch.status, 404);

    const acceptResp = await jsonRequest(
      app,
      `/api/v1/domains/beta-lab/judge-nodes/grants/${grant.id}/accept`,
      { method: "POST", token: f.ownerBToken },
    );
    assertEquals(acceptResp.status, 200);
    assertEquals((await acceptResp.json()).data.grant_status, "active");

    // 5. 域管理员无权将节点设为全平台通用（仅平台 admin 允许）
    const forbidGlobal = await jsonRequest(
      app,
      `/api/v1/admin/judge-nodes/${nodeId}/global`,
      { method: "PUT", token: f.ownerAToken, body: { enabled: true } },
    );
    assertEquals(forbidGlobal.status, 403);

    // 6. 平台管理员可将节点升级为全平台通用
    const okGlobal = await jsonRequest(
      app,
      `/api/v1/admin/judge-nodes/${nodeId}/global`,
      { method: "PUT", token: f.adminToken, body: { enabled: true } },
    );
    assertEquals(okGlobal.status, 200);
    assertEquals((await okGlobal.json()).data.scope, "global");

    // 7. 撤销域 B 授权后，若节点恢复为 domains 作用域，域 B 列表不得再看到已撤销节点
    const revokeResp = await jsonRequest(
      app,
      `/api/v1/domains/beta-lab/judge-nodes/${nodeId}/grants/${f.domainBId}`,
      { method: "DELETE", token: f.ownerBToken },
    );
    assertEquals(revokeResp.status, 204);

    const demoteResp = await jsonRequest(
      app,
      `/api/v1/admin/judge-nodes/${nodeId}/global`,
      { method: "PUT", token: f.adminToken, body: { enabled: false } },
    );
    assertEquals(demoteResp.status, 200);

    const betaListAfterResp = await jsonRequest(
      app,
      "/api/v1/domains/beta-lab/judge-nodes",
      { token: f.ownerBToken },
    );
    assertEquals(betaListAfterResp.status, 200);
    const betaListAfter = (await betaListAfterResp.json()).data;
    assertEquals(betaListAfter.nodes.length, 0);
    assertEquals(betaListAfter.pending_invitations.length, 0);
  },
});

Deno.test({
  name: "judge-nodes: 镜像正式版强校验、域隔离调度、防伪造结果与租约回收",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const f = await seedDomainsAndUsers();
    const app = createApp();
    const requiredVer = requiredOfficialImageVersion() ?? "v0.11.0";
    const goodOiImage = `ghcr.io/neuro-oj/noj-oi-cpp:${requiredVer}`;
    const rcOiImage = `ghcr.io/neuro-oj/noj-oi-cpp:${requiredVer}-rc.1`;

    // 创建域 A 专属节点与平台全局节点
    const nodeAResp = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      {
        method: "POST",
        token: f.ownerAToken,
        body: { name: "Alpha Judge", allowed_pools: ["oi-native"] },
      },
    );
    const { node: nodeA, node_token: tokenA } = (await nodeAResp.json()).data;

    const globalResp = await jsonRequest(app, "/api/v1/admin/judge-nodes", {
      method: "POST",
      token: f.adminToken,
      body: { name: "Platform Global", scope: "global" },
    });
    const { node_token: tokenGlobal } = (await globalResp.json()).data;

    // 把域 A 策略设为 dedicated_only，验证平台全局节点绝不能领走域 A 任务
    const policyResp = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-policy",
      {
        method: "PUT",
        token: f.ownerAToken,
        body: { routing_mode: "dedicated_only" },
      },
    );
    assertEquals(policyResp.status, 200);

    // 节点 A 先携带不合规的 -rc 镜像握手 → 轮询应被拒（204）
    const badHandshake = await jsonRequest(
      app,
      "/api/v1/judge-agent/handshake",
      {
        method: "POST",
        token: tokenA,
        body: {
          judge_version: "0.11.0",
          pools: ["oi-native"],
          max_concurrent: 2,
          official_images: { "noj-oi-cpp": [rcOiImage] },
        },
      },
    );
    assertEquals(badHandshake.status, 200);

    const userId = f.memberAId;
    const task1 = makeOiTask({ user_id: userId });
    const expectedSha =
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const task2 = makeOiTask({
      user_id: userId,
      download_url:
        `noj-download://local?path=/tmp/support.zip&checksum_sha256=${expectedSha}`,
    });
    // task1 为 OI 内联 base64（无 support_storage_url），领单后必须保持 base64 不被改写；
    // task2 携带 support_storage_url，领单后必须改写为相对路径 noj-download://agent 且保留 checksum_sha256。
    await enqueueJudgeLease({ domainId: f.domainAId, task: task1 });
    await enqueueJudgeLease({
      domainId: f.domainAId,
      task: task2,
      supportStorageUrl: "noj-storage://local/support-fixture.zip",
    });

    // -rc 镜像节点无法领到任务
    const pollRc = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: tokenA,
      body: { wait_ms: 0 },
    });
    assertEquals(pollRc.status, 204);

    // 平台全局节点持有合规镜像，但域 A 策略为 dedicated_only，也不能领走域 A 任务
    await jsonRequest(app, "/api/v1/judge-agent/handshake", {
      method: "POST",
      token: tokenGlobal,
      body: {
        judge_version: "0.11.0",
        pools: ["oi-native"],
        max_concurrent: 2,
        official_images: { "noj-oi-cpp": [goodOiImage] },
      },
    });
    const pollGlobal = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: tokenGlobal,
      body: { wait_ms: 0 },
    });
    assertEquals(pollGlobal.status, 204);

    // 节点 A 上报最新正式版官方镜像后，成功领到 task1
    await jsonRequest(app, "/api/v1/judge-agent/heartbeat", {
      method: "POST",
      token: tokenA,
      body: {
        judge_version: "0.11.0",
        pools: ["oi-native"],
        max_concurrent: 2,
        official_images: { "noj-oi-cpp": [goodOiImage] },
      },
    });
    const poll1 = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: tokenA,
      body: { wait_ms: 0 },
    });
    assertEquals(poll1.status, 200);
    const leased1 = (await poll1.json()).data;
    assertEquals(leased1.task.submission_id, task1.submission_id);
    assert(
      (leased1.task.download_url as string).startsWith(
        "noj-download://base64?",
      ),
      "OI 内联 base64 自测/任务不得被误改写为代理下载 URL",
    );

    // 同一用户的第二个任务 task2 受每用户并发互斥约束，不能在 task1 未完成前被领走
    const poll2 = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: tokenA,
      body: { wait_ms: 0 },
    });
    assertEquals(poll2.status, 204);

    // 防伪造校验 1：跨节点提交结果被拒（403）
    const forgeNode = await jsonRequest(
      app,
      `/api/v1/judge-agent/leases/${leased1.lease_id}/result`,
      {
        method: "POST",
        token: tokenGlobal,
        headers: { "X-Lease-Token": leased1.lease_token },
        body: {
          submission_id: task1.submission_id,
          status: "accepted",
          score: 100,
          output: "",
          details: {},
        },
      },
    );
    assertEquals(forgeNode.status, 403);

    // 防伪造校验 2：错误的 X-Lease-Token 被拒（403）
    const forgeToken = await jsonRequest(
      app,
      `/api/v1/judge-agent/leases/${leased1.lease_id}/result`,
      {
        method: "POST",
        token: tokenA,
        headers: { "X-Lease-Token": "noj_jl_wrong" },
        body: {
          submission_id: task1.submission_id,
          status: "accepted",
          score: 100,
          output: "",
          details: {},
        },
      },
    );
    assertEquals(forgeToken.status, 403);

    // 防伪造校验 3：篡改 submission_id 被拒（400）
    const forgeSub = await jsonRequest(
      app,
      `/api/v1/judge-agent/leases/${leased1.lease_id}/result`,
      {
        method: "POST",
        token: tokenA,
        headers: { "X-Lease-Token": leased1.lease_token },
        body: {
          submission_id: task2.submission_id,
          status: "accepted",
          score: 100,
          output: "",
          details: {},
        },
      },
    );
    assertEquals(forgeSub.status, 400);

    // 取消信号通过心跳下发给持租节点
    await cancelJudgeLeaseByRunId(task1.run_id!);
    const hbCancel = await jsonRequest(app, "/api/v1/judge-agent/heartbeat", {
      method: "POST",
      token: tokenA,
      body: {
        judge_version: "0.11.0",
        pools: ["oi-native"],
        max_concurrent: 2,
        official_images: { "noj-oi-cpp": [goodOiImage] },
        active_lease_ids: [leased1.lease_id],
      },
    });
    assertEquals(hbCancel.status, 200);
    const hbBody = (await hbCancel.json()).data;
    assertEquals(hbBody.cancelled_lease_ids, [leased1.lease_id]);

    // 过期租约回收：task1 已被取消，现在节点 A 领走 task2 并模拟租约过期，回收后重回 queued
    const poll2After = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: tokenA,
      body: { wait_ms: 0 },
    });
    assertEquals(poll2After.status, 200);
    const leased2 = (await poll2After.json()).data;
    assertEquals(leased2.task.submission_id, task2.submission_id);
    const agentUrl = leased2.task.download_url as string;
    assert(
      agentUrl.startsWith("noj-download://agent?"),
      `携带 support_storage_url 的任务应改写为代理 URL，实际为 ${agentUrl}`,
    );
    const parsedAgentParams = new URLSearchParams(
      agentUrl.slice("noj-download://agent?".length),
    );
    assertEquals(
      parsedAgentParams.get("path"),
      `/api/v1/judge-agent/leases/${leased2.lease_id}/assets/support`,
    );
    assertEquals(parsedAgentParams.get("checksum_sha256"), expectedSha);

    await getDb()
      .update(judgeTaskLeases)
      .set({ lease_expires_at: new Date(Date.now() - 5_000).toISOString() })
      .where(eq(judgeTaskLeases.id, leased2.lease_id));
    const reclaimed = await reclaimExpiredJudgeLeases();
    assertEquals(reclaimed.requeued, 1);

    const [afterReclaim] = await getDb()
      .select()
      .from(judgeTaskLeases)
      .where(eq(judgeTaskLeases.id, leased2.lease_id));
    assertEquals(afterReclaim.status, "queued");
    assertEquals(afterReclaim.node_id, null);
    assertEquals(nodeA.owner_type, "domain");
  },
});

Deno.test({
  name:
    "judge-nodes: 域顶部虚拟系统横幅（过时停单 / 过渡期预热 / 按角色显隐按钮 / 自动消失）",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const f = await seedDomainsAndUsers();
    const app = createApp();
    const prevVer = Deno.env.get("NOJ_OFFICIAL_IMAGE_VERSION");
    const prevNext = Deno.env.get("NOJ_NEXT_OFFICIAL_IMAGE_VERSION");
    const prevDeadline = Deno.env.get("NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE");
    try {
      Deno.env.set("NOJ_OFFICIAL_IMAGE_VERSION", "v0.11.0");
      Deno.env.delete("NOJ_NEXT_OFFICIAL_IMAGE_VERSION");
      Deno.env.delete("NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE");

      // 1. 纯平台兜底、无自建节点的域 beta-lab 不显示系统横幅
      const betaBanner = await jsonRequest(
        app,
        "/api/v1/domains/beta-lab/announcements/banner",
        { token: f.ownerBToken },
      );
      assertEquals(betaBanner.status, 200);
      assertEquals((await betaBanner.json()).system_banners, []);

      // 2. 域 A 接入自建节点，先上报旧镜像 v0.10.0 → 触发 error 横幅
      const createdResp = await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/judge-nodes",
        {
          method: "POST",
          token: f.ownerAToken,
          body: {
            name: "Alpha Banner Runner",
            slug: "alpha-banner-1",
            allowed_pools: ["oi-native"],
          },
        },
      );
      const { node_token: tokenA } = (await createdResp.json()).data;
      await jsonRequest(app, "/api/v1/judge-agent/handshake", {
        method: "POST",
        token: tokenA,
        body: {
          judge_version: "0.11.0",
          pools: ["oi-native"],
          max_concurrent: 2,
          official_images: {
            "noj-oi-cpp": ["ghcr.io/neuro-oj/noj-oi-cpp:v0.10.0"],
          },
        },
      });

      // 2a. 域管理员看到 error 横幅且带跳转链接
      const adminOutdated = await (await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/announcements/banner",
        { token: f.ownerAToken },
      )).json();
      assertEquals(adminOutdated.system_banners.length, 1);
      assertEquals(
        adminOutdated.system_banners[0].kind,
        "judge_image_outdated",
      );
      assertEquals(adminOutdated.system_banners[0].severity, "error");
      assertEquals(adminOutdated.system_banners[0].dismissible, false);
      assertEquals(
        adminOutdated.system_banners[0].action_to,
        "/d/alpha-lab/settings/judges",
      );

      // 2b. 普通域成员也能看到提醒横幅，但隐藏管理跳转按钮防 403
      const memberOutdated = await (await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/announcements/banner",
        { token: f.memberAToken },
      )).json();
      assertEquals(memberOutdated.system_banners.length, 1);
      assertEquals(memberOutdated.system_banners[0].action_to, null);
      assertEquals(memberOutdated.system_banners[0].action_label, null);

      // 3. 节点拉取 v0.11.0 后横幅自动消失；开启过渡期预告 v0.12.0 后切换为 warning 横幅
      await jsonRequest(app, "/api/v1/judge-agent/heartbeat", {
        method: "POST",
        token: tokenA,
        body: {
          judge_version: "0.11.0",
          pools: ["oi-native"],
          max_concurrent: 2,
          official_images: {
            "noj-oi-cpp": ["ghcr.io/neuro-oj/noj-oi-cpp:v0.11.0"],
          },
        },
      });
      const readyBanner = await (await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/announcements/banner",
        { token: f.ownerAToken },
      )).json();
      assertEquals(readyBanner.system_banners, []);

      Deno.env.set("NOJ_NEXT_OFFICIAL_IMAGE_VERSION", "v0.12.0");
      Deno.env.set("NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE", "2026-12-05 23:59");
      const warmupBanner = await (await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/announcements/banner",
        { token: f.ownerAToken },
      )).json();
      assertEquals(warmupBanner.system_banners.length, 1);
      assertEquals(warmupBanner.system_banners[0].kind, "judge_image_warmup");
      assertEquals(warmupBanner.system_banners[0].severity, "warning");
      assert(
        (warmupBanner.system_banners[0].message as string).includes(
          "2026-12-05 23:59",
        ),
      );

      // 4. 节点提前预拉取 v0.12.0 并上报心跳后，过渡期横幅也自动消失
      await jsonRequest(app, "/api/v1/judge-agent/heartbeat", {
        method: "POST",
        token: tokenA,
        body: {
          judge_version: "0.11.0",
          pools: ["oi-native"],
          max_concurrent: 2,
          official_images: {
            "noj-oi-cpp": [
              "ghcr.io/neuro-oj/noj-oi-cpp:v0.11.0",
              "ghcr.io/neuro-oj/noj-oi-cpp:v0.12.0",
            ],
          },
        },
      });
      const prePulledBanner = await (await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/announcements/banner",
        { token: f.ownerAToken },
      )).json();
      assertEquals(prePulledBanner.system_banners, []);
    } finally {
      if (prevVer === undefined) Deno.env.delete("NOJ_OFFICIAL_IMAGE_VERSION");
      else Deno.env.set("NOJ_OFFICIAL_IMAGE_VERSION", prevVer);
      if (prevNext === undefined) {
        Deno.env.delete("NOJ_NEXT_OFFICIAL_IMAGE_VERSION");
      } else Deno.env.set("NOJ_NEXT_OFFICIAL_IMAGE_VERSION", prevNext);
      if (prevDeadline === undefined) {
        Deno.env.delete("NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE");
      } else Deno.env.set("NOJ_NEXT_OFFICIAL_IMAGE_DEADLINE", prevDeadline);
    }
  },
});

Deno.test({
  name:
    "judge-nodes: 队列准入过滤前置，离线 dedicated_only 与单用户积压不造成队头阻塞",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const f = await seedDomainsAndUsers();
    const app = createApp();
    const requiredVer = requiredOfficialImageVersion() ?? "v0.11.0";
    const goodOiImage = `ghcr.io/neuro-oj/noj-oi-cpp:${requiredVer}`;

    // 域 A 设为 dedicated_only 且暂无在线节点
    const policyResp = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-policy",
      {
        method: "PUT",
        token: f.ownerAToken,
        body: { routing_mode: "dedicated_only" },
      },
    );
    assertEquals(policyResp.status, 200);

    // 平台全局节点上线并持合规镜像
    const globalResp = await jsonRequest(app, "/api/v1/admin/judge-nodes", {
      method: "POST",
      token: f.adminToken,
      body: { name: "Platform Global", scope: "global" },
    });
    const { node_token: tokenGlobal } = (await globalResp.json()).data;
    const hsGlobal = await jsonRequest(app, "/api/v1/judge-agent/handshake", {
      method: "POST",
      token: tokenGlobal,
      body: {
        judge_version: "0.11.0",
        pools: ["oi-native"],
        max_concurrent: 4,
        official_images: { "noj-oi-cpp": [goodOiImage] },
      },
    });
    assertEquals(hsGlobal.status, 200);

    // 先在域 A 入队 60 条平台节点无权执行的 dedicated_only 任务，随后在域 B 入队 1 条可回退平台任务
    for (let i = 0; i < 60; i++) {
      await enqueueJudgeLease({
        domainId: f.domainAId,
        task: makeOiTask({ user_id: crypto.randomUUID() }),
      });
    }
    const domainBTask = makeOiTask({ user_id: f.ownerBId });
    await enqueueJudgeLease({ domainId: f.domainBId, task: domainBTask });

    // 平台全局节点必须绕过前 60 条不可服务任务，立即领到域 B 的第 61 条任务
    const pollGlobal = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: tokenGlobal,
      body: { wait_ms: 0 },
    });
    assertEquals(pollGlobal.status, 200);
    const leasedB = (await pollGlobal.json()).data;
    assertEquals(leasedB.task.submission_id, domainBTask.submission_id);

    // 场景 2：域 A 专属节点上线后，同一用户已有 1 条在途 + 55 条排队，不得阻塞其他用户排在第 56 位的任务
    await getDb().delete(judgeTaskLeases);
    const nodeAResp = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      {
        method: "POST",
        token: f.ownerAToken,
        body: { name: "Alpha Dedicated", allowed_pools: ["oi-native"] },
      },
    );
    const { node_token: tokenA } = (await nodeAResp.json()).data;
    await jsonRequest(app, "/api/v1/judge-agent/handshake", {
      method: "POST",
      token: tokenA,
      body: {
        judge_version: "0.11.0",
        pools: ["oi-native"],
        max_concurrent: 4,
        official_images: { "noj-oi-cpp": [goodOiImage] },
      },
    });

    const floodedUserId = f.memberAId;
    const otherUserId = f.ownerAId;
    const firstFloodTask = makeOiTask({ user_id: floodedUserId });
    await enqueueJudgeLease({ domainId: f.domainAId, task: firstFloodTask });

    const pollFirst = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: tokenA,
      body: { wait_ms: 0 },
    });
    assertEquals(pollFirst.status, 200);
    assertEquals(
      (await pollFirst.json()).data.task.submission_id,
      firstFloodTask.submission_id,
    );

    for (let i = 0; i < 55; i++) {
      await enqueueJudgeLease({
        domainId: f.domainAId,
        task: makeOiTask({ user_id: floodedUserId }),
      });
    }
    const otherUserTask = makeOiTask({ user_id: otherUserId });
    await enqueueJudgeLease({ domainId: f.domainAId, task: otherUserTask });

    const pollOther = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: tokenA,
      body: { wait_ms: 0 },
    });
    assertEquals(pollOther.status, 200);
    assertEquals(
      (await pollOther.json()).data.task.submission_id,
      otherUserTask.submission_id,
    );
  },
});

Deno.test({
  name: "judge-nodes: 并发入队同一 run_id 原子去重（跨副本恢复不产生重复租约）",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const f = await seedDomainsAndUsers();
    const sharedRunId = crypto.randomUUID();
    const sharedTask = makeOiTask({
      run_id: sharedRunId,
      attempt_id: sharedRunId,
      user_id: f.memberAId,
    });

    // 通过屏障让 6 个并发调用同时越过前置入口并竞争落库
    const concurrency = 6;
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    _setEnqueueJudgeLeaseHookForTest(async () => {
      arrived++;
      if (arrived === concurrency) releaseBarrier();
      await barrier;
    });

    try {
      const results = await Promise.all(
        Array.from({ length: concurrency }, () =>
          enqueueJudgeLease({
            domainId: f.domainAId,
            task: sharedTask,
          })),
      );
      const createdCount = results.filter((r) => !r.alreadyEnqueued).length;
      const dedupedCount = results.filter((r) => r.alreadyEnqueued).length;
      assertEquals(createdCount, 1);
      assertEquals(dedupedCount, concurrency - 1);

      const distinctLeaseIds = new Set(results.map((r) => r.leaseId));
      assertEquals(distinctLeaseIds.size, 1);

      const rows = await getDb()
        .select()
        .from(judgeTaskLeases)
        .where(eq(judgeTaskLeases.run_id, sharedRunId));
      assertEquals(rows.length, 1);
      assertEquals(rows[0].id, results[0].leaseId);
    } finally {
      _setEnqueueJudgeLeaseHookForTest(null);
    }

    // 取消活动租约后，部分唯一索引不再阻塞同 run_id 后续合法重建
    await cancelJudgeLeaseByRunId(sharedRunId);
    const reEnqueued = await enqueueJudgeLease({
      domainId: f.domainAId,
      task: sharedTask,
    });
    assertEquals(reEnqueued.alreadyEnqueued, false);
  },
});

Deno.test({
  name:
    "judge-nodes: 过期租约回收复验过期时间与租约代际（防心跳续租与重投领单误回收）",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const f = await seedDomainsAndUsers();
    const app = createApp();
    const requiredVer = requiredOfficialImageVersion() ?? "v0.11.0";
    const goodOiImage = `ghcr.io/neuro-oj/noj-oi-cpp:${requiredVer}`;

    const createNode = async (name: string) => {
      const resp = await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/judge-nodes",
        {
          method: "POST",
          token: f.ownerAToken,
          body: { name, allowed_pools: ["oi-native"] },
        },
      );
      const data = (await resp.json()).data;
      await jsonRequest(app, "/api/v1/judge-agent/handshake", {
        method: "POST",
        token: data.node_token,
        body: {
          judge_version: "0.11.0",
          pools: ["oi-native"],
          max_concurrent: 2,
          official_images: { "noj-oi-cpp": [goodOiImage] },
        },
      });
      return { node: data.node, token: data.node_token as string };
    };

    const node1 = await createNode("Alpha Reclaim 1");
    const node2 = await createNode("Alpha Reclaim 2");

    const task = makeOiTask({ user_id: f.memberAId });
    await enqueueJudgeLease({ domainId: f.domainAId, task });
    const poll1 = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: node1.token,
      body: { wait_ms: 0 },
    });
    assertEquals(poll1.status, 200);
    const leased1 = (await poll1.json()).data;

    try {
      // 场景 1：SELECT 到过期行后、UPDATE 前节点心跳完成续租 → 不得误回收健康租约
      await getDb()
        .update(judgeTaskLeases)
        .set({ lease_expires_at: new Date(Date.now() - 5_000).toISOString() })
        .where(eq(judgeTaskLeases.id, leased1.lease_id));

      _setBeforeReclaimUpdateHookForTest(async (row) => {
        if (row.id !== leased1.lease_id) return;
        const hb = await jsonRequest(app, "/api/v1/judge-agent/heartbeat", {
          method: "POST",
          token: node1.token,
          body: {
            judge_version: "0.11.0",
            pools: ["oi-native"],
            max_concurrent: 2,
            official_images: { "noj-oi-cpp": [goodOiImage] },
            active_lease_ids: [leased1.lease_id],
          },
        });
        assertEquals(hb.status, 200);
      });

      const afterHeartbeatReclaim = await reclaimExpiredJudgeLeases();
      assertEquals(afterHeartbeatReclaim, { requeued: 0, expired: 0 });

      const [stillHealthy] = await getDb()
        .select()
        .from(judgeTaskLeases)
        .where(eq(judgeTaskLeases.id, leased1.lease_id));
      assertEquals(stillHealthy.status, "leased");
      assertEquals(stillHealthy.node_id, node1.node.id);
      assertEquals(stillHealthy.attempt_count, 1);

      // 场景 2：双回收进程竞态——另一回收器重投并被节点 2 领走后，旧快照回收器不得清空新租约
      await getDb()
        .update(judgeTaskLeases)
        .set({ lease_expires_at: new Date(Date.now() - 5_000).toISOString() })
        .where(eq(judgeTaskLeases.id, leased1.lease_id));

      let reassignedTokenHash: string | null = null;
      _setBeforeReclaimUpdateHookForTest(async (row) => {
        if (row.id !== leased1.lease_id) return;
        // 卸载钩子，让另一回收器完成重投并由节点 2 领走新代际租约
        _setBeforeReclaimUpdateHookForTest(null);
        const innerReclaim = await reclaimExpiredJudgeLeases();
        assertEquals(innerReclaim, { requeued: 1, expired: 0 });

        const poll2 = await jsonRequest(app, "/api/v1/judge-agent/poll", {
          method: "POST",
          token: node2.token,
          body: { wait_ms: 0 },
        });
        assertEquals(poll2.status, 200);
        const [reassigned] = await getDb()
          .select()
          .from(judgeTaskLeases)
          .where(eq(judgeTaskLeases.id, leased1.lease_id));
        reassignedTokenHash = reassigned.lease_token_hash;
      });

      const staleReclaimerResult = await reclaimExpiredJudgeLeases();
      assertEquals(staleReclaimerResult, { requeued: 0, expired: 0 });

      const [afterStaleReclaim] = await getDb()
        .select()
        .from(judgeTaskLeases)
        .where(eq(judgeTaskLeases.id, leased1.lease_id));
      assertEquals(afterStaleReclaim.status, "leased");
      assertEquals(afterStaleReclaim.node_id, node2.node.id);
      assertEquals(afterStaleReclaim.attempt_count, 2);
      assertEquals(afterStaleReclaim.lease_token_hash, reassignedTokenHash);

      // 场景 3：达到重试上限的 expired 分支同样复验过期时间，心跳续租后不得误标 expired 或写入平台错误
      await getDb()
        .update(judgeTaskLeases)
        .set({
          attempt_count: 3,
          lease_expires_at: new Date(Date.now() - 5_000).toISOString(),
        })
        .where(eq(judgeTaskLeases.id, leased1.lease_id));

      _setBeforeReclaimUpdateHookForTest(async (row) => {
        if (row.id !== leased1.lease_id) return;
        const hb = await jsonRequest(app, "/api/v1/judge-agent/heartbeat", {
          method: "POST",
          token: node2.token,
          body: {
            judge_version: "0.11.0",
            pools: ["oi-native"],
            max_concurrent: 2,
            official_images: { "noj-oi-cpp": [goodOiImage] },
            active_lease_ids: [leased1.lease_id],
          },
        });
        assertEquals(hb.status, 200);
      });

      const afterFinalAttemptHeartbeat = await reclaimExpiredJudgeLeases();
      assertEquals(afterFinalAttemptHeartbeat, { requeued: 0, expired: 0 });

      const [stillRunningFinal] = await getDb()
        .select()
        .from(judgeTaskLeases)
        .where(eq(judgeTaskLeases.id, leased1.lease_id));
      assertEquals(stillRunningFinal.status, "leased");
      assertEquals(stillRunningFinal.node_id, node2.node.id);
      assertEquals(stillRunningFinal.attempt_count, 3);
    } finally {
      _setBeforeReclaimUpdateHookForTest(null);
    }
  },
});

Deno.test({
  name:
    "judge-nodes: 内置评测机令牌拒绝公开占位值，同用户并发轮询串行互斥且超限写回失败可重试",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    assertEquals(
      isBuiltinJudgeTokenPlaceholder("change-me-to-a-random-judge-node-token"),
      true,
    );
    assertEquals(
      isBuiltinJudgeTokenPlaceholder("noj_jn_" + "a".repeat(48)),
      false,
    );

    const prevToken = Deno.env.get("NOJ_BUILTIN_JUDGE_TOKEN");
    try {
      Deno.env.set(
        "NOJ_BUILTIN_JUDGE_TOKEN",
        "change-me-to-a-random-judge-node-token",
      );
      await assertRejects(
        () => ensureBuiltinJudgeNode(),
        Error,
        "公开占位值",
      );
    } finally {
      if (prevToken === undefined) {
        Deno.env.delete("NOJ_BUILTIN_JUDGE_TOKEN");
      } else {
        Deno.env.set("NOJ_BUILTIN_JUDGE_TOKEN", prevToken);
      }
    }

    const f = await seedDomainsAndUsers();
    const app = createApp();
    const requiredVer = requiredOfficialImageVersion() ?? "v0.11.0";
    const goodOiImage = `ghcr.io/neuro-oj/noj-oi-cpp:${requiredVer}`;

    const createNode = async (name: string) => {
      const resp = await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/judge-nodes",
        {
          method: "POST",
          token: f.ownerAToken,
          body: { name, allowed_pools: ["oi-native"] },
        },
      );
      const data = (await resp.json()).data;
      await jsonRequest(app, "/api/v1/judge-agent/handshake", {
        method: "POST",
        token: data.node_token,
        body: {
          judge_version: "0.11.0",
          pools: ["oi-native"],
          max_concurrent: 2,
          official_images: { "noj-oi-cpp": [goodOiImage] },
        },
      });
      return { node: data.node, token: data.node_token as string };
    };

    const node1 = await createNode("Alpha Slot 1");
    const node2 = await createNode("Alpha Slot 2");

    // 同一用户同资源池入队 2 个任务，2 个节点并发轮询只允许 1 个拿到租约
    const task1 = makeOiTask({ user_id: f.memberAId });
    const task2 = makeOiTask({ user_id: f.memberAId });
    await enqueueJudgeLease({ domainId: f.domainAId, task: task1 });
    await enqueueJudgeLease({ domainId: f.domainAId, task: task2 });

    const [p1, p2] = await Promise.all([
      jsonRequest(app, "/api/v1/judge-agent/poll", {
        method: "POST",
        token: node1.token,
        body: { wait_ms: 0 },
      }),
      jsonRequest(app, "/api/v1/judge-agent/poll", {
        method: "POST",
        token: node2.token,
        body: { wait_ms: 0 },
      }),
    ]);
    assertEquals([p1.status, p2.status].sort((a, b) => a - b), [200, 204]);
    const claimedResp = p1.status === 200 ? p1 : p2;
    const claimedData = (await claimedResp.json()).data;
    assert(claimedData?.lease_id);

    // 超限写回失败时必须保留 leased 以便下一轮回收重试，且撤销失联节点归属
    const leasedId = claimedData.lease_id as string;
    await getDb()
      .update(judgeTaskLeases)
      .set({
        attempt_count: 3,
        lease_expires_at: new Date(Date.now() - 5_000).toISOString(),
      })
      .where(eq(judgeTaskLeases.id, leasedId));

    let attempts = 0;
    try {
      registerJudgeLeaseCallbacks({
        handleResultMessage: () => {
          attempts++;
          if (attempts === 1) {
            return Promise.reject(new Error("simulated transient db error"));
          }
          return Promise.resolve();
        },
        saveOiProgress: () => Promise.resolve(),
        publishQueueChange: () => Promise.resolve(),
      });

      const firstReclaim = await reclaimExpiredJudgeLeases();
      assertEquals(firstReclaim, { requeued: 0, expired: 0 });
      assertEquals(attempts, 1);

      const [pendingRetry] = await getDb()
        .select()
        .from(judgeTaskLeases)
        .where(eq(judgeTaskLeases.id, leasedId));
      assertEquals(pendingRetry.status, "leased");
      assertEquals(pendingRetry.node_id, null);
      assertEquals(pendingRetry.lease_token_hash, null);

      const secondReclaim = await reclaimExpiredJudgeLeases();
      assertEquals(secondReclaim, { requeued: 0, expired: 1 });
      assertEquals(attempts, 2);

      const [finalized] = await getDb()
        .select()
        .from(judgeTaskLeases)
        .where(eq(judgeTaskLeases.id, leasedId));
      assertEquals(finalized.status, "expired");
    } finally {
      // 重新挂载真实回调，避免污染后续测试
      createApp();
    }
  },
});

Deno.test({
  name: "judge-nodes: 部署命令中 Agent 镜像跟随应用版本，与运行时镜像版本解耦",
  fn: () => {
    const prevNojVer = Deno.env.get("NOJ_VERSION");
    const prevRuntimeVer = Deno.env.get("NOJ_OFFICIAL_IMAGE_VERSION");
    try {
      Deno.env.set("NOJ_VERSION", "v0.12.1");
      Deno.env.set("NOJ_OFFICIAL_IMAGE_VERSION", "v0.12.0");
      assertEquals(resolveJudgeAgentImageTag(), "v0.12.1");

      const cmds = buildDeployCommands("noj_jn_demo", ["oi-native"]);
      assert(
        cmds.docker_run.includes("ghcr.io/neuro-oj/noj-judge:v0.12.1"),
        `docker_run 应使用应用版本 v0.12.1，实际: ${cmds.docker_run}`,
      );
      assertEquals(cmds.pull_images, [
        "docker pull ghcr.io/neuro-oj/noj-oi-cpp:v0.12.0",
      ]);

      // RC 主站应用版本下，Agent 镜像保持 RC tag，运行时镜像仍锁定正式版
      Deno.env.set("NOJ_VERSION", "v0.12.0-rc.3");
      const rcCmds = buildDeployCommands("noj_jn_demo", ["oi-native"]);
      assert(
        rcCmds.docker_run.includes("ghcr.io/neuro-oj/noj-judge:v0.12.0-rc.3"),
      );
      assertEquals(rcCmds.pull_images, [
        "docker pull ghcr.io/neuro-oj/noj-oi-cpp:v0.12.0",
      ]);
    } finally {
      if (prevNojVer === undefined) Deno.env.delete("NOJ_VERSION");
      else Deno.env.set("NOJ_VERSION", prevNojVer);
      if (prevRuntimeVer === undefined) {
        Deno.env.delete("NOJ_OFFICIAL_IMAGE_VERSION");
      } else {
        Deno.env.set("NOJ_OFFICIAL_IMAGE_VERSION", prevRuntimeVer);
      }
    }
  },
});

Deno.test({
  name:
    "judge-nodes: 仅内置官方节点直连内网 LLM 网关，远程平台节点走公网反代地址",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const f = await seedDomainsAndUsers();
    const app = createApp();
    const requiredVer = requiredOfficialImageVersion();
    const aiImages = {
      "noj-evaluator-python": [
        requiredVer
          ? `ghcr.io/neuro-oj/noj-evaluator-python:${requiredVer}`
          : "noj-evaluator-python",
      ],
      "noj-solution-python": [
        requiredVer
          ? `ghcr.io/neuro-oj/noj-solution-python:${requiredVer}`
          : "noj-solution-python",
      ],
    };

    const prevBuiltinToken = Deno.env.get("NOJ_BUILTIN_JUDGE_TOKEN");
    const prevPublicGateway = Deno.env.get("NOJ_PUBLIC_LLM_GATEWAY_URL");
    const builtinToken = "noj_jn_" + "9".repeat(48);

    const makeLlmTask = (userId: string): JudgeTask => ({
      ...makeOiTask({ user_id: userId }),
      resource_pool: "ai",
      judge_type: "dual",
      language: "python3",
      code: "print(1)",
      runtime_config: {
        evaluator: {
          image: "noj-evaluator-python",
          command: "python3 /workspace/eval.py",
          time_limit_ms: 10000,
          memory_limit_mb: 256,
        },
        solution: {
          image: "noj-solution-python",
          call_timeout_ms: 5000,
          memory_limit_mb: 256,
        },
      },
      llm: {
        gateway_url: "http://llm-gateway:8001",
        eval_token: "eval-tok-test",
        provider_id: "test-provider",
        allowed_models: ["test-model"],
      },
    });

    try {
      Deno.env.set("NOJ_BUILTIN_JUDGE_TOKEN", builtinToken);
      Deno.env.delete("NOJ_PUBLIC_LLM_GATEWAY_URL");
      await ensureBuiltinJudgeNode();

      // 内置节点握手（支持联网）
      const hsBuiltin = await jsonRequest(
        app,
        "/api/v1/judge-agent/handshake",
        {
          method: "POST",
          token: builtinToken,
          body: {
            judge_version: "0.12.0",
            pools: ["ai"],
            max_concurrent: 2,
            allow_evaluator_network: true,
            official_images: aiImages,
          },
        },
      );
      assertEquals(hsBuiltin.status, 200);

      // 管理员通过 /admin/judge-nodes 注册远程平台自建节点（owner_type = platform，但非内置 ID）
      const remoteResp = await jsonRequest(app, "/api/v1/admin/judge-nodes", {
        method: "POST",
        token: f.adminToken,
        body: { name: "Remote Platform GPU", scope: "global" },
      });
      assertEquals(remoteResp.status, 201);
      const remoteToken = (await remoteResp.json()).data.node_token as string;
      const hsRemote = await jsonRequest(app, "/api/v1/judge-agent/handshake", {
        method: "POST",
        token: remoteToken,
        body: {
          judge_version: "0.12.0",
          pools: ["ai"],
          max_concurrent: 2,
          allow_evaluator_network: true,
          official_images: aiImages,
        },
      });
      assertEquals(hsRemote.status, 200);

      // 1. 未配置 NOJ_PUBLIC_LLM_GATEWAY_URL 时：远程平台节点不得领走 LLM 任务，仅内置节点可领并保留内网地址
      await enqueueJudgeLease({
        domainId: f.domainAId,
        task: makeLlmTask(f.memberAId),
      });
      const remotePollNoPublic = await jsonRequest(
        app,
        "/api/v1/judge-agent/poll",
        {
          method: "POST",
          token: remoteToken,
          body: { wait_ms: 0 },
        },
      );
      assertEquals(remotePollNoPublic.status, 204);

      const builtinPoll = await jsonRequest(app, "/api/v1/judge-agent/poll", {
        method: "POST",
        token: builtinToken,
        body: { wait_ms: 0 },
      });
      assertEquals(builtinPoll.status, 200);
      const builtinData = (await builtinPoll.json()).data;
      assertEquals(builtinData.task.llm.gateway_url, "http://llm-gateway:8001");

      // 2. 配置 NOJ_PUBLIC_LLM_GATEWAY_URL 后：远程平台节点可领走 LLM 任务，且网关地址被改写为公网地址
      Deno.env.set("NOJ_PUBLIC_LLM_GATEWAY_URL", "https://llm.noj.example/");
      await enqueueJudgeLease({
        domainId: f.domainBId,
        task: makeLlmTask(f.ownerBId),
      });
      const remotePollWithPublic = await jsonRequest(
        app,
        "/api/v1/judge-agent/poll",
        {
          method: "POST",
          token: remoteToken,
          body: { wait_ms: 0 },
        },
      );
      assertEquals(remotePollWithPublic.status, 200);
      const remoteData = (await remotePollWithPublic.json()).data;
      assertEquals(remoteData.task.llm.gateway_url, "https://llm.noj.example");
    } finally {
      if (prevBuiltinToken === undefined) {
        Deno.env.delete("NOJ_BUILTIN_JUDGE_TOKEN");
      } else {
        Deno.env.set("NOJ_BUILTIN_JUDGE_TOKEN", prevBuiltinToken);
      }
      if (prevPublicGateway === undefined) {
        Deno.env.delete("NOJ_PUBLIC_LLM_GATEWAY_URL");
      } else {
        Deno.env.set("NOJ_PUBLIC_LLM_GATEWAY_URL", prevPublicGateway);
      }
    }
  },
});

Deno.test({
  name:
    "judge-nodes: 结果回传与过期回收同事务强串行，旧节点迟到提交不得落盘结果或覆写新租约",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const f = await seedDomainsAndUsers();
    const app = createApp();
    const db = getDb();
    const now = new Date().toISOString();
    const requiredVer = requiredOfficialImageVersion();
    const oiImg = requiredVer
      ? `ghcr.io/neuro-oj/noj-oi-cpp:${requiredVer}`
      : "noj-oi-cpp";

    const createNode = async (name: string) => {
      const resp = await jsonRequest(
        app,
        "/api/v1/domains/alpha-lab/judge-nodes",
        {
          method: "POST",
          token: f.ownerAToken,
          body: { name, allowed_pools: ["oi-native"] },
        },
      );
      const data = (await resp.json()).data;
      await jsonRequest(app, "/api/v1/judge-agent/handshake", {
        method: "POST",
        token: data.node_token,
        body: {
          judge_version: "0.12.0",
          pools: ["oi-native"],
          max_concurrent: 2,
          official_images: { "noj-oi-cpp": [oiImg] },
        },
      });
      return { node: data.node, token: data.node_token as string };
    };

    const node1 = await createNode("Alpha Result Race 1");
    const node2 = await createNode("Alpha Result Race 2");

    // 创建真实题目、已发布版本与自测记录，走真实 handleResultMessage -> saveSelfTestResult 事务管线
    const problemId = crypto.randomUUID();
    const selfTestId = `st_${crypto.randomUUID()}`;
    const runId = crypto.randomUUID();
    const oiRuntimeConfig = makeOiTask().runtime_config;
    await db.insert(problems).values({
      domain_id: f.domainAId,
      id: problemId,
      title: "结果回传竞态测试题",
      description: "race test",
      difficulty: "easy",
      judge_type: "oi",
      runtime_config: oiRuntimeConfig,
      number: 98123,
      owner_id: f.ownerAId,
      created_at: now,
      updated_at: now,
    });
    const problemVersionId = await publishBaselineVersionForTest(problemId);
    await db.insert(selfTests).values({
      ...await problemExecutionForTest(problemId),
      id: selfTestId,
      judge_run_id: runId,
      problem_version_id: problemVersionId,
      user_id: f.memberAId,
      problem_id: problemId,
      language: "cc",
      code: "int main(){return 0;}",
      status: "pending",
      created_at: now,
    });

    await enqueueJudgeLease({
      domainId: f.domainAId,
      task: makeOiTask({
        task_kind: "self_test",
        submission_id: selfTestId,
        run_id: runId,
        attempt_id: undefined,
        self_test_run_id: runId,
        problem_id: problemId,
        problem_version_id: problemVersionId,
        user_id: f.memberAId,
      }),
    });

    const poll1 = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: node1.token,
      body: { wait_ms: 0 },
    });
    assertEquals(poll1.status, 200);
    const leased1 = (await poll1.json()).data;

    const reassigned: {
      value: { lease_id: string; lease_token: string } | null;
    } = {
      value: null,
    };
    try {
      // 模拟租约到期，并在节点 1 刚通过 verifyNodeLease 后、进入结果落库事务前触发回收与节点 2 重领
      await db
        .update(judgeTaskLeases)
        .set({ lease_expires_at: new Date(Date.now() - 5_000).toISOString() })
        .where(eq(judgeTaskLeases.id, leased1.lease_id));

      _setBeforeCompletePersistHookForTest(async (row) => {
        if (row.id !== leased1.lease_id) return;
        _setBeforeCompletePersistHookForTest(null);
        const reclaimed = await reclaimExpiredJudgeLeases();
        assertEquals(reclaimed, { requeued: 1, expired: 0 });
        const poll2 = await jsonRequest(app, "/api/v1/judge-agent/poll", {
          method: "POST",
          token: node2.token,
          body: { wait_ms: 0 },
        });
        assertEquals(poll2.status, 200);
        reassigned.value = (await poll2.json()).data;
      });

      const staleResultResp = await jsonRequest(
        app,
        `/api/v1/judge-agent/leases/${leased1.lease_id}/result`,
        {
          method: "POST",
          token: node1.token,
          headers: { "X-Lease-Token": leased1.lease_token },
          body: {
            submission_id: selfTestId,
            run_id: runId,
            self_test_run_id: runId,
            result_kind: "graded",
            status: "WrongAnswer",
            score: 0,
            output: "stale node1 output",
            details: {},
          },
        },
      );
      assertEquals(staleResultResp.status, 403);

      // 断言：旧节点结果未写入 self_tests，且新节点租约仍保持 leased（attempt_count = 2）
      const [stAfterStale] = await db
        .select()
        .from(selfTests)
        .where(eq(selfTests.id, selfTestId));
      assertEquals(stAfterStale.status, "judging");
      assertEquals(stAfterStale.output, "");

      const [leaseAfterStale] = await db
        .select()
        .from(judgeTaskLeases)
        .where(eq(judgeTaskLeases.id, leased1.lease_id));
      assertEquals(leaseAfterStale.status, "leased");
      assertEquals(leaseAfterStale.node_id, node2.node.id);
      assertEquals(leaseAfterStale.attempt_count, 2);

      // 节点 2 使用新代际令牌提交结果应成功落盘并完结租约
      const leased2 = reassigned.value;
      assert(leased2);
      const freshResultResp = await jsonRequest(
        app,
        `/api/v1/judge-agent/leases/${leased2.lease_id}/result`,
        {
          method: "POST",
          token: node2.token,
          headers: { "X-Lease-Token": leased2.lease_token },
          body: {
            submission_id: selfTestId,
            run_id: runId,
            self_test_run_id: runId,
            result_kind: "graded",
            status: "Accepted",
            score: 100,
            output: "fresh node2 output",
            details: {},
          },
        },
      );
      assertEquals(freshResultResp.status, 200);

      const [stFinal] = await db
        .select()
        .from(selfTests)
        .where(eq(selfTests.id, selfTestId));
      assertEquals(stFinal.status, "finished");
      assertEquals(stFinal.score, 100);
      assertEquals(stFinal.output, "fresh node2 output");

      const [leaseFinal] = await db
        .select()
        .from(judgeTaskLeases)
        .where(eq(judgeTaskLeases.id, leased1.lease_id));
      assertEquals(leaseFinal.status, "completed");
      assertEquals(leaseFinal.node_id, node2.node.id);

      // 节点 2 重复回传同一代际结果仍保持幂等
      const dupResp = await jsonRequest(
        app,
        `/api/v1/judge-agent/leases/${leased2.lease_id}/result`,
        {
          method: "POST",
          token: node2.token,
          headers: { "X-Lease-Token": leased2.lease_token },
          body: {
            submission_id: selfTestId,
            run_id: runId,
            self_test_run_id: runId,
            result_kind: "graded",
            status: "Accepted",
            score: 100,
            output: "fresh node2 output",
            details: {},
          },
        },
      );
      assertEquals(dupResp.status, 200);
      assertEquals((await dupResp.json()).data.duplicate, true);
    } finally {
      _setBeforeCompletePersistHookForTest(null);
    }
  },
});

Deno.test({
  name:
    "judge-nodes: 畸形 official_images 净化、非自有节点脱敏、提交 result_kind 校验与过期回收补齐 problem_version_id",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const env = await seedDomainsAndUsers();
    const app = createApp();
    const db = getDb();

    // 1. Alpha 域创建节点并共享给 Beta 域；先通过心跳上报畸形 official_images
    const createRes = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      {
        method: "POST",
        token: env.ownerAToken,
        body: { name: "Alpha Guard Node" },
      },
    );
    assertEquals(createRes.status, 201);
    const created = (await createRes.json()).data;

    // 畸形 official_images（非数组与非白名单镜像）不得导致列表/合规评估 500
    const badHbRes = await jsonRequest(app, "/api/v1/judge-agent/heartbeat", {
      method: "POST",
      token: created.node_token,
      body: {
        pools: ["oi-native"],
        official_images: {
          "noj-oi-cpp": "not-an-array",
          "evil-image": ["latest"],
        },
      },
    });
    assertEquals(badHbRes.status, 200);

    // 缺失 target_domain 必须返回 400（不得触发数据库 500）
    const badGrantRes = await jsonRequest(
      app,
      `/api/v1/domains/alpha-lab/judge-nodes/${created.node.id}/grants`,
      {
        method: "POST",
        token: env.ownerAToken,
        body: { allowed_pools: ["oi-native"] },
      },
    );
    assertEquals(badGrantRes.status, 400);

    // 邀请并接受共享到 Beta 域
    const grantRes = await jsonRequest(
      app,
      `/api/v1/domains/alpha-lab/judge-nodes/${created.node.id}/grants`,
      {
        method: "POST",
        token: env.ownerAToken,
        body: { target_domain: "beta-lab", allowed_pools: ["oi-native"] },
      },
    );
    assertEquals(grantRes.status, 201);
    const grantId = (await grantRes.json()).data.id;
    const acceptRes = await jsonRequest(
      app,
      `/api/v1/domains/beta-lab/judge-nodes/grants/${grantId}/accept`,
      { method: "POST", token: env.ownerBToken },
    );
    assertEquals(acceptRes.status, 200);

    // Beta 域查看列表时，对非本域自建节点应脱敏 last_ip、token_prefix 与他域 grants
    const betaListRes = await jsonRequest(
      app,
      "/api/v1/domains/beta-lab/judge-nodes",
      { token: env.ownerBToken },
    );
    assertEquals(betaListRes.status, 200);
    const betaNodes = (await betaListRes.json()).data.nodes as Array<{
      id: string;
      token_prefix: string;
      last_ip: string | null;
      grants: Array<{ domain_id: string }>;
    }>;
    const sharedView = betaNodes.find((n) => n.id === created.node.id);
    assert(sharedView);
    assertEquals(sharedView.token_prefix, "");
    assertEquals(sharedView.last_ip, null);
    assertEquals(sharedView.grants.length, 1);
    assertEquals(sharedView.grants[0].domain_id, env.domainBId);

    // Alpha 域作为所有者仍可见自身节点完整字段
    const alphaListRes = await jsonRequest(
      app,
      "/api/v1/domains/alpha-lab/judge-nodes",
      { token: env.ownerAToken },
    );
    assertEquals(alphaListRes.status, 200);
    const alphaNodes = (await alphaListRes.json()).data.nodes as Array<{
      id: string;
      token_prefix: string;
      grants: Array<{ domain_id: string }>;
    }>;
    const ownView = alphaNodes.find((n) => n.id === created.node.id);
    assert(ownView);
    assert(ownView.token_prefix.length > 0);
    assertEquals(ownView.grants.length, 2);

    // 2. 正式提交回传缺失 result_kind 必须被前置拒绝（400）且租约保持 leased
    const requiredVer = requiredOfficialImageVersion() ?? "v1.0.0";
    const okHbRes = await jsonRequest(app, "/api/v1/judge-agent/heartbeat", {
      method: "POST",
      token: created.node_token,
      body: {
        pools: ["oi-native"],
        official_images: {
          "noj-oi-cpp": [`ghcr.io/neuro-oj/noj-oi-cpp:${requiredVer}`],
        },
      },
    });
    assertEquals(okHbRes.status, 200);

    const task = makeOiTask({
      user_id: env.memberAId,
      problem_version_id: "pv-reclaim-check",
    });
    await enqueueJudgeLease({
      task,
      domainId: env.domainAId,
    });

    const pollRes = await jsonRequest(app, "/api/v1/judge-agent/poll", {
      method: "POST",
      token: created.node_token,
      body: { wait_ms: 0 },
    });
    assertEquals(pollRes.status, 200);
    const leased = (await pollRes.json()).data;

    const badCompleteRes = await jsonRequest(
      app,
      `/api/v1/judge-agent/leases/${leased.lease_id}/result`,
      {
        method: "POST",
        token: created.node_token,
        headers: { "X-Lease-Token": leased.lease_token },
        body: {
          submission_id: task.submission_id,
          run_id: task.run_id,
          status: "finished",
          score: 10000,
          output: "",
          details: {},
        },
      },
    );
    assertEquals(badCompleteRes.status, 400);

    // 3. 过期回收超限后必须向 handleResultMessage 透传 task_payload.problem_version_id
    const receivedVersions: Array<string | undefined> = [];
    registerJudgeLeaseCallbacks({
      handleResultMessage(result) {
        receivedVersions.push(result.problem_version_id);
        return Promise.resolve();
      },
      publishQueueChange: () => Promise.resolve(),
      saveOiProgress: () => Promise.resolve(),
    });
    await db
      .update(judgeTaskLeases)
      .set({
        attempt_count: 99,
        lease_expires_at: new Date(Date.now() - 60_000).toISOString(),
      })
      .where(eq(judgeTaskLeases.id, leased.lease_id));
    const reclaimed = await reclaimExpiredJudgeLeases();
    assertEquals(reclaimed.expired, 1);
    assertEquals(receivedVersions, ["pv-reclaim-check"]);
  },
});
