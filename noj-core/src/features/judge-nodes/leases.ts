/**
 * 评测任务统一租约调度引擎（方案 Y — PostgreSQL 原子队列 + 强绑定租约安全校验）。
 *
 * - 入队：与提交/尝试写入同事务落 `judge_task_leases`，事务提交后唤醒长轮询；
 * - 认领：`FOR UPDATE SKIP LOCKED` 严格校验节点授权域、路由策略、官方镜像合规、
 *   LLM 网络能力与同用户单并发互斥；
 * - 回传：严格校验 `node_id` + `lease_token` + `submission_id`/`run_id`，防外部节点伪造他人成绩；
 * - 回收：定期回收失联节点的过期租约，重新置回 `queued` 或超限转 `platform_error`。
 */
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { getLogger } from "@logtape/logtape";
import { getDb } from "../../shared/db/connection.ts";
import type { DbRoot, DbTx } from "../../shared/db/executor.ts";
import {
  domains,
  evaluationAttempts,
  judgeNodeGrants,
  judgeNodes,
  judgeTaskLeases,
  selfTests,
  submissions,
} from "../../shared/db/schema.ts";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import { unwrapRows } from "../../shared/base/sql-rows.ts";
import {
  evaluateNodeImageCompliance,
  requiredImageNamesForTask,
  requiredOfficialImageVersion,
} from "../../shared/judge/official-images.ts";
import { DEFAULT_DOMAIN_ID } from "../../shared/workspace/types.ts";
import type {
  JudgeResult,
  JudgeTask,
} from "../../modules/evaluations/index.ts";
import type { QueueItemJudgeNode } from "../../shared/judge/queue-types.ts";
import {
  type ManagedTask,
  startPeriodicTask,
} from "../../shared/runtime/managed-task.ts";
import {
  generateOpaqueToken,
  hashToken,
  type JudgeNodeRow,
  LEASE_TOKEN_PREFIX,
  timingSafeEqualHex,
} from "./auth.ts";
import {
  BUILTIN_JUDGE_NODE_ID,
  effectiveNodePools,
  getDomainJudgePolicy,
  isNodeOnline,
  readCachedNodeHeartbeats,
} from "./service.ts";
import { notifyJudgeTaskAvailable } from "./wakeup.ts";

const logger = getLogger(["noj", "judge-nodes"]);

const LEASE_TTL_MS = 90_000;
const MAX_LEASE_ATTEMPTS = 3;
const RECLAIM_INTERVAL_MS = 15_000;
const RECLAIM_FINALIZE_TTL_MS = 60_000;
const MAX_TASK_PAYLOAD_BYTES = 16 * 1024 * 1024;
const POLL_CANDIDATE_BATCH_SIZE = 20;

type Executor = DbRoot | DbTx;

export interface JudgeLeaseEvaluationCallbacks {
  handleResultMessage: (
    result: JudgeResult,
    options?: {
      beforePersistTx?: (tx: DbTx) => Promise<"proceed" | "skip">;
    },
  ) => Promise<void>;
  saveOiProgress: (payload: {
    kind: "oi_progress";
    task_kind: "submission" | "self_test";
    submission_id: string;
    run_id: string;
    rejudge_seq: number;
    progress: Record<string, unknown>;
  }) => Promise<void>;
  publishQueueChange: (submissionId: string) => Promise<void>;
}

let _evaluationCallbacks: JudgeLeaseEvaluationCallbacks | null = null;

/** 由应用组合层注入评测结果落库、进度保存与队列推送回调，避免与 evaluations 形成运行时循环依赖。 */
export function registerJudgeLeaseCallbacks(
  callbacks: JudgeLeaseEvaluationCallbacks,
): void {
  _evaluationCallbacks = callbacks;
}

function requireEvaluationCallbacks(): JudgeLeaseEvaluationCallbacks {
  if (!_evaluationCallbacks) {
    throw new Error("评测租约评估回调尚未注册，请先通过 createApp 完成装配");
  }
  return _evaluationCallbacks;
}

function priorityToRank(priority: JudgeTask["priority"]): number {
  if (priority === "high") return 1;
  if (priority === "low") return 3;
  return 2;
}

/** 构造可供外部/内置节点访问 Core 代理下载的 `noj-download://agent` 相对路径 URL（避免依赖可伪造的 X-Forwarded-Host）。 */
function buildAgentAssetUrl(
  leaseId: string,
  kind: "support" | "artifact",
  checksum?: string | null,
): string {
  const path = `/api/v1/judge-agent/leases/${leaseId}/assets/${kind}`;
  const params = new URLSearchParams({ path });
  if (checksum) params.set("checksum_sha256", checksum);
  return `noj-download://agent?${params.toString()}`;
}

function extractChecksumFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const idx = url.indexOf("?");
  if (idx < 0) return null;
  return new URLSearchParams(url.slice(idx + 1)).get("checksum_sha256");
}

export interface EnqueueJudgeLeaseInput {
  domainId?: string | null;
  task: JudgeTask;
  /** 底层 `noj-storage://...` 原始存储地址（供 Core 代理流式下发，不直接暴露给外部节点）。 */
  supportStorageUrl?: string | null;
  artifactStorageUrl?: string | null;
}

export interface EnqueueJudgeLeaseResult {
  leaseId: string;
  domainId: string;
  pool: "oi-native" | "ai";
  alreadyEnqueued: boolean;
}

type EnqueueJudgeLeaseHook = (
  input: EnqueueJudgeLeaseInput,
) => Promise<void> | void;

let _enqueueHookForTest: EnqueueJudgeLeaseHook | null = null;

/** 测试专用：在 `enqueueJudgeLeaseTx` 写入前注入钩子（验证退避/交错/异常路径）。 */
export function _setEnqueueJudgeLeaseHookForTest(
  hook: EnqueueJudgeLeaseHook | null,
): void {
  _enqueueHookForTest = hook;
}

type BeforeReclaimUpdateHook = (
  row: typeof judgeTaskLeases.$inferSelect,
) => Promise<void> | void;

let _beforeReclaimUpdateHookForTest: BeforeReclaimUpdateHook | null = null;

/** 测试专用：在 `reclaimExpiredJudgeLeases` 执行原子回收更新前注入钩子（模拟心跳续租或跨节点重投竞态）。 */
export function _setBeforeReclaimUpdateHookForTest(
  hook: BeforeReclaimUpdateHook | null,
): void {
  _beforeReclaimUpdateHookForTest = hook;
}

type BeforeCompletePersistHook = (
  row: typeof judgeTaskLeases.$inferSelect,
) => Promise<void> | void;

let _beforeCompletePersistHookForTest: BeforeCompletePersistHook | null = null;

