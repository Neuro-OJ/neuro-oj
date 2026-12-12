/**
 * 评测机 HTTPS 出站协议端点（`/api/v1/judge-agent/*`）。
 *
 * 适用于官方内置评测机（内网 HTTP）与外部域管理员自带机器（公网 HTTPS）。
 * 认证方式：`Authorization: Bearer noj_jn_...`；租约操作附带 `X-Lease-Token`。
 */
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import {
  type JudgeNodeCapabilities,
  judgeNodes,
} from "../../shared/db/schema.ts";
import { NotFoundError } from "../../shared/base/errors.ts";
import {
  canonicalOfficialImageRef,
  OFFICIAL_JUDGE_IMAGES,
  type OfficialJudgeImagePool,
  requiredOfficialImageVersion,
} from "../../shared/judge/official-images.ts";
import { deliverStoredArtifact } from "../../modules/assets/index.ts";
import { getSetting } from "../../shared/config/system-settings.ts";
import { parseJsonBody } from "../../shared/http/request.ts";
import {
  getAuthedJudgeNode,
  judgeNodeAuthMiddleware,
  type JudgeNodeRow,
} from "./auth.ts";
import {
  completeJudgeLease,
  pollNextLeaseForNode,
  renewNodeLeasesAndFetchCancellations,
  reportLeaseProgress,
  verifyNodeLease,
} from "./leases.ts";
import { cacheNodeHeartbeat } from "./service.ts";
import { waitForJudgeTaskWakeup } from "./wakeup.ts";

export const judgeAgentRouter = new Hono();

judgeAgentRouter.use("/judge-agent/*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});
judgeAgentRouter.use("/judge-agent/*", judgeNodeAuthMiddleware);

function buildDesiredConfig(node: JudgeNodeRow) {
  const version = requiredOfficialImageVersion();
  const maintenance = getSetting("maintenance_mode")?.value === true;
  return {
    status: node.status,
    draining: maintenance || node.status === "draining" ||
      node.runtime_overrides.draining === true,
    max_concurrent: node.runtime_overrides.max_concurrent ?? null,
    enabled_pools: node.runtime_overrides.enabled_pools ?? null,
    heartbeat_interval_sec: node.runtime_overrides.heartbeat_interval_sec ?? 10,
    required_image_version: version,
    official_images: OFFICIAL_JUDGE_IMAGES.map((spec) => ({
      name: spec.name,
      pool: spec.pool,
      required_ref: canonicalOfficialImageRef(spec.name, {
        requiredVersion: version,
      }),
    })),
  };
}

function clientIpFromRequest(
  c: { req: { header: (k: string) => string | undefined } },
): string | null {
  const xff = c.req.header("x-forwarded-for");
  if (xff) return xff.split(",")[0]?.trim() || null;
  return c.req.header("x-real-ip")?.trim() || null;
}

function heartbeatTtlSec(node: JudgeNodeRow): number {
  return Math.max(
    45,
    (node.runtime_overrides.heartbeat_interval_sec ?? 10) * 3,
  );
}

interface HeartbeatBody {
  judge_version?: string;
  pools?: OfficialJudgeImagePool[];
  max_concurrent?: number;
  active_tasks?: number;
  completed_tasks_total?: number;
  failed_tasks_total?: number;
  orphan_containers?: number;
  cache_items?: number;
  cache_bytes?: number;
  work_dir_bytes?: number;
  allow_evaluator_network?: boolean;
  official_images?: Record<string, string[]>;
  arch?: string;
  active_lease_ids?: string[];
}

const OFFICIAL_IMAGE_NAME_SET = new Set<string>(
  OFFICIAL_JUDGE_IMAGES.map((spec) => spec.name),
);

function sanitizeOfficialImages(
  raw: Record<string, unknown>,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!OFFICIAL_IMAGE_NAME_SET.has(key)) continue;
    if (!Array.isArray(value)) continue;
    const tags = value
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .map((t) => t.trim().slice(0, 256))
      .slice(0, 32);
    result[key] = tags;
  }
  return result;
}

