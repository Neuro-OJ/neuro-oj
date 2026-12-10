/**
 * 评测机心跳缓存、在线状态判定、有效池计算与节点视图水合。
 */
import { asc, inArray } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import {
  domains,
  type JudgeNodeCapabilities,
  judgeNodeGrants,
  type JudgeNodeRuntimeOverrides,
  judgeNodes,
} from "../../shared/db/schema.ts";
import {
  evaluateNodeImageCompliance,
  type OfficialJudgeImagePool,
} from "../../shared/judge/official-images.ts";
import { getRedis } from "../../shared/mq/connection.ts";
import {
  type JudgeNodeGrantView,
  type JudgeNodeHeartbeatCache,
  type JudgeNodeView,
  VALID_POOLS,
} from "./types.ts";

const NODE_HEARTBEAT_PREFIX = "noj:judge_node:hb:";
const NODE_ONLINE_WINDOW_MS = 35_000;

/** 将节点心跳快照写入 Redis TTL 缓存（best-effort）。 */
export async function cacheNodeHeartbeat(
  nodeId: string,
  hb: JudgeNodeHeartbeatCache,
  ttlSec = 45,
): Promise<void> {
  try {
    const redis = getRedis();
    if (redis.status === "ready") {
      await redis.set(
        `${NODE_HEARTBEAT_PREFIX}${nodeId}`,
        JSON.stringify(hb),
        "EX",
        Math.max(45, ttlSec),
      );
    }
  } catch {
    // 忽略 Redis 写入异常，降级读 DB last_seen_at
  }
}

/** 批量读取 Redis 中的节点高频心跳缓存。 */
export async function readCachedNodeHeartbeats(
  nodeIds: readonly string[],
): Promise<Map<string, JudgeNodeHeartbeatCache>> {
  const result = new Map<string, JudgeNodeHeartbeatCache>();
  if (nodeIds.length === 0) return result;
  try {
    const redis = getRedis();
    if (redis.status !== "ready") return result;
    const keys = nodeIds.map((id) => `${NODE_HEARTBEAT_PREFIX}${id}`);
    const values = await redis.mget(...keys);
    for (let i = 0; i < nodeIds.length; i++) {
      const raw = values[i];
      if (!raw) continue;
      try {
        result.set(nodeIds[i]!, JSON.parse(raw) as JudgeNodeHeartbeatCache);
      } catch {
        // ignore malformed
      }
    }
  } catch {
    // fallback to DB
  }
  return result;
}

/** 根据 Redis 心跳或 DB `last_seen_at` 判断节点是否在线。 */
export function isNodeOnline(
  node: typeof judgeNodes.$inferSelect,
  cached?: JudgeNodeHeartbeatCache,
  nowMs = Date.now(),
): boolean {
  if (node.status === "disabled" || node.status === "revoked") return false;
  const windowMs = Math.max(
    NODE_ONLINE_WINDOW_MS,
    (node.runtime_overrides.heartbeat_interval_sec ?? 10) * 3 * 1000,
  );
  if (cached && nowMs - cached.updated_at_ms <= windowMs) {
    return true;
  }
  if (!node.last_seen_at) return false;
  const seenMs = Date.parse(node.last_seen_at);
  return Number.isFinite(seenMs) && nowMs - seenMs <= windowMs;
}

/** 计算节点有效启用池（节点上报 ∩ 管理员远程覆盖）。 */
export function effectiveNodePools(
  capabilities: JudgeNodeCapabilities,
  overrides: JudgeNodeRuntimeOverrides,
): OfficialJudgeImagePool[] {
  const reported = (capabilities.pools ?? VALID_POOLS).filter(
    (p): p is OfficialJudgeImagePool => p === "oi-native" || p === "ai",
  );
  const base = reported.length > 0 ? reported : [...VALID_POOLS];
  if (overrides.enabled_pools && overrides.enabled_pools.length > 0) {
    return base.filter((p) => overrides.enabled_pools!.includes(p));
  }
  return base;
}