/** 测试专用：在 `completeJudgeLease` 校验通过后、结果落库前注入钩子（模拟与过期回收/跨节点重领的竞态）。 */
export function _setBeforeCompletePersistHookForTest(
  hook: BeforeCompletePersistHook | null,
): void {
  _beforeCompletePersistHookForTest = hook;
}

/**
 * 将评测任务原子写入 `judge_task_leases`（可参与提交受理事务）。
 */
export async function enqueueJudgeLeaseTx(
  executor: Executor,
  input: EnqueueJudgeLeaseInput,
): Promise<EnqueueJudgeLeaseResult> {
  if (_enqueueHookForTest) {
    await _enqueueHookForTest(input);
  }
  const { task } = input;
  const domainId = input.domainId || DEFAULT_DOMAIN_ID;
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseId = crypto.randomUUID();
  const runId = task.run_id ?? task.attempt_id ?? task.self_test_run_id ??
    leaseId;

  const payloadBytes = new TextEncoder().encode(JSON.stringify(task)).length;
  if (payloadBytes > MAX_TASK_PAYLOAD_BYTES) {
    throw new BadRequestError(
      `评测任务消息超过大小限制（${payloadBytes} > ${MAX_TASK_PAYLOAD_BYTES} 字节），请检查支持包大小`,
    );
  }

  // 按 run_id 幂等去重：同一次评测尝试若已存在在途或排队租约，不重复入队
  const [existingLease] = await executor
    .select({
      id: judgeTaskLeases.id,
      domain_id: judgeTaskLeases.domain_id,
      resource_pool: judgeTaskLeases.resource_pool,
    })
    .from(judgeTaskLeases)
    .where(
      and(
        eq(judgeTaskLeases.run_id, runId),
        inArray(judgeTaskLeases.status, ["queued", "leased"]),
      ),
    )
    .limit(1);
  if (existingLease) {
    return {
      leaseId: existingLease.id,
      domainId: existingLease.domain_id,
      pool: existingLease.resource_pool,
      alreadyEnqueued: true,
    };
  }

  const policy = await getDomainJudgePolicy(domainId);

  const requiredImages = requiredImageNamesForTask(
    task.runtime_config as unknown as Record<string, unknown>,
  );
  const requiresLlmNetwork = Boolean(
    task.llm ||
      (!("subtasks" in task.runtime_config) &&
        task.runtime_config.evaluator?.network?.enabled),
  );

  // prefer_dedicated 模式下若本域暂无在线专属/共享节点，fallback_after_at 立即生效（零等待回退平台通用节点）
  let fallbackAfterAt: string | null = null;
  if (policy.routing_mode === "prefer_dedicated") {
    const hasOnlineDedicated = await hasOnlineDedicatedNodeForDomain(
      domainId,
      task.resource_pool,
    );
    const delaySec = hasOnlineDedicated ? policy.fallback_wait_timeout_sec : 0;
    fallbackAfterAt = new Date(now.getTime() + delaySec * 1000).toISOString();
  }

  // 依赖部分唯一索引 `idx_judge_task_leases_active_run_id_unique` 实现跨副本原子去重：
  // 仅当本调用真正插入成功时才回写初始进度，避免并发恢复产生重复租约或覆盖进行中进度。
  const [insertedLease] = await executor
    .insert(judgeTaskLeases)
    .values({
      id: leaseId,
      domain_id: domainId,
      task_kind: task.task_kind,
      submission_id: task.submission_id,
      run_id: runId,
      user_id: task.user_id,
      resource_pool: task.resource_pool,
      required_images: requiredImages,
      requires_llm_network: requiresLlmNetwork,
      priority_rank: priorityToRank(task.priority),
      routing_mode: policy.routing_mode,
      allow_global_external_nodes: policy.allow_global_external_nodes,
      fallback_after_at: fallbackAfterAt,
      status: "queued",
      support_storage_url: input.supportStorageUrl ?? null,
      artifact_storage_url: input.artifactStorageUrl ?? null,
      task_payload: task as unknown as Record<string, unknown>,
      created_at: nowIso,
    })
    .onConflictDoNothing({
      target: judgeTaskLeases.run_id,
      where: sql`${judgeTaskLeases.status} IN ('queued', 'leased')`,
    })
    .returning({
      id: judgeTaskLeases.id,
      domain_id: judgeTaskLeases.domain_id,
      resource_pool: judgeTaskLeases.resource_pool,
    });

  if (!insertedLease) {
    const [conflictLease] = await executor
      .select({
        id: judgeTaskLeases.id,
        domain_id: judgeTaskLeases.domain_id,
        resource_pool: judgeTaskLeases.resource_pool,
      })
      .from(judgeTaskLeases)
      .where(
        and(
          eq(judgeTaskLeases.run_id, runId),
          inArray(judgeTaskLeases.status, ["queued", "leased"]),
        ),
      )
      .limit(1);
    return {
      leaseId: conflictLease?.id ?? leaseId,
      domainId: conflictLease?.domain_id ?? domainId,
      pool: conflictLease?.resource_pool ?? task.resource_pool,
      alreadyEnqueued: true,
    };
  }

  // 初始 OI 进度投影同步更新（保持与旧 pushJudgeTask 相同语义）
  const initialProgress = {
    sequence: 0,
    phase: "queued",
    active_cases: [],
    completed_cases: [],
    total_cases: "subtasks" in task.runtime_config
      ? task.runtime_config.subtasks.reduce(
        (sum, subtask) => sum + subtask.cases.length,
        0,
      )
      : 0,
  };
  if (task.task_kind === "self_test") {
    await executor
      .update(selfTests)
      .set({
        judge_run_id: runId,
        judge_progress: initialProgress,
      })
      .where(
        and(
          eq(selfTests.id, task.submission_id),
          inArray(selfTests.status, ["pending", "judging"]),
        ),
      );
  } else {
    await executor
      .update(submissions)
      .set({
        judge_run_id: runId,
        judge_progress: initialProgress,
      })
      .where(
        and(
          eq(submissions.id, task.submission_id),
          eq(submissions.rejudge_seq, task.rejudge_seq ?? 0),
          inArray(submissions.status, ["pending", "judging"]),
        ),
      );
  }

  return {
    leaseId: insertedLease.id,
    domainId: insertedLease.domain_id,
    pool: insertedLease.resource_pool,
    alreadyEnqueued: false,
  };
}

/** 独立入队并立即触发长轮询唤醒（供非事务调用方使用）。 */
export async function enqueueJudgeLease(
  input: EnqueueJudgeLeaseInput,
): Promise<EnqueueJudgeLeaseResult> {
  const created = await enqueueJudgeLeaseTx(getDb(), input);
  if (!created.alreadyEnqueued) {
    await notifyJudgeTaskAvailable(created.domainId, created.pool);
  }
  return created;
}