function sanitizeCapabilities(body: HeartbeatBody): JudgeNodeCapabilities {
  const pools = Array.isArray(body.pools)
    ? body.pools.filter((p): p is OfficialJudgeImagePool =>
      p === "oi-native" || p === "ai"
    )
    : undefined;
  return {
    ...(typeof body.judge_version === "string"
      ? { judge_version: body.judge_version.slice(0, 64) }
      : {}),
    ...(pools && pools.length > 0 ? { pools } : {}),
    ...(typeof body.max_concurrent === "number"
      ? { max_concurrent: Math.max(0, Math.floor(body.max_concurrent)) }
      : {}),
    ...(typeof body.active_tasks === "number"
      ? { active_tasks: Math.max(0, Math.floor(body.active_tasks)) }
      : {}),
    ...(typeof body.completed_tasks_total === "number"
      ? {
        completed_tasks_total: Math.max(
          0,
          Math.floor(body.completed_tasks_total),
        ),
      }
      : {}),
    ...(typeof body.failed_tasks_total === "number"
      ? { failed_tasks_total: Math.max(0, Math.floor(body.failed_tasks_total)) }
      : {}),
    ...(typeof body.orphan_containers === "number"
      ? { orphan_containers: Math.max(0, Math.floor(body.orphan_containers)) }
      : {}),
    ...(typeof body.cache_items === "number"
      ? { cache_items: Math.max(0, Math.floor(body.cache_items)) }
      : {}),
    ...(typeof body.cache_bytes === "number"
      ? { cache_bytes: Math.max(0, Math.floor(body.cache_bytes)) }
      : {}),
    ...(typeof body.work_dir_bytes === "number"
      ? { work_dir_bytes: Math.max(0, Math.floor(body.work_dir_bytes)) }
      : {}),
    ...(typeof body.allow_evaluator_network === "boolean"
      ? { allow_evaluator_network: body.allow_evaluator_network }
      : {}),
    ...(body.official_images &&
        typeof body.official_images === "object" &&
        !Array.isArray(body.official_images)
      ? {
        official_images: sanitizeOfficialImages(
          body.official_images as Record<string, unknown>,
        ),
      }
      : {}),
    ...(typeof body.arch === "string" ? { arch: body.arch.slice(0, 32) } : {}),
  };
}

/** 1. 节点启动握手：激活 pending 节点并下发初始远程配置。 */
judgeAgentRouter.post("/judge-agent/handshake", async (c) => {
  const node = getAuthedJudgeNode(c);
  const body = await parseJsonBody<HeartbeatBody>(c).catch(
    () => ({} as HeartbeatBody),
  );
  const caps = sanitizeCapabilities(body);
  const nowIso = new Date().toISOString();
  const nextStatus = node.status === "pending" ? "active" : node.status;

  const [updated] = await getDb()
    .update(judgeNodes)
    .set({
      status: nextStatus,
      reported_capabilities: { ...node.reported_capabilities, ...caps },
      judge_version: caps.judge_version ?? node.judge_version,
      last_ip: clientIpFromRequest(c),
      last_seen_at: nowIso,
      updated_at: nowIso,
    })
    .where(eq(judgeNodes.id, node.id))
    .returning();

  await cacheNodeHeartbeat(node.id, {
    active_tasks: caps.active_tasks ?? 0,
    max_concurrent: caps.max_concurrent ?? 2,
    completed_tasks_total: caps.completed_tasks_total ?? 0,
    failed_tasks_total: caps.failed_tasks_total ?? 0,
    orphan_containers: caps.orphan_containers ?? 0,
    cache_items: caps.cache_items ?? 0,
    cache_bytes: caps.cache_bytes ?? 0,
    work_dir_bytes: caps.work_dir_bytes ?? 0,
    pools: caps.pools ?? ["oi-native", "ai"],
    official_images: caps.official_images ?? {},
    allow_evaluator_network: caps.allow_evaluator_network ?? false,
    judge_version: caps.judge_version ?? "",
    updated_at_ms: Date.now(),
  }, heartbeatTtlSec(updated ?? node));

  return c.json({
    data: {
      node_id: node.id,
      name: node.name,
      scope: node.scope,
      desired_config: buildDesiredConfig(updated ?? node),
    },
  });
});