/** 合并落库能力与 Redis 最新高频心跳快照。 */
export function mergeNodeCapabilities(
  reported: JudgeNodeCapabilities,
  cached?: JudgeNodeHeartbeatCache,
): JudgeNodeCapabilities {
  if (!cached) return { ...reported };
  return {
    ...reported,
    active_tasks: cached.active_tasks,
    max_concurrent: cached.max_concurrent,
    completed_tasks_total: cached.completed_tasks_total,
    failed_tasks_total: cached.failed_tasks_total,
    orphan_containers: cached.orphan_containers,
    cache_items: cached.cache_items,
    cache_bytes: cached.cache_bytes,
    work_dir_bytes: cached.work_dir_bytes,
    pools: cached.pools,
    official_images: cached.official_images,
    allow_evaluator_network: cached.allow_evaluator_network,
    judge_version: cached.judge_version,
  };
}

/** 批量补全评测机节点的域信息、心跳状态、镜像合规与授权视图。 */
export async function hydrateNodeViews(
  rows: (typeof judgeNodes.$inferSelect)[],
): Promise<JudgeNodeView[]> {
  if (rows.length === 0) return [];
  const db = getDb();
  const nodeIds = rows.map((r) => r.id);
  const [grants, cachedMap] = await Promise.all([
    db.select().from(judgeNodeGrants).where(
      inArray(judgeNodeGrants.node_id, nodeIds),
    ).orderBy(asc(judgeNodeGrants.priority), asc(judgeNodeGrants.created_at)),
    readCachedNodeHeartbeats(nodeIds),
  ]);

  const domainIds = new Set<string>();
  for (const r of rows) {
    if (r.owner_domain_id) domainIds.add(r.owner_domain_id);
  }
  for (const g of grants) domainIds.add(g.domain_id);

  const domainMap = new Map<string, { slug: string; name: string }>();
  if (domainIds.size > 0) {
    const domainRows = await db
      .select({ id: domains.id, slug: domains.slug, name: domains.name })
      .from(domains)
      .where(inArray(domains.id, [...domainIds]));
    for (const d of domainRows) domainMap.set(d.id, d);
  }

  const grantsByNode = new Map<string, JudgeNodeGrantView[]>();
  for (const g of grants) {
    const dom = domainMap.get(g.domain_id);
    const list = grantsByNode.get(g.node_id) ?? [];
    list.push({
      id: g.id,
      node_id: g.node_id,
      domain_id: g.domain_id,
      domain_slug: dom?.slug,
      domain_name: dom?.name,
      grant_status: g.grant_status,
      priority: g.priority,
      allowed_pools: g.allowed_pools,
      created_at: g.created_at,
      updated_at: g.updated_at,
    });
    grantsByNode.set(g.node_id, list);
  }

  return rows.map((row) => {
    const cached = cachedMap.get(row.id);
    const mergedCaps = mergeNodeCapabilities(
      row.reported_capabilities,
      cached,
    );
    const pools = effectiveNodePools(mergedCaps, row.runtime_overrides);
    const judgeVersion = cached?.judge_version ?? row.judge_version;
    const compliance = evaluateNodeImageCompliance(
      mergedCaps.official_images,
      pools,
      { judgeVersion },
    );
    const ownerDom = row.owner_domain_id
      ? domainMap.get(row.owner_domain_id)
      : null;

    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      owner_type: row.owner_type,
      owner_domain_id: row.owner_domain_id,
      owner_domain_slug: ownerDom?.slug ?? null,
      owner_domain_name: ownerDom?.name ?? null,
      scope: row.scope,
      status: row.status,
      token_prefix: row.token_prefix,
      online: isNodeOnline(row, cached),
      judge_version: cached?.judge_version ?? row.judge_version,
      last_ip: row.last_ip,
      last_seen_at: cached
        ? new Date(cached.updated_at_ms).toISOString()
        : row.last_seen_at,
      reported_capabilities: mergedCaps,
      runtime_overrides: row.runtime_overrides,
      image_compliance: compliance,
      grants: grantsByNode.get(row.id) ?? [],
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  });
}