/** 判断某域当前是否存在至少一台在线且支持指定池的专属/共享节点。 */
async function hasOnlineDedicatedNodeForDomain(
  domainId: string,
  pool: "oi-native" | "ai",
): Promise<boolean> {
  const db = getDb();
  const grants = await db
    .select({
      nodeId: judgeNodeGrants.node_id,
      allowedPools: judgeNodeGrants.allowed_pools,
    })
    .from(judgeNodeGrants)
    .where(
      and(
        eq(judgeNodeGrants.domain_id, domainId),
        eq(judgeNodeGrants.grant_status, "active"),
      ),
    );
  const eligibleIds = grants
    .filter((g) => g.allowedPools.includes(pool))
    .map((g) => g.nodeId);
  if (eligibleIds.length === 0) return false;

  const nodes = await db
    .select()
    .from(judgeNodes)
    .where(
      and(
        inArray(judgeNodes.id, eligibleIds),
        eq(judgeNodes.status, "active"),
      ),
    );
  if (nodes.length === 0) return false;
  const cachedMap = await readCachedNodeHeartbeats(nodes.map((n) => n.id));
  return nodes.some((node) => {
    const cached = cachedMap.get(node.id);
    if (!isNodeOnline(node, cached)) return false;
    const pools = effectiveNodePools(
      cached
        ? { ...node.reported_capabilities, pools: cached.pools }
        : node.reported_capabilities,
      node.runtime_overrides,
    );
    return pools.includes(pool);
  });
}

export interface PolledLeasePayload {
  lease_id: string;
  lease_token: string;
  lease_expires_at: string;
  task: JudgeTask;
}

/**
 * 为指定已认证评测机原子认领一条其**有权且合规**执行的最高优先级任务。
 *
 * 强制校验：
 * 1. 节点状态为 `active`（`draining`/`disabled`/`revoked` 拒绝发新单）；
 * 2. 域授权与路由模式匹配（专属授权 / 多域共用 / 全平台通用 + `prefer_dedicated` 溢出窗口）；
 * 3. 官方镜像版本合规：节点本地必须已安装本任务所需的全部最新正式版官方镜像；
 * 4. LLM 网络任务要求节点声明支持且主站配了可用网关地址；
 * 5. 每用户公平调度：同一 `(user_id, resource_pool, task_kind)` 同时最多 1 个在途租约。
 */