/** 2. 节点心跳（每 10s）：上报指标 + 批量续租 + 下发远程配置与取消清单。 */
judgeAgentRouter.post("/judge-agent/heartbeat", async (c) => {
  const node = getAuthedJudgeNode(c);
  const body = await parseJsonBody<HeartbeatBody>(c).catch(
    () => ({} as HeartbeatBody),
  );
  const caps = sanitizeCapabilities(body);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  await cacheNodeHeartbeat(node.id, {
    active_tasks: caps.active_tasks ?? 0,
    max_concurrent: caps.max_concurrent ?? 2,
    completed_tasks_total: caps.completed_tasks_total ?? 0,
    failed_tasks_total: caps.failed_tasks_total ?? 0,
    orphan_containers: caps.orphan_containers ?? 0,
    cache_items: caps.cache_items ?? 0,
    cache_bytes: caps.cache_bytes ?? 0,
    work_dir_bytes: caps.work_dir_bytes ?? 0,
    pools: caps.pools ?? ["oi-native", "ai"],
    official_images: caps.official_images ?? {},
    allow_evaluator_network: caps.allow_evaluator_network ?? false,
    judge_version: caps.judge_version ?? node.judge_version ?? "",
    updated_at_ms: nowMs,
  }, heartbeatTtlSec(node));

  // 低频落库（每 25 秒或首次/镜像清单变化时写 PG，保证低于在线窗口且不打爆 DB）
  const lastSeenMs = node.last_seen_at ? Date.parse(node.last_seen_at) : 0;
  const imagesChanged = caps.official_images !== undefined &&
    JSON.stringify(caps.official_images) !==
      JSON.stringify(node.reported_capabilities.official_images ?? {});
  if (
    node.status === "pending" ||
    !Number.isFinite(lastSeenMs) ||
    nowMs - lastSeenMs >= 25_000 ||
    imagesChanged
  ) {
    await getDb()
      .update(judgeNodes)
      .set({
        status: node.status === "pending" ? "active" : node.status,
        reported_capabilities: { ...node.reported_capabilities, ...caps },
        judge_version: caps.judge_version ?? node.judge_version,
        last_ip: clientIpFromRequest(c),
        last_seen_at: nowIso,
        updated_at: nowIso,
      })
      .where(eq(judgeNodes.id, node.id));
  }

  const activeLeaseIds = Array.isArray(body.active_lease_ids)
    ? body.active_lease_ids.filter((id): id is string => typeof id === "string")
    : [];
  const cancelledLeaseIds = await renewNodeLeasesAndFetchCancellations(
    node,
    activeLeaseIds,
  );

  return c.json({
    data: {
      desired_config: buildDesiredConfig(node),
      cancelled_lease_ids: cancelledLeaseIds,
    },
  });
});

/** 3. 长轮询领单（最多等待 20s，支持唤醒秒级派发）。 */
judgeAgentRouter.post("/judge-agent/poll", async (c) => {
  const node = getAuthedJudgeNode(c);
  if (
    getSetting("maintenance_mode")?.value === true ||
    node.status !== "active" ||
    node.runtime_overrides.draining === true
  ) {
    return c.body(null, 204);
  }

  const body = await parseJsonBody<{ wait_ms?: number }>(c).catch(
    () => ({ wait_ms: 0 }),
  );
  const maxWaitMs = Math.min(
    20_000,
    Math.max(0, Number(body.wait_ms ?? 15_000) || 0),
  );

  const deadline = Date.now() + maxWaitMs;
  while (true) {
    if (getSetting("maintenance_mode")?.value === true) {
      return c.body(null, 204);
    }
    const leased = await pollNextLeaseForNode(node);
    if (leased) {
      return c.json({ data: leased });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return c.body(null, 204);
    }
    await waitForJudgeTaskWakeup(Math.min(remaining, 2_000), c.req.raw.signal);
    if (c.req.raw.signal.aborted) {
      return c.body(null, 204);
    }
  }
});

/** 4. 租约鉴权流式下载支持包或用户产物（不暴露内网 MinIO/S3 凭据或地址）。 */
judgeAgentRouter.get("/judge-agent/leases/:leaseId/assets/:kind", async (c) => {
  const node = getAuthedJudgeNode(c);
  const leaseId = c.req.param("leaseId");
  const kind = c.req.param("kind");
  if (kind !== "support" && kind !== "artifact") {
    throw new NotFoundError("未知资产类型");
  }
  const lease = await verifyNodeLease(
    node,
    leaseId,
    c.req.header("x-lease-token"),
  );
  if (lease.status !== "leased") {
    throw new NotFoundError("租约已结束，资产下载通道已关闭");
  }

  const storageUrl = kind === "support"
    ? lease.support_storage_url
    : lease.artifact_storage_url;
  if (!storageUrl) {
    throw new NotFoundError("该任务未附带对应资产");
  }

  return await deliverStoredArtifact(storageUrl, `${kind}.zip`);
});

/** 5. 上报 OI 评测实时进度。 */
judgeAgentRouter.post("/judge-agent/leases/:leaseId/progress", async (c) => {
  const node = getAuthedJudgeNode(c);
  const body = await parseJsonBody<Record<string, unknown>>(c);
  await reportLeaseProgress(
    node,
    c.req.param("leaseId"),
    c.req.header("x-lease-token"),
    body,
  );
  return c.json({ data: { ok: true } });
});

/** 6. 回传最终评测结果（强绑定租约防伪造）。 */
judgeAgentRouter.post("/judge-agent/leases/:leaseId/result", async (c) => {
  const node = getAuthedJudgeNode(c);
  const body = await parseJsonBody<Record<string, unknown>>(c);
  const outcome = await completeJudgeLease(
    node,
    c.req.param("leaseId"),
    c.req.header("x-lease-token"),
    body,
  );
  return c.json({ data: outcome });
});