export async function pollNextLeaseForNode(
  node: JudgeNodeRow,
): Promise<PolledLeasePayload | null> {
  const db = getDb();
  const [liveNode] = await db
    .select()
    .from(judgeNodes)
    .where(eq(judgeNodes.id, node.id))
    .limit(1);
  if (
    !liveNode ||
    liveNode.status !== "active" ||
    liveNode.token_hash !== node.token_hash ||
    liveNode.runtime_overrides.draining === true
  ) {
    return null;
  }
  const activeNode = liveNode;
  const cachedMap = await readCachedNodeHeartbeats([activeNode.id]);
  const cached = cachedMap.get(activeNode.id);
  const capabilities = {
    ...activeNode.reported_capabilities,
    ...(cached
      ? {
        pools: cached.pools,
        official_images: cached.official_images,
        allow_evaluator_network: cached.allow_evaluator_network,
      }
      : {}),
  };
  const nodePools = effectiveNodePools(
    capabilities,
    activeNode.runtime_overrides,
  );
  if (nodePools.length === 0) return null;

  const compliance = evaluateNodeImageCompliance(
    capabilities.official_images,
    nodePools,
  );
  const readyImageNames = new Set(
    compliance.items.filter((i) => i.status === "ready").map((i) => i.name),
  );
  // 仅同编排内置官方兜底节点位于部署内网、可直连 http://llm-gateway:8001；
  // 管理员通过 /admin/judge-nodes 注册的远程平台节点 owner_type 同样是 platform，
  // 必须走 NOJ_PUBLIC_LLM_GATEWAY_URL 准入检查与地址改写。
  const isBuiltinJudgeNode = node.id === BUILTIN_JUDGE_NODE_ID;
  const allowLlmForNode = Boolean(capabilities.allow_evaluator_network) &&
    (isBuiltinJudgeNode ||
      Boolean(Deno.env.get("NOJ_PUBLIC_LLM_GATEWAY_URL")?.trim()));

  // 查询本节点的所有有效域授权
  const activeGrants = await db
    .select()
    .from(judgeNodeGrants)
    .where(
      and(
        eq(judgeNodeGrants.node_id, node.id),
        eq(judgeNodeGrants.grant_status, "active"),
      ),
    );
  const grantByDomain = new Map(activeGrants.map((g) => [g.domain_id, g]));

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + LEASE_TTL_MS).toISOString();
  const { token: leaseToken, tokenHash: leaseTokenHash } = generateOpaqueToken(
    LEASE_TOKEN_PREFIX,
  );

  // 将节点域授权、路由模式、镜像合规、LLM 准入与每用户并发限制全部下推至 SQL WHERE，
  // 避免前 N 条不可服务任务（如 dedicated_only 离线域或单用户积压）造成全局队头阻塞。
  const grantDomainsByPoolKey = new Map<
    string,
    { pools: ("oi-native" | "ai")[]; domainIds: string[] }
  >();
  for (const grant of activeGrants) {
    const pools = grant.allowed_pools.filter((p) => nodePools.includes(p));
    if (pools.length === 0) continue;
    const sortedPools = [...new Set(pools)].sort();
    const key = sortedPools.join(",");
    const entry = grantDomainsByPoolKey.get(key) ?? {
      pools: sortedPools,
      domainIds: [],
    };
    entry.domainIds.push(grant.domain_id);
    grantDomainsByPoolKey.set(key, entry);
  }

  const routingConditions: SQL[] = [];
  for (const { pools, domainIds } of grantDomainsByPoolKey.values()) {
    routingConditions.push(
      and(
        inArray(judgeTaskLeases.domain_id, domainIds),
        inArray(judgeTaskLeases.resource_pool, pools),
        ne(judgeTaskLeases.routing_mode, "platform_only"),
      )!,
    );
  }
  if (activeNode.scope === "global") {
    const globalChecks: SQL[] = [
      ne(judgeTaskLeases.routing_mode, "dedicated_only"),
      or(
        eq(judgeTaskLeases.routing_mode, "platform_only"),
        isNull(judgeTaskLeases.fallback_after_at),
        lte(judgeTaskLeases.fallback_after_at, nowIso),
      )!,
    ];
    if (activeNode.owner_type !== "platform") {
      globalChecks.push(eq(judgeTaskLeases.allow_global_external_nodes, true));
    }
    routingConditions.push(and(...globalChecks)!);
  }
  if (routingConditions.length === 0) {
    return null;
  }
  const routingEligibility = routingConditions.length === 1
    ? routingConditions[0]
    : or(...routingConditions)!;

  const requiredVersion = requiredOfficialImageVersion();
  const shouldCheckImages = requiredVersion !== null ||
    Object.keys(capabilities.official_images ?? {}).length > 0;
  const readyImagesJson = JSON.stringify([...readyImageNames]);

  const baseEligibilityClauses: SQL[] = [
    eq(judgeTaskLeases.status, "queued"),
    inArray(judgeTaskLeases.resource_pool, nodePools),
    routingEligibility,
    sql`NOT EXISTS (
      SELECT 1
      FROM ${judgeTaskLeases} active_lease
      WHERE active_lease.user_id = ${judgeTaskLeases.user_id}
        AND active_lease.resource_pool = ${judgeTaskLeases.resource_pool}
        AND active_lease.task_kind = ${judgeTaskLeases.task_kind}
        AND active_lease.status = 'leased'
    )`,
  ];
  if (shouldCheckImages) {
    baseEligibilityClauses.push(
      sql`${judgeTaskLeases.required_images} <@ ${readyImagesJson}::jsonb`,
    );
  }
  if (!allowLlmForNode) {
    baseEligibilityClauses.push(
      eq(judgeTaskLeases.requires_llm_network, false),
    );
  }

  const claimed = await db.transaction(async (tx) => {
    const [txNode] = await tx
      .select({
        status: judgeNodes.status,
        token_hash: judgeNodes.token_hash,
        runtime_overrides: judgeNodes.runtime_overrides,
        scope: judgeNodes.scope,
      })
      .from(judgeNodes)
      .where(eq(judgeNodes.id, activeNode.id))
      .limit(1);
    if (
      !txNode ||
      txNode.status !== "active" ||
      txNode.token_hash !== node.token_hash ||
      txNode.runtime_overrides.draining === true ||
      txNode.scope !== activeNode.scope
    ) {
      return null;
    }

    let cursor: {
      priorityRank: number;
      createdAt: string;
      id: string;
    } | null = null;

    while (true) {
      const whereClauses: SQL[] = [...baseEligibilityClauses];
      if (cursor) {
        whereClauses.push(
          or(
            gt(judgeTaskLeases.priority_rank, cursor.priorityRank),
            and(
              eq(judgeTaskLeases.priority_rank, cursor.priorityRank),
              gt(judgeTaskLeases.created_at, cursor.createdAt),
            ),
            and(
              eq(judgeTaskLeases.priority_rank, cursor.priorityRank),
              eq(judgeTaskLeases.created_at, cursor.createdAt),
              gt(judgeTaskLeases.id, cursor.id),
            ),
          )!,
        );
      }

      // 读取候选 queued 租约并加 SKIP LOCKED，保证多节点并发不冲突；若整批在并发下被跳过则按游标续扫
      const candidates = await tx
        .select()
        .from(judgeTaskLeases)
        .where(and(...whereClauses))
        .orderBy(
          judgeTaskLeases.priority_rank,
          judgeTaskLeases.created_at,
          judgeTaskLeases.id,
        )
        .limit(POLL_CANDIDATE_BATCH_SIZE)
        .for("update", { skipLocked: true });

      if (candidates.length === 0) return null;

      for (const candidate of candidates) {
        // 纵深防御：在持有行锁后再次校验域授权、镜像、LLM 与每用户并发约束
        const directGrant = grantByDomain.get(candidate.domain_id);
        const canServeByGrant = Boolean(
          directGrant &&
            directGrant.allowed_pools.includes(candidate.resource_pool) &&
            candidate.routing_mode !== "platform_only",
        );
        const canServeByGlobal = activeNode.scope === "global" &&
          candidate.routing_mode !== "dedicated_only" &&
          (activeNode.owner_type === "platform" ||
            candidate.allow_global_external_nodes) &&
          (candidate.routing_mode === "platform_only" ||
            candidate.fallback_after_at === null ||
            candidate.fallback_after_at <= nowIso);
        if (!canServeByGrant && !canServeByGlobal) continue;

        if (shouldCheckImages && candidate.required_images.length > 0) {
          const allReady = candidate.required_images.every((imgName) =>
            readyImageNames.has(
              imgName as
                | "noj-oi-cpp"
                | "noj-evaluator-python"
                | "noj-solution-python"
                | "noj-solution-ai",
            )
          );
          if (!allReady) continue;
        }

        if (candidate.requires_llm_network && !allowLlmForNode) continue;

        // 事务级咨询锁：串行化同一 (user_id, resource_pool, task_kind) 调度槽位的并发认领，
        // 避免两笔并发轮询选中同一用户的不同 queued 行后同时通过 activeForUser 检查而双占槽位。
        // 使用非阻塞 try 锁：若该用户槽位正被并发认领则直接跳过本行、继续扫描后续候选，避免互相阻塞与死锁。
        const slotLockKey =
          `judge_user_slot:${candidate.user_id}:${candidate.resource_pool}:${candidate.task_kind}`;
        const slotLockRes = await tx.execute<{ locked: boolean }>(
          sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${slotLockKey}, 0)) AS locked`,
        );
        const slotLockRow = unwrapRows(slotLockRes as never)[0] as
          | { locked?: boolean }
          | undefined;
        if (!slotLockRow?.locked) continue;

        const [activeForUser] = await tx
          .select({ id: judgeTaskLeases.id })
          .from(judgeTaskLeases)
          .where(
            and(
              eq(judgeTaskLeases.user_id, candidate.user_id),
              eq(judgeTaskLeases.resource_pool, candidate.resource_pool),
              eq(judgeTaskLeases.task_kind, candidate.task_kind),
              eq(judgeTaskLeases.status, "leased"),
            ),
          )
          .limit(1);
        if (activeForUser) continue;

        // 原子认领
        const [updated] = await tx
          .update(judgeTaskLeases)
          .set({
            status: "leased",
            node_id: node.id,
            lease_token_hash: leaseTokenHash,
            lease_expires_at: expiresAt,
            leased_at: nowIso,
            attempt_count: sql`${judgeTaskLeases.attempt_count} + 1`,
          })
          .where(
            and(
              eq(judgeTaskLeases.id, candidate.id),
              eq(judgeTaskLeases.status, "queued"),
            ),
          )
          .returning();
        if (!updated) continue;

        // 同步将尝试与提交状态推进为 judging 并记录执行节点（审计溯源）
        if (updated.task_kind === "submission") {
          await tx
            .update(evaluationAttempts)
            .set({
              judge_node_id: node.id,
              state: "judging",
              started_at: nowIso,
            })
            .where(
              and(
                eq(evaluationAttempts.id, updated.run_id),
                inArray(evaluationAttempts.state, ["queued", "judging"]),
              ),
            );
          await tx
            .update(submissions)
            .set({ status: "judging" })
            .where(
              and(
                eq(submissions.id, updated.submission_id),
                eq(submissions.status, "pending"),
              ),
            );
        } else {
          await tx
            .update(selfTests)
            .set({ status: "judging" })
            .where(
              and(
                eq(selfTests.id, updated.submission_id),
                eq(selfTests.status, "pending"),
              ),
            );
        }
        return updated;
      }

      if (candidates.length < POLL_CANDIDATE_BATCH_SIZE) return null;
      const last = candidates[candidates.length - 1];
      cursor = {
        priorityRank: last.priority_rank,
        createdAt: last.created_at,
        id: last.id,
      };
    }
  });

  if (!claimed) return null;

  // 节点成功领单后立即推送队列变更事件，前端实时切入「正在评测」并展示执行节点归属
  await _evaluationCallbacks?.publishQueueChange(claimed.submission_id).catch(
    () => {},
  );

  // 组装交付给节点的 JudgeTask：仅当存在底层存储对象且非内联 base64 时走 Core 租约流式代理下载
  const deliveredTask = structuredClone(
    claimed.task_payload,
  ) as unknown as JudgeTask;

  if (
    claimed.support_storage_url &&
    !(deliveredTask.download_url?.startsWith("noj-download://base64"))
  ) {
    const checksum = extractChecksumFromUrl(deliveredTask.download_url) ??
      extractChecksumFromUrl(claimed.support_storage_url);
    deliveredTask.download_url = buildAgentAssetUrl(
      claimed.id,
      "support",
      checksum,
    );
  }
  if (
    claimed.artifact_storage_url &&
    !(deliveredTask.artifact_download_url?.startsWith("noj-download://base64"))
  ) {
    const checksum = extractChecksumFromUrl(
      deliveredTask.artifact_download_url,
    ) ?? extractChecksumFromUrl(claimed.artifact_storage_url);
    deliveredTask.artifact_download_url = buildAgentAssetUrl(
      claimed.id,
      "artifact",
      checksum,
    );
  }

  // 非内置节点（含远程平台自建节点与外部域节点）执行 LLM 题时，把网关地址替换为公网反代地址
  if (deliveredTask.llm && !isBuiltinJudgeNode) {
    const publicGateway = Deno.env.get("NOJ_PUBLIC_LLM_GATEWAY_URL")?.trim();
    if (publicGateway) {
      deliveredTask.llm = {
        ...deliveredTask.llm,
        gateway_url: publicGateway.replace(/\/+$/, ""),
      };
    }
  }

  return {
    lease_id: claimed.id,
    lease_token: leaseToken,
    lease_expires_at: expiresAt,
    task: deliveredTask,
  };
}

/** 校验节点对指定租约的归属与 `X-Lease-Token`（防越权读取支持包或伪造结果）。 */
export async function verifyNodeLease(
  node: JudgeNodeRow,
  leaseId: string,
  leaseToken: string | null | undefined,
): Promise<typeof judgeTaskLeases.$inferSelect> {
  if (!leaseToken) {
    throw new ForbiddenError("缺少任务租约令牌（X-Lease-Token）");
  }
  const [lease] = await getDb()
    .select()
    .from(judgeTaskLeases)
    .where(eq(judgeTaskLeases.id, leaseId))
    .limit(1);
  if (!lease) throw new NotFoundError("评测任务租约不存在");
  if (lease.node_id !== node.id) {
    throw new ForbiddenError("无权操作不属于本评测机的任务租约");
  }
  if (
    !lease.lease_token_hash ||
    !timingSafeEqualHex(hashToken(leaseToken), lease.lease_token_hash)
  ) {
    throw new ForbiddenError("任务租约令牌无效");
  }
  return lease;
}

/** 心跳批量续租 + 查询已被用户取消的自测租约 ID 列表。 */
export async function renewNodeLeasesAndFetchCancellations(
  node: JudgeNodeRow,
  activeLeaseIds: readonly string[],
): Promise<string[]> {
  if (activeLeaseIds.length === 0) return [];
  const db = getDb();
  const nextExpiry = new Date(Date.now() + LEASE_TTL_MS).toISOString();

  await db
    .update(judgeTaskLeases)
    .set({ lease_expires_at: nextExpiry })
    .where(
      and(
        eq(judgeTaskLeases.node_id, node.id),
        eq(judgeTaskLeases.status, "leased"),
        inArray(judgeTaskLeases.id, [...activeLeaseIds]),
      ),
    );

  const cancelledRows = await db
    .select({ id: judgeTaskLeases.id })
    .from(judgeTaskLeases)
    .where(
      and(
        eq(judgeTaskLeases.node_id, node.id),
        eq(judgeTaskLeases.status, "cancelled"),
        inArray(judgeTaskLeases.id, [...activeLeaseIds]),
      ),
    );
  return cancelledRows.map((r) => r.id);
}

/** 按 run_id 取消尚未完成的任务租约（供自测取消入口调用）。 */
export async function cancelJudgeLeaseByRunId(runId: string): Promise<void> {
  await getDb()
    .update(judgeTaskLeases)
    .set({
      status: "cancelled",
      finished_at: new Date().toISOString(),
    })
    .where(
      and(
        eq(judgeTaskLeases.run_id, runId),
        inArray(judgeTaskLeases.status, ["queued", "leased"]),
      ),
    );
}

/** 节点上报 OI 实时进度。 */
export async function reportLeaseProgress(
  node: JudgeNodeRow,
  leaseId: string,
  leaseToken: string | null | undefined,
  progressPayload: Record<string, unknown>,
): Promise<void> {
  const lease = await verifyNodeLease(node, leaseId, leaseToken);
  if (lease.status !== "leased") return;
  await requireEvaluationCallbacks().saveOiProgress({
    kind: "oi_progress",
    task_kind: lease.task_kind,
    submission_id: lease.submission_id,
    run_id: lease.run_id,
    rejudge_seq: Number(lease.task_payload.rejudge_seq ?? 0),
    progress: progressPayload,
  });
}

/**
 * 节点提交最终评测结果：严格校验租约归属与封套一致性，幂等完成并复用 `handleResultMessage`。
 */
export async function completeJudgeLease(
  node: JudgeNodeRow,
  leaseId: string,
  leaseToken: string | null | undefined,
  rawResult: Record<string, unknown>,
): Promise<{ accepted: boolean; duplicate?: boolean }> {
  const lease = await verifyNodeLease(node, leaseId, leaseToken);
  if (lease.status === "completed") {
    return { accepted: true, duplicate: true };
  }
  if (lease.status !== "leased" && lease.status !== "cancelled") {
    throw new ForbiddenError(`当前租约状态（${lease.status}）不可回传结果`);
  }

  // 防篡改：强制校验结果归属必须与租约完全一致
  if (rawResult.submission_id !== lease.submission_id) {
    throw new BadRequestError("评测结果的 submission_id 与租约不匹配");
  }
  const resultRunId = rawResult.run_id ?? rawResult.attempt_id ??
    rawResult.self_test_run_id;
  if (resultRunId && resultRunId !== lease.run_id) {
    throw new BadRequestError("评测结果的 run_id 与租约不匹配");
  }

  // 以租约权威字段补齐协议 v3 可信封套，防止节点省略或改写归属字段与题目版本
  const authoritativeVersionId =
    typeof lease.task_payload.problem_version_id === "string"
      ? lease.task_payload.problem_version_id
      : undefined;
  const normalizedResult: JudgeResult = {
    ...(rawResult as unknown as JudgeResult),
    evaluation_protocol_version: 3,
    submission_id: lease.submission_id,
    task_kind: lease.task_kind,
    run_id: lease.run_id,
    ...(lease.task_kind === "submission"
      ? { attempt_id: lease.run_id, self_test_run_id: undefined }
      : { self_test_run_id: lease.run_id, attempt_id: undefined }),
    ...(authoritativeVersionId
      ? { problem_version_id: authoritativeVersionId }
      : {}),
    rejudge_seq: Number(lease.task_payload.rejudge_seq ?? 0),
  };

  // 评测协议 v3 要求所有任务（正式提交与自测）均提供合法 result_kind（graded 或 platform_error），
  // 前置拒绝畸形载荷，避免绕过落库事务误标租约 completed
  if (
    normalizedResult.result_kind !== "graded" &&
    normalizedResult.result_kind !== "platform_error"
  ) {
    throw new BadRequestError(
      "评测结果缺少合法的 result_kind（需为 graded 或 platform_error）",
    );
  }

  if (_beforeCompletePersistHookForTest) {
    await _beforeCompletePersistHookForTest(lease);
  }

  // 已取消租约（如用户主动取消自测）保持 cancelled 终态，不再覆盖为 completed
  if (lease.status === "cancelled") {
    return { accepted: true };
  }

  const finalizeLeaseOnExecutor = async (
    executor: Executor,
  ): Promise<"completed" | "duplicate"> => {
    // 原子代际 CAS：在权威租约行上与 reclaimExpiredJudgeLeases 强串行互斥，
    // 防止旧节点迟到回传写入脏结果或把新节点的租约误标为 completed。
    const [completed] = await executor
      .update(judgeTaskLeases)
      .set({
        status: "completed",
        finished_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(judgeTaskLeases.id, lease.id),
          eq(judgeTaskLeases.status, "leased"),
          eq(judgeTaskLeases.node_id, node.id),
          eq(judgeTaskLeases.attempt_count, lease.attempt_count),
          lease.lease_token_hash !== null
            ? eq(judgeTaskLeases.lease_token_hash, lease.lease_token_hash)
            : isNull(judgeTaskLeases.lease_token_hash),
        ),
      )
      .returning({ id: judgeTaskLeases.id });

    if (completed) return "completed";

    // 若同节点同一租约代际已并发完成，按幂等重复返回；否则说明租约已被回收/重派/过期，拒绝写入。
    const [current] = await executor
      .select({
        status: judgeTaskLeases.status,
        node_id: judgeTaskLeases.node_id,
        attempt_count: judgeTaskLeases.attempt_count,
        lease_token_hash: judgeTaskLeases.lease_token_hash,
      })
      .from(judgeTaskLeases)
      .where(eq(judgeTaskLeases.id, lease.id))
      .limit(1);

    if (
      current &&
      current.status === "completed" &&
      current.node_id === node.id &&
      current.attempt_count === lease.attempt_count &&
      current.lease_token_hash === lease.lease_token_hash
    ) {
      return "duplicate";
    }

    throw new ForbiddenError(
      "评测任务租约已失效、被回收或已重派，拒绝写入结果",
    );
  };

  // 将租约原子完结放进结果落库的同一 PostgreSQL 事务头部：
  // - 与过期回收器在同一租约行上强串行互斥；
  // - 写库失败回滚时租约仍为 leased，节点可安全重试；
  // - 仅当测试注入了未调用 beforePersistTx 的桩回调时才走带代际守卫的兜底更新。
  let txVerdict: "completed" | "duplicate" | null = null;
  await requireEvaluationCallbacks().handleResultMessage(normalizedResult, {
    beforePersistTx: async (tx) => {
      const verdict = await finalizeLeaseOnExecutor(tx);
      txVerdict = verdict;
      return verdict === "duplicate" ? "skip" : "proceed";
    },
  });

  if (txVerdict === "duplicate") {
    return { accepted: true, duplicate: true };
  }
  if (txVerdict === null) {
    const fallbackVerdict = await finalizeLeaseOnExecutor(getDb());
    if (fallbackVerdict === "duplicate") {
      return { accepted: true, duplicate: true };
    }
  }

  return { accepted: true };
}

/**
 * 回收失联/崩溃节点的过期租约：
 * - 未达重试上限 → 置回 `queued` 并立即允许其他在线授权节点认领；
 * - 超过重试上限 → 标记 `expired` 并写入 `platform_error` 终态，避免提交永久卡死。
 */
export async function reclaimExpiredJudgeLeases(): Promise<{
  requeued: number;
  expired: number;
}> {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const stale = await db
    .select()
    .from(judgeTaskLeases)
    .where(
      and(
        eq(judgeTaskLeases.status, "leased"),
        lte(judgeTaskLeases.lease_expires_at, nowIso),
      ),
    )
    .limit(100);

  let requeued = 0;
  let expired = 0;

  for (const row of stale) {
    if (_beforeReclaimUpdateHookForTest) {
      await _beforeReclaimUpdateHookForTest(row);
    }
    // 原子 CAS 守卫：在两个回收分支都复验过期时间与租约代际/令牌哈希，
    // 防止在 SELECT 与 UPDATE 之间被心跳续租或被另一回收进程重投并重新领单后遭到旧快照误回收。
    const staleLeaseGuard = and(
      eq(judgeTaskLeases.id, row.id),
      eq(judgeTaskLeases.status, "leased"),
      eq(judgeTaskLeases.attempt_count, row.attempt_count),
      row.lease_token_hash !== null
        ? eq(judgeTaskLeases.lease_token_hash, row.lease_token_hash)
        : isNull(judgeTaskLeases.lease_token_hash),
      row.node_id !== null
        ? eq(judgeTaskLeases.node_id, row.node_id)
        : isNull(judgeTaskLeases.node_id),
      row.lease_expires_at !== null
        ? eq(judgeTaskLeases.lease_expires_at, row.lease_expires_at)
        : isNull(judgeTaskLeases.lease_expires_at),
      lte(judgeTaskLeases.lease_expires_at, nowIso),
    );

    if (row.attempt_count < MAX_LEASE_ATTEMPTS) {
      const updated = await db
        .update(judgeTaskLeases)
        .set({
          status: "queued",
          node_id: null,
          lease_token_hash: null,
          lease_expires_at: null,
          leased_at: null,
          // 失联重投时，prefer_dedicated 立即允许平台兜底接管
          ...(row.routing_mode === "prefer_dedicated"
            ? { fallback_after_at: nowIso }
            : {}),
        })
        .where(staleLeaseGuard)
        .returning({ id: judgeTaskLeases.id });
      if (updated.length > 0) {
        requeued++;
        await notifyJudgeTaskAvailable(row.domain_id, row.resource_pool);
      }
    } else {
      // 两阶段可重试终态收敛：先原子撤销失联节点的令牌/归属并申请短暂收敛租期（保持 status = 'leased'），
      // 待 platform_error 终态结果真正持久化后再将租约置为 expired。
      // 若写回期间遇到瞬时 DB 故障或进程崩溃，租约仍为 leased 且终态收敛租期到期后会被下一轮回收自动重试，
      // 防止自测/提交永久卡死在 judging。
      const finalizeClaimUntil = new Date(
        Date.now() + RECLAIM_FINALIZE_TTL_MS,
      ).toISOString();
      const claimed = await db
        .update(judgeTaskLeases)
        .set({
          node_id: null,
          lease_token_hash: null,
          lease_expires_at: finalizeClaimUntil,
        })
        .where(staleLeaseGuard)
        .returning({ id: judgeTaskLeases.id });
      if (claimed.length === 0) continue;

      try {
        const authoritativeVersionId =
          typeof row.task_payload.problem_version_id === "string"
            ? row.task_payload.problem_version_id
            : undefined;
        await requireEvaluationCallbacks().handleResultMessage({
          submission_id: row.submission_id,
          task_kind: row.task_kind,
          run_id: row.run_id,
          ...(row.task_kind === "submission"
            ? { attempt_id: row.run_id }
            : { self_test_run_id: row.run_id }),
          ...(authoritativeVersionId
            ? { problem_version_id: authoritativeVersionId }
            : {}),
          rejudge_seq: Number(row.task_payload.rejudge_seq ?? 0),
          evaluation_protocol_version: 3,
          result_kind: "platform_error",
          status: "error",
          score: 0,
          output: "评测机多次失联超时，请联系管理员检查评测节点状态或重新提交",
          details: {},
        });

        const finalized = await db
          .update(judgeTaskLeases)
          .set({
            status: "expired",
            finished_at: new Date().toISOString(),
          })
          .where(
            and(
              eq(judgeTaskLeases.id, row.id),
              eq(judgeTaskLeases.status, "leased"),
              eq(judgeTaskLeases.lease_expires_at, finalizeClaimUntil),
            ),
          )
          .returning({ id: judgeTaskLeases.id });
        if (finalized.length > 0) {
          expired++;
        }
      } catch (err) {
        logger.error("过期租约写回平台错误失败，保留 leased 以便下轮重试", {
          lease_id: row.id,
          err,
        });
        // 尽力立即释放收敛租期，让下一轮回收立即重试；若本步也失败，60s 后仍会自动到期重试。
        await db
          .update(judgeTaskLeases)
          .set({ lease_expires_at: nowIso })
          .where(
            and(
              eq(judgeTaskLeases.id, row.id),
              eq(judgeTaskLeases.status, "leased"),
              eq(judgeTaskLeases.lease_expires_at, finalizeClaimUntil),
            ),
          )
          .catch(() => {});
      }
    }
  }
  return { requeued, expired };
}

/** 启动租约回收常驻 Worker。 */
export function startJudgeLeaseReclaimWorker(): ManagedTask {
  return startPeriodicTask({
    name: "judge-lease-reclaimer",
    intervalMs: RECLAIM_INTERVAL_MS,
    run: async () => {
      const res = await reclaimExpiredJudgeLeases();
      if (res.requeued > 0 || res.expired > 0) {
        logger.warn("已回收过期评测租约", res);
      }
    },
  });
}

export interface QueuedLeaseSummary {
  submission_id: string;
  resource_pool: "oi-native" | "ai";
  run_id: string;
  rejudge_seq: number;
}

/** 按调度优先级列出当前 `queued` 租约（用于队列页与排队位置估算）。 */
export async function listQueuedLeaseTasks(
  limit: number,
): Promise<QueuedLeaseSummary[]> {
  const db = getDb();
  const baseQuery = db
    .select({
      submission_id: judgeTaskLeases.submission_id,
      resource_pool: judgeTaskLeases.resource_pool,
      run_id: judgeTaskLeases.run_id,
      task_payload: judgeTaskLeases.task_payload,
    })
    .from(judgeTaskLeases)
    .where(eq(judgeTaskLeases.status, "queued"))
    .orderBy(judgeTaskLeases.priority_rank, judgeTaskLeases.created_at);
  const rows = limit > 0 ? await baseQuery.limit(limit) : await baseQuery;
  return rows.map((row) => ({
    submission_id: row.submission_id,
    resource_pool: row.resource_pool,
    run_id: row.run_id,
    rejudge_seq: Number(row.task_payload?.rejudge_seq ?? 0),
  }));
}

/** 当前排队中的评测租约总数。 */
export async function countQueuedLeases(): Promise<number> {
  const [row] = await getDb()
    .select({ count: sql<number>`count(*)::int` })
    .from(judgeTaskLeases)
    .where(eq(judgeTaskLeases.status, "queued"));
  return Number(row?.count ?? 0);
}

/** 查询指定提交在所属资源池中的 1-based 排队位置。 */
export async function getQueuedLeasePosition(
  submissionId: string,
): Promise<{ position: number | null; queueLength: number }> {
  const db = getDb();
  const [target] = await db
    .select({
      id: judgeTaskLeases.id,
      resource_pool: judgeTaskLeases.resource_pool,
      priority_rank: judgeTaskLeases.priority_rank,
      created_at: judgeTaskLeases.created_at,
    })
    .from(judgeTaskLeases)
    .where(
      and(
        eq(judgeTaskLeases.submission_id, submissionId),
        eq(judgeTaskLeases.status, "queued"),
      ),
    )
    .limit(1);
  if (!target) {
    return { position: null, queueLength: await countQueuedLeases() };
  }
  const [counts] = await db
    .select({
      ahead: sql<number>`count(*) filter (where
        ${judgeTaskLeases.priority_rank} < ${target.priority_rank}
        or (${judgeTaskLeases.priority_rank} = ${target.priority_rank}
            and ${judgeTaskLeases.created_at} < ${target.created_at})
      )::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(judgeTaskLeases)
    .where(
      and(
        eq(judgeTaskLeases.status, "queued"),
        eq(judgeTaskLeases.resource_pool, target.resource_pool),
      ),
    );
  return {
    position: Number(counts?.ahead ?? 0) + 1,
    queueLength: Number(counts?.total ?? 0),
  };
}

/** 按资源池汇总 PostgreSQL 评测租约表的队列深度。 */
export async function readLeasePoolHealth(): Promise<{
  judge: {
    queue_length: number;
    processing_length: number;
    dead_length: number;
  };
  pools: Record<
    "oi-native" | "ai",
    { queue_length: number; processing_length: number; dead_length: number }
  >;
}> {
  const rows = await getDb()
    .select({
      pool: judgeTaskLeases.resource_pool,
      status: judgeTaskLeases.status,
      count: sql<number>`count(*)::int`,
    })
    .from(judgeTaskLeases)
    .where(inArray(judgeTaskLeases.status, ["queued", "leased", "expired"]))
    .groupBy(judgeTaskLeases.resource_pool, judgeTaskLeases.status);

  const pools = {
    "oi-native": { queue_length: 0, processing_length: 0, dead_length: 0 },
    ai: { queue_length: 0, processing_length: 0, dead_length: 0 },
  };
  for (const row of rows) {
    const entry = pools[row.pool];
    if (!entry) continue;
    const count = Number(row.count ?? 0);
    if (row.status === "queued") entry.queue_length += count;
    else if (row.status === "leased") entry.processing_length += count;
    else if (row.status === "expired") entry.dead_length += count;
  }
  return {
    judge: {
      queue_length: pools["oi-native"].queue_length + pools.ai.queue_length,
      processing_length: pools["oi-native"].processing_length +
        pools.ai.processing_length,
      dead_length: pools["oi-native"].dead_length + pools.ai.dead_length,
    },
    pools,
  };
}

/** 检查指定 run_id 集合中哪些已有在途/排队租约。 */
export async function findActiveLeaseRunIds(
  runIds: string[],
): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const rows = await getDb()
    .select({ run_id: judgeTaskLeases.run_id })
    .from(judgeTaskLeases)
    .where(
      and(
        inArray(judgeTaskLeases.run_id, runIds),
        inArray(judgeTaskLeases.status, ["queued", "leased"]),
      ),
    );
  return new Set(rows.map((r) => r.run_id));
}

/**
 * 批量查询一批提交/自测最近一次实际承接评测的评测机及原始归属（用于评测队列标识展示）。
 */
export async function findJudgeNodesForSubmissions(
  submissionIds: string[],
): Promise<Map<string, QueueItemJudgeNode>> {
  const result = new Map<string, QueueItemJudgeNode>();
  const uniqueIds = Array.from(new Set(submissionIds.filter(Boolean)));
  if (uniqueIds.length === 0) return result;

  const db = getDb();
  const nodeIdBySubmission = new Map<string, string>();

  // 1. 优先从 judge_task_leases 取最近一次已分配节点的租约（同时覆盖正式提交与自测）
  const leaseRows = await db
    .select({
      submission_id: judgeTaskLeases.submission_id,
      node_id: judgeTaskLeases.node_id,
    })
    .from(judgeTaskLeases)
    .where(
      and(
        inArray(judgeTaskLeases.submission_id, uniqueIds),
        isNotNull(judgeTaskLeases.node_id),
      ),
    )
    .orderBy(
      desc(
        sql`coalesce(${judgeTaskLeases.leased_at}, ${judgeTaskLeases.created_at})`,
      ),
      desc(judgeTaskLeases.created_at),
    );
  for (const row of leaseRows) {
    if (row.node_id && !nodeIdBySubmission.has(row.submission_id)) {
      nodeIdBySubmission.set(row.submission_id, row.node_id);
    }
  }

  // 2. 兜底：若租约历史已清理，从正式提交关联的 evaluation_attempts.judge_node_id 读取
  const missingIds = uniqueIds.filter((id) => !nodeIdBySubmission.has(id));
  if (missingIds.length > 0) {
    const attemptRows = await db
      .select({
        submission_id: submissions.id,
        node_id: evaluationAttempts.judge_node_id,
      })
      .from(submissions)
      .innerJoin(
        evaluationAttempts,
        eq(
          evaluationAttempts.id,
          sql`coalesce(${submissions.active_attempt_id}, ${submissions.latest_attempt_id}, ${submissions.effective_attempt_id})`,
        ),
      )
      .where(
        and(
          inArray(submissions.id, missingIds),
          isNotNull(evaluationAttempts.judge_node_id),
        ),
      );
    for (const row of attemptRows) {
      if (row.node_id && !nodeIdBySubmission.has(row.submission_id)) {
        nodeIdBySubmission.set(row.submission_id, row.node_id);
      }
    }
  }

  const nodeIds = Array.from(new Set(nodeIdBySubmission.values()));
  if (nodeIds.length === 0) return result;

  const nodeRows = await db
    .select({
      id: judgeNodes.id,
      slug: judgeNodes.slug,
      name: judgeNodes.name,
      owner_type: judgeNodes.owner_type,
      owner_domain_slug: domains.slug,
      owner_domain_name: domains.name,
    })
    .from(judgeNodes)
    .leftJoin(domains, eq(judgeNodes.owner_domain_id, domains.id))
    .where(inArray(judgeNodes.id, nodeIds));

  const infoByNodeId = new Map<string, QueueItemJudgeNode>();
  for (const node of nodeRows) {
    infoByNodeId.set(node.id, {
      id: node.id,
      slug: node.slug,
      name: node.name,
      owner_type: node.owner_type,
      owner_domain_slug: node.owner_type === "domain"
        ? (node.owner_domain_slug ?? null)
        : null,
      owner_domain_name: node.owner_type === "domain"
        ? (node.owner_domain_name ?? null)
        : null,
    });
  }

  for (const [submissionId, nodeId] of nodeIdBySubmission.entries()) {
    const info = infoByNodeId.get(nodeId);
    if (info) result.set(submissionId, info);
  }
  return result;
}
