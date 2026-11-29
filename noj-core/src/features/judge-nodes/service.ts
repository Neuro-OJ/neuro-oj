/**
 * 评测机节点生命周期、多域授权（域专属 / 多域共用 / 全平台通用）与域路由策略服务。
 */
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import {
  domainJudgePolicies,
  type DomainJudgeRoutingMode,
  domains,
  type JudgeGrantStatus,
  type JudgeNodeCapabilities,
  judgeNodeGrants,
  type JudgeNodeRuntimeOverrides,
  judgeNodes,
  type JudgeNodeStatus,
} from "../../shared/db/schema.ts";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import { getBuildInfo, UNKNOWN_VERSION } from "../../shared/base/build-info.ts";
import {
  assertWorkspacePermission,
  loadWorkspace,
} from "../../modules/access/contracts/cross-module/workspace_services_access.ts";
import { isUserAdmin } from "../../modules/access/index.ts";
import { DEFAULT_DOMAIN_ID } from "../../shared/workspace/types.ts";
import {
  canonicalOfficialImageRef,
  evaluateNodeImageCompliance,
  type NodeImageComplianceReport,
  OFFICIAL_JUDGE_IMAGES,
  officialImageRegistry,
  type OfficialJudgeImagePool,
  requiredOfficialImageVersion,
} from "../../shared/judge/official-images.ts";
import { getRedis } from "../../shared/mq/connection.ts";
import { generateOpaqueToken, hashToken, NODE_TOKEN_PREFIX } from "./auth.ts";

export const BUILTIN_JUDGE_NODE_ID = "builtin-official-judge";
const NODE_HEARTBEAT_PREFIX = "noj:judge_node:hb:";
const NODE_ONLINE_WINDOW_MS = 35_000;
const VALID_POOLS: readonly OfficialJudgeImagePool[] = ["oi-native", "ai"];

export interface JudgeNodeHeartbeatCache {
  active_tasks: number;
  max_concurrent: number;
  completed_tasks_total: number;
  failed_tasks_total: number;
  orphan_containers: number;
  cache_items: number;
  cache_bytes: number;
  work_dir_bytes: number;
  pools: OfficialJudgeImagePool[];
  official_images: Record<string, string[]>;
  allow_evaluator_network: boolean;
  judge_version: string;
  updated_at_ms: number;
}

export interface JudgeNodeGrantView {
  id: string;
  node_id: string;
  node_slug?: string;
  node_name?: string;
  owner_domain_slug?: string | null;
  owner_domain_name?: string | null;
  domain_id: string;
  domain_slug?: string;
  domain_name?: string;
  grant_status: JudgeGrantStatus;
  priority: number;
  allowed_pools: OfficialJudgeImagePool[];
  created_at: string;
  updated_at: string;
}

export interface JudgeNodeView {
  id: string;
  slug: string;
  name: string;
  description: string;
  owner_type: "platform" | "domain";
  owner_domain_id: string | null;
  owner_domain_slug?: string | null;
  owner_domain_name?: string | null;
  scope: "domains" | "global";
  status: JudgeNodeStatus;
  token_prefix: string;
  online: boolean;
  judge_version: string | null;
  last_ip: string | null;
  last_seen_at: string | null;
  reported_capabilities: JudgeNodeCapabilities;
  runtime_overrides: JudgeNodeRuntimeOverrides;
  image_compliance: NodeImageComplianceReport;
  grants: JudgeNodeGrantView[];
  created_at: string;
  updated_at: string;
}

export interface CreateNodeResult {
  node: JudgeNodeView;
  /** 明文令牌：仅创建与轮换时返回一次，绝不再次展示。 */
  node_token: string;
  deploy_commands: {
    pull_images: string[];
    docker_run: string;
  };
}

export interface DomainJudgePolicyView {
  domain_id: string;
  routing_mode: DomainJudgeRoutingMode;
  fallback_wait_timeout_sec: number;
  allow_global_external_nodes: boolean;
  updated_at: string | null;
}

const JUDGE_NODE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/;

function validateNodeName(name: unknown): string {
  if (typeof name !== "string") {
    throw new BadRequestError("评测机名称必须是字符串");
  }
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 64) {
    throw new BadRequestError("评测机名称长度需在 2–64 个字符之间");
  }
  return trimmed;
}

/** 严格校验评测机 slug：仅限 2–40 位常见 ASCII 字符（字母、数字、.、_、-），须以字母或数字开头。 */
export function validateNodeSlug(slug: unknown): string {
  if (typeof slug !== "string") {
    throw new BadRequestError("评测机 slug 必须是字符串");
  }
  const trimmed = slug.trim();
  if (!JUDGE_NODE_SLUG_RE.test(trimmed)) {
    throw new BadRequestError(
      "评测机 slug 仅允许 2–40 位常见 ASCII 可打印标识字符（A-Z、a-z、0-9、.、_、-），且须以字母或数字开头",
    );
  }
  return trimmed;
}

/** 未显式提供 slug 时，从节点名提取合法 ASCII 片段或回退为 `judge-<shortId>`。 */
function deriveDefaultNodeSlug(name: string, nodeId: string): string {
  const shortHex = nodeId.replace(/-/g, "").slice(0, 6).toLowerCase();
  const asciiStem = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[._-]+$/, "")
    .slice(0, 30);
  if (asciiStem.length >= 2 && JUDGE_NODE_SLUG_RE.test(asciiStem)) {
    return asciiStem;
  }
  return `judge-${shortHex}`;
}

async function resolveUniqueNodeSlug(
  ownerType: "platform" | "domain",
  ownerDomainId: string | null,
  explicitSlug: unknown,
  fallbackName: string,
  nodeId: string,
  excludeNodeId?: string,
): Promise<string> {
  const ownerScopeCond = ownerType === "platform"
    ? and(
      eq(judgeNodes.owner_type, "platform"),
      isNull(judgeNodes.owner_domain_id),
    )
    : and(
      eq(judgeNodes.owner_type, "domain"),
      eq(judgeNodes.owner_domain_id, ownerDomainId!),
    );

  const exists = async (candidate: string): Promise<boolean> => {
    const conds = [
      ownerScopeCond,
      sql`lower(${judgeNodes.slug}) = lower(${candidate})`,
    ];
    if (excludeNodeId) conds.push(ne(judgeNodes.id, excludeNodeId));
    const [hit] = await getDb()
      .select({ id: judgeNodes.id })
      .from(judgeNodes)
      .where(and(...conds))
      .limit(1);
    return Boolean(hit);
  };

  if (
    explicitSlug !== undefined && explicitSlug !== null && explicitSlug !== ""
  ) {
    const valid = validateNodeSlug(explicitSlug);
    if (await exists(valid)) {
      throw new ConflictError(`评测机 slug「${valid}」在当前域/平台下已存在`);
    }
    return valid;
  }

  const base = deriveDefaultNodeSlug(fallbackName, nodeId);
  if (!(await exists(base))) return base;
  const suffix = nodeId.replace(/-/g, "").slice(0, 6).toLowerCase();
  const withSuffix = `${base.slice(0, 33)}-${suffix}`;
  return JUDGE_NODE_SLUG_RE.test(withSuffix) ? withSuffix : `judge-${suffix}`;
}

function validatePools(pools: unknown): OfficialJudgeImagePool[] {
  if (!Array.isArray(pools) || pools.length === 0) {
    throw new BadRequestError("至少需要启用一个评测资源池（oi-native 或 ai）");
  }
  const dedup = new Set<OfficialJudgeImagePool>();
  for (const item of pools) {
    if (item !== "oi-native" && item !== "ai") {
      throw new BadRequestError(`不支持的资源池：${String(item)}`);
    }
    dedup.add(item);
  }
  return [...dedup];
}

function validateRuntimeOverrides(
  input: unknown,
): JudgeNodeRuntimeOverrides {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new BadRequestError("runtime_overrides 必须是 JSON 对象");
  }
  const obj = input as Record<string, unknown>;
  const out: JudgeNodeRuntimeOverrides = {};
  if (obj.max_concurrent !== undefined) {
    if (obj.max_concurrent === null) {
      out.max_concurrent = null;
    } else if (
      typeof obj.max_concurrent === "number" &&
      Number.isInteger(obj.max_concurrent) &&
      obj.max_concurrent >= 1 &&
      obj.max_concurrent <= 64
    ) {
      out.max_concurrent = obj.max_concurrent;
    } else {
      throw new BadRequestError("max_concurrent 必须是 1–64 的整数或 null");
    }
  }
  if (obj.enabled_pools !== undefined) {
    out.enabled_pools = obj.enabled_pools === null
      ? null
      : validatePools(obj.enabled_pools);
  }
  if (obj.draining !== undefined) {
    if (typeof obj.draining !== "boolean") {
      throw new BadRequestError("draining 必须是布尔值");
    }
    out.draining = obj.draining;
  }
  if (obj.heartbeat_interval_sec !== undefined) {
    if (obj.heartbeat_interval_sec === null) {
      out.heartbeat_interval_sec = null;
    } else if (
      typeof obj.heartbeat_interval_sec === "number" &&
      Number.isInteger(obj.heartbeat_interval_sec) &&
      obj.heartbeat_interval_sec >= 5 &&
      obj.heartbeat_interval_sec <= 60
    ) {
      out.heartbeat_interval_sec = obj.heartbeat_interval_sec;
    } else {
      throw new BadRequestError(
        "heartbeat_interval_sec 必须是 5–60 的整数或 null",
      );
    }
  }
  return out;
}

/**
 * 解析外部节点部署命令中 `noj-judge` Agent 镜像使用的应用版本标签。
 *
 * `noj-judge` 随主站应用一起发版，与 4 个评测运行时沙箱镜像解耦：
 * 1. 优先读取 `NOJ_VERSION`（与 `docker-compose.prod.yml` 的镜像标签完全一致）；
 * 2. 回退到本进程构建身份（`NOJ_BUILD_VERSION` / `deno.json` version，补全 `v` 前缀）；
 * 3. 均不可得时回退 `latest`。
 */
export function resolveJudgeAgentImageTag(): string {
  const envVersion = Deno.env.get("NOJ_VERSION")?.trim();
  if (envVersion) return envVersion;
  const buildVersion = getBuildInfo().version.trim();
  if (buildVersion && buildVersion !== UNKNOWN_VERSION) {
    return /^\d+\.\d+\.\d+/.test(buildVersion)
      ? `v${buildVersion}`
      : buildVersion;
  }
  return "latest";
}

/** 构造外部管理员接入主站的标准 Docker 命令与手动拉取官方镜像清单。 */
export function buildDeployCommands(
  nodeToken: string,
  allowedPools: readonly OfficialJudgeImagePool[] = VALID_POOLS,
): {
  pull_images: string[];
  docker_run: string;
} {
  const runtimeVersion = requiredOfficialImageVersion();
  const agentTag = resolveJudgeAgentImageTag();
  const registry = officialImageRegistry().replace(/\/+$/, "");
  const appUrl = (Deno.env.get("APP_URL")?.trim() || "https://neuro-oj.icu")
    .replace(/\/+$/, "");
  const judgeImage = `${registry}/noj-judge:${agentTag}`;
  const pools = allowedPools.length > 0 ? [...allowedPools] : [...VALID_POOLS];
  const pullImages = OFFICIAL_JUDGE_IMAGES
    .filter((spec) => pools.includes(spec.pool))
    .map((spec) =>
      `docker pull ${
        canonicalOfficialImageRef(spec.name, {
          registry,
          requiredVersion: runtimeVersion,
        })
      }`
    );
  const dockerRun = [
    "docker run -d --name noj-judge --restart unless-stopped \\",
    "  -v /var/run/docker.sock:/var/run/docker.sock \\",
    "  -v noj-judge-data:/tmp/noj-judge \\",
    `  -e JUDGE_SERVER_URL=${appUrl} \\`,
    `  -e JUDGE_NODE_TOKEN=${nodeToken} \\`,
    `  -e JUDGE_POOLS=${pools.join(",")} \\`,
    `  -e JUDGE_IMAGE_REGISTRY=${registry} \\`,
    `  ${judgeImage}`,
  ].join("\n");
  return { pull_images: pullImages, docker_run: dockerRun };
}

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

async function hydrateNodeViews(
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
    const mergedCaps: JudgeNodeCapabilities = {
      ...row.reported_capabilities,
      ...(cached
        ? {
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
        }
        : {}),
    };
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

async function assertCanManageNode(
  node: typeof judgeNodes.$inferSelect,
  actorId: string,
  expectedOwnerDomainSlug?: string,
): Promise<{ isAdmin: boolean }> {
  if (expectedOwnerDomainSlug !== undefined) {
    if (node.owner_type !== "domain" || !node.owner_domain_id) {
      throw new NotFoundError("评测机节点不属于当前域");
    }
    const [ownerDom] = await getDb()
      .select({ slug: domains.slug })
      .from(domains)
      .where(eq(domains.id, node.owner_domain_id))
      .limit(1);
    if (!ownerDom || ownerDom.slug !== expectedOwnerDomainSlug) {
      throw new NotFoundError("评测机节点不属于当前域");
    }
  }
  const admin = await isUserAdmin(actorId);
  if (admin) return { isAdmin: true };
  if (node.owner_type !== "domain" || !node.owner_domain_id) {
    throw new ForbiddenError("只有平台管理员可以管理官方评测机");
  }
  const [dom] = await getDb()
    .select({ slug: domains.slug })
    .from(domains)
    .where(eq(domains.id, node.owner_domain_id))
    .limit(1);
  if (!dom) throw new ForbiddenError("节点归属域不存在");
  const access = await loadWorkspace(dom.slug, actorId, { write: true });
  assertWorkspacePermission(access.context, "domain:judges");
  return { isAdmin: false };
}

/**
 * 域管理员创建本域专属外部评测机（免审批、即建即用）。
 */
export async function createDomainJudgeNode(
  slug: string,
  actorId: string,
  input: {
    name: string;
    slug?: string;
    description?: string;
    allowed_pools?: OfficialJudgeImagePool[];
    priority?: number;
  },
): Promise<CreateNodeResult> {
  const name = validateNodeName(input.name);
  const description = typeof input.description === "string"
    ? input.description.trim().slice(0, 500)
    : "";
  const allowedPools = input.allowed_pools
    ? validatePools(input.allowed_pools)
    : [...VALID_POOLS];
  const priority = input.priority ?? 10;
  if (!Number.isInteger(priority) || priority < 0 || priority > 10000) {
    throw new BadRequestError("优先级必须是 0–10000 之间的整数");
  }

  const access = await loadWorkspace(slug, actorId, { write: true });
  assertWorkspacePermission(access.context, "domain:judges");

  const { token, tokenHash, tokenPrefix } = generateOpaqueToken(
    NODE_TOKEN_PREFIX,
  );
  const now = new Date().toISOString();
  const nodeId = crypto.randomUUID();
  const grantId = crypto.randomUUID();
  const nodeSlug = await resolveUniqueNodeSlug(
    "domain",
    access.domain.id,
    input.slug,
    name,
    nodeId,
  );

  await getDb().transaction(async (tx) => {
    await tx.insert(judgeNodes).values({
      id: nodeId,
      slug: nodeSlug,
      name,
      description,
      owner_type: "domain",
      owner_domain_id: access.domain.id,
      created_by: actorId,
      scope: "domains",
      status: "pending",
      token_hash: tokenHash,
      token_prefix: tokenPrefix,
      reported_capabilities: {},
      runtime_overrides: {},
      created_at: now,
      updated_at: now,
    });
    // 域专属节点免审批，自动对本域生效
    await tx.insert(judgeNodeGrants).values({
      id: grantId,
      node_id: nodeId,
      domain_id: access.domain.id,
      grant_status: "active",
      priority,
      allowed_pools: allowedPools,
      granted_by: actorId,
      accepted_by: actorId,
      created_at: now,
      updated_at: now,
    });
  });

  const [row] = await getDb()
    .select()
    .from(judgeNodes)
    .where(eq(judgeNodes.id, nodeId))
    .limit(1);
  const [view] = await hydrateNodeViews([row!]);
  return {
    node: view!,
    node_token: token,
    deploy_commands: buildDeployCommands(token, allowedPools),
  };
}

/** 平台管理员创建平台评测机（可直接设为全平台通用 `global` 或指定域）。 */
export async function createPlatformJudgeNode(
  actorId: string,
  input: {
    name: string;
    slug?: string;
    description?: string;
    scope?: "domains" | "global";
  },
): Promise<CreateNodeResult> {
  if (!(await isUserAdmin(actorId))) {
    throw new ForbiddenError("需要平台管理员权限");
  }
  const name = validateNodeName(input.name);
  const description = typeof input.description === "string"
    ? input.description.trim().slice(0, 500)
    : "";
  const scope = input.scope === "domains" ? "domains" : "global";
  const { token, tokenHash, tokenPrefix } = generateOpaqueToken(
    NODE_TOKEN_PREFIX,
  );
  const now = new Date().toISOString();
  const nodeId = crypto.randomUUID();
  const nodeSlug = await resolveUniqueNodeSlug(
    "platform",
    null,
    input.slug,
    name,
    nodeId,
  );

  await getDb().insert(judgeNodes).values({
    id: nodeId,
    slug: nodeSlug,
    name,
    description,
    owner_type: "platform",
    owner_domain_id: null,
    created_by: actorId,
    scope,
    status: "pending",
    token_hash: tokenHash,
    token_prefix: tokenPrefix,
    reported_capabilities: {},
    runtime_overrides: {},
    created_at: now,
    updated_at: now,
  });

  const [row] = await getDb()
    .select()
    .from(judgeNodes)
    .where(eq(judgeNodes.id, nodeId))
    .limit(1);
  const [view] = await hydrateNodeViews([row!]);
  return {
    node: view!,
    node_token: token,
    deploy_commands: buildDeployCommands(token),
  };
}

/** 列出指定域可见的评测机（本域归属 + 生效共享 + 平台通用）与待确认共享邀请。 */
export async function listDomainJudgeNodes(
  slug: string,
  actorId: string,
): Promise<{
  policy: DomainJudgePolicyView;
  nodes: JudgeNodeView[];
  pending_invitations: JudgeNodeGrantView[];
}> {
  const access = await loadWorkspace(slug, actorId, { write: false });
  assertWorkspacePermission(access.context, "domain:judges");
  const domainId = access.domain.id;
  const db = getDb();

  const [policy, grants] = await Promise.all([
    getDomainJudgePolicy(domainId),
    db.select().from(judgeNodeGrants).where(
      and(
        eq(judgeNodeGrants.domain_id, domainId),
        inArray(judgeNodeGrants.grant_status, ["active", "pending_domain"]),
      ),
    ),
  ]);
  const activeGrantedNodeIds = grants
    .filter((g) => g.grant_status === "active")
    .map((g) => g.node_id);
  const pendingGrants = grants.filter((g) =>
    g.grant_status === "pending_domain"
  );

  const conditions = [
    eq(judgeNodes.owner_domain_id, domainId),
    eq(judgeNodes.scope, "global"),
  ];
  if (activeGrantedNodeIds.length > 0) {
    conditions.push(inArray(judgeNodes.id, activeGrantedNodeIds));
  }
  const rows = await db
    .select()
    .from(judgeNodes)
    .where(or(...conditions))
    .orderBy(desc(judgeNodes.created_at));

  // 为待确认邀请补充节点名与归属域信息
  const pendingInvitations: JudgeNodeGrantView[] = [];
  if (pendingGrants.length > 0) {
    const pendingNodeIds = [...new Set(pendingGrants.map((g) => g.node_id))];
    const pendingNodes = await db
      .select({
        id: judgeNodes.id,
        slug: judgeNodes.slug,
        name: judgeNodes.name,
        owner_domain_id: judgeNodes.owner_domain_id,
      })
      .from(judgeNodes)
      .where(inArray(judgeNodes.id, pendingNodeIds));
    const nodeMap = new Map(pendingNodes.map((n) => [n.id, n]));
    const ownerDomIds = pendingNodes
      .map((n) => n.owner_domain_id)
      .filter((id): id is string => Boolean(id));
    const ownerDomMap = new Map<string, { slug: string; name: string }>();
    if (ownerDomIds.length > 0) {
      const domRows = await db
        .select({ id: domains.id, slug: domains.slug, name: domains.name })
        .from(domains)
        .where(inArray(domains.id, ownerDomIds));
      for (const d of domRows) ownerDomMap.set(d.id, d);
    }
    for (const g of pendingGrants) {
      const n = nodeMap.get(g.node_id);
      const ownerDom = n?.owner_domain_id
        ? ownerDomMap.get(n.owner_domain_id)
        : undefined;
      pendingInvitations.push({
        id: g.id,
        node_id: g.node_id,
        node_slug: n?.slug,
        node_name: n?.name,
        owner_domain_slug: ownerDom?.slug ?? null,
        owner_domain_name: ownerDom?.name ?? null,
        domain_id: g.domain_id,
        domain_slug: access.domain.slug,
        domain_name: access.domain.name,
        grant_status: g.grant_status,
        priority: g.priority,
        allowed_pools: g.allowed_pools,
        created_at: g.created_at,
        updated_at: g.updated_at,
      });
    }
  }

  return {
    policy,
    nodes: await hydrateNodeViews(rows),
    pending_invitations: pendingInvitations,
  };
}

/** 平台管理员列出全站所有评测机节点。 */
export async function listAllJudgeNodes(
  actorId: string,
): Promise<JudgeNodeView[]> {
  if (!(await isUserAdmin(actorId))) {
    throw new ForbiddenError("需要平台管理员权限");
  }
  const rows = await getDb()
    .select()
    .from(judgeNodes)
    .orderBy(desc(judgeNodes.created_at));
  return await hydrateNodeViews(rows);
}

/** 更新节点状态或远程运营配置（并发上限 / 启用池 / 排空）。 */
export async function updateJudgeNode(
  nodeId: string,
  actorId: string,
  input: {
    name?: string;
    slug?: string;
    description?: string;
    status?: Exclude<JudgeNodeStatus, "pending">;
    runtime_overrides?: JudgeNodeRuntimeOverrides;
  },
  expectedOwnerDomainSlug?: string,
): Promise<JudgeNodeView> {
  const db = getDb();
  const [node] = await db.select().from(judgeNodes).where(
    eq(judgeNodes.id, nodeId),
  ).limit(1);
  if (!node) throw new NotFoundError("评测机节点不存在");
  await assertCanManageNode(node, actorId, expectedOwnerDomainSlug);

  const updates: Partial<typeof judgeNodes.$inferInsert> = {
    updated_at: new Date().toISOString(),
  };
  if (input.name !== undefined) updates.name = validateNodeName(input.name);
  if (input.slug !== undefined) {
    updates.slug = await resolveUniqueNodeSlug(
      node.owner_type,
      node.owner_domain_id,
      input.slug,
      updates.name ?? node.name,
      node.id,
      node.id,
    );
  }
  if (input.description !== undefined) {
    updates.description = String(input.description).trim().slice(0, 500);
  }
  if (input.status !== undefined) {
    if (!["active", "draining", "disabled", "revoked"].includes(input.status)) {
      throw new BadRequestError(`非法节点状态：${input.status}`);
    }
    updates.status = input.status;
  }
  if (input.runtime_overrides !== undefined) {
    const validated = validateRuntimeOverrides(input.runtime_overrides);
    updates.runtime_overrides = { ...node.runtime_overrides, ...validated };
    if (validated.draining === true && updates.status === undefined) {
      updates.status = "draining";
    } else if (
      validated.draining === false &&
      node.status === "draining" &&
      updates.status === undefined
    ) {
      updates.status = "active";
    }
  }

  await db.update(judgeNodes).set(updates).where(eq(judgeNodes.id, nodeId));
  const [updated] = await db.select().from(judgeNodes).where(
    eq(judgeNodes.id, nodeId),
  ).limit(1);
  const [view] = await hydrateNodeViews([updated!]);
  return view!;
}

/** 轮换评测机令牌（旧令牌立即失效，返回新明文令牌一次）。 */
export async function rotateJudgeNodeToken(
  nodeId: string,
  actorId: string,
  expectedOwnerDomainSlug?: string,
): Promise<CreateNodeResult> {
  const db = getDb();
  const [node] = await db.select().from(judgeNodes).where(
    eq(judgeNodes.id, nodeId),
  ).limit(1);
  if (!node) throw new NotFoundError("评测机节点不存在");
  await assertCanManageNode(node, actorId, expectedOwnerDomainSlug);
  if (node.status === "revoked") {
    throw new ConflictError("已吊销的评测机不能轮换令牌，请新建节点");
  }
  const { token, tokenHash, tokenPrefix } = generateOpaqueToken(
    NODE_TOKEN_PREFIX,
  );
  await db.update(judgeNodes).set({
    token_hash: tokenHash,
    token_prefix: tokenPrefix,
    updated_at: new Date().toISOString(),
  }).where(eq(judgeNodes.id, nodeId));
  const [updated] = await db.select().from(judgeNodes).where(
    eq(judgeNodes.id, nodeId),
  ).limit(1);
  const [view] = await hydrateNodeViews([updated!]);
  return {
    node: view!,
    node_token: token,
    deploy_commands: buildDeployCommands(token),
  };
}

/**
 * 平台管理员切换全平台通用授权（`scope = 'global' | 'domains'`）。
 * 严格禁止非平台管理员将任何节点提升为全平台通用。
 */
export async function setJudgeNodeGlobalScope(
  nodeId: string,
  actorId: string,
  globalEnabled: boolean,
): Promise<JudgeNodeView> {
  if (!(await isUserAdmin(actorId))) {
    throw new ForbiddenError("只有平台管理员可以设置全平台通用评测机");
  }
  const db = getDb();
  const [node] = await db.select().from(judgeNodes).where(
    eq(judgeNodes.id, nodeId),
  ).limit(1);
  if (!node) throw new NotFoundError("评测机节点不存在");
  await db.update(judgeNodes).set({
    scope: globalEnabled ? "global" : "domains",
    updated_at: new Date().toISOString(),
  }).where(eq(judgeNodes.id, nodeId));
  const [updated] = await db.select().from(judgeNodes).where(
    eq(judgeNodes.id, nodeId),
  ).limit(1);
  const [view] = await hydrateNodeViews([updated!]);
  return view!;
}

/**
 * 将评测机授权给指定域（支持 1 个或多个域共用）。
 *
 * - 若操作者是平台管理员或同时具备目标域 `domain:judges` 权限 → 直接 `active`；
 * - 否则生成 `pending_domain` 邀请，待目标域管理员接受后生效（防未经同意路由）。
 */
export async function grantJudgeNodeToDomain(
  nodeId: string,
  targetDomainSlugOrId: string,
  actorId: string,
  opts?: {
    priority?: number;
    allowed_pools?: OfficialJudgeImagePool[];
    expectedOwnerDomainSlug?: string;
  },
): Promise<JudgeNodeGrantView> {
  const db = getDb();
  const [node] = await db.select().from(judgeNodes).where(
    eq(judgeNodes.id, nodeId),
  ).limit(1);
  if (!node) throw new NotFoundError("评测机节点不存在");
  const { isAdmin } = await assertCanManageNode(
    node,
    actorId,
    opts?.expectedOwnerDomainSlug,
  );

  const [targetDomain] = await db
    .select()
    .from(domains)
    .where(
      or(
        eq(domains.id, targetDomainSlugOrId),
        eq(domains.slug, targetDomainSlugOrId),
      ),
    )
    .limit(1);
  if (!targetDomain) throw new NotFoundError("目标域不存在");

  let canAutoAccept = isAdmin;
  if (!canAutoAccept) {
    try {
      const targetAccess = await loadWorkspace(targetDomain.slug, actorId, {
        write: true,
      });
      assertWorkspacePermission(targetAccess.context, "domain:judges");
      canAutoAccept = true;
    } catch {
      canAutoAccept = false;
    }
  }

  const priority = opts?.priority ?? 50;
  if (!Number.isInteger(priority) || priority < 0 || priority > 10000) {
    throw new BadRequestError("优先级必须是 0–10000 之间的整数");
  }
  const allowedPools = opts?.allowed_pools
    ? validatePools(opts.allowed_pools)
    : [...VALID_POOLS];
  const now = new Date().toISOString();
  const status: JudgeGrantStatus = canAutoAccept ? "active" : "pending_domain";

  const [existing] = await db
    .select()
    .from(judgeNodeGrants)
    .where(
      and(
        eq(judgeNodeGrants.node_id, nodeId),
        eq(judgeNodeGrants.domain_id, targetDomain.id),
      ),
    )
    .limit(1);

  const grantId = existing?.id ?? crypto.randomUUID();
  if (existing) {
    await db
      .update(judgeNodeGrants)
      .set({
        grant_status: status,
        priority,
        allowed_pools: allowedPools,
        granted_by: actorId,
        accepted_by: canAutoAccept ? actorId : null,
        updated_at: now,
      })
      .where(eq(judgeNodeGrants.id, existing.id));
  } else {
    await db.insert(judgeNodeGrants).values({
      id: grantId,
      node_id: nodeId,
      domain_id: targetDomain.id,
      grant_status: status,
      priority,
      allowed_pools: allowedPools,
      granted_by: actorId,
      accepted_by: canAutoAccept ? actorId : null,
      created_at: now,
      updated_at: now,
    });
  }

  return {
    id: grantId,
    node_id: nodeId,
    domain_id: targetDomain.id,
    domain_slug: targetDomain.slug,
    domain_name: targetDomain.name,
    grant_status: status,
    priority,
    allowed_pools: allowedPools,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
}

/** 目标域管理员接受共享评测机授权。 */
export async function acceptJudgeNodeGrant(
  slug: string,
  grantId: string,
  actorId: string,
): Promise<JudgeNodeGrantView> {
  const access = await loadWorkspace(slug, actorId, { write: true });
  assertWorkspacePermission(access.context, "domain:judges");
  const db = getDb();
  const [grant] = await db
    .select()
    .from(judgeNodeGrants)
    .where(
      and(
        eq(judgeNodeGrants.id, grantId),
        eq(judgeNodeGrants.domain_id, access.domain.id),
      ),
    )
    .limit(1);
  if (!grant) throw new NotFoundError("授权记录不存在");
  if (grant.grant_status === "revoked") {
    throw new ConflictError("该授权已被撤销，请重新发起共享");
  }
  const now = new Date().toISOString();
  await db
    .update(judgeNodeGrants)
    .set({
      grant_status: "active",
      accepted_by: actorId,
      updated_at: now,
    })
    .where(eq(judgeNodeGrants.id, grant.id));

  return {
    id: grant.id,
    node_id: grant.node_id,
    domain_id: grant.domain_id,
    domain_slug: access.domain.slug,
    domain_name: access.domain.name,
    grant_status: "active",
    priority: grant.priority,
    allowed_pools: grant.allowed_pools,
    created_at: grant.created_at,
    updated_at: now,
  };
}

/** 撤销域授权（节点归属域管理员、目标域管理员或平台管理员均可单方面撤销）。 */
export async function revokeJudgeNodeGrant(
  nodeId: string,
  targetDomainId: string,
  actorId: string,
): Promise<void> {
  const db = getDb();
  const [grant] = await db
    .select()
    .from(judgeNodeGrants)
    .where(
      and(
        eq(judgeNodeGrants.node_id, nodeId),
        eq(judgeNodeGrants.domain_id, targetDomainId),
      ),
    )
    .limit(1);
  if (!grant) throw new NotFoundError("授权记录不存在");

  const [node] = await db.select().from(judgeNodes).where(
    eq(judgeNodes.id, nodeId),
  ).limit(1);
  let allowed = await isUserAdmin(actorId);
  if (!allowed && node) {
    try {
      await assertCanManageNode(node, actorId);
      allowed = true;
    } catch {
      // 检查是否为目标域管理员
    }
  }
  if (!allowed) {
    const [targetDom] = await db
      .select({ slug: domains.slug })
      .from(domains)
      .where(eq(domains.id, targetDomainId))
      .limit(1);
    if (targetDom) {
      const targetAccess = await loadWorkspace(targetDom.slug, actorId, {
        write: true,
      });
      assertWorkspacePermission(targetAccess.context, "domain:judges");
      allowed = true;
    }
  }
  if (!allowed) throw new ForbiddenError("无权撤销此评测机授权");

  await db
    .update(judgeNodeGrants)
    .set({ grant_status: "revoked", updated_at: new Date().toISOString() })
    .where(eq(judgeNodeGrants.id, grant.id));
}

/** 读取域级评测路由策略（无显式记录时返回默认策略：main 域默认 platform_only，其余域 prefer_dedicated）。 */
export async function getDomainJudgePolicy(
  domainId: string,
): Promise<DomainJudgePolicyView> {
  const [row] = await getDb()
    .select()
    .from(domainJudgePolicies)
    .where(eq(domainJudgePolicies.domain_id, domainId))
    .limit(1);
  if (row) return row;
  return {
    domain_id: domainId,
    routing_mode: domainId === DEFAULT_DOMAIN_ID
      ? "platform_only"
      : "prefer_dedicated",
    fallback_wait_timeout_sec: 30,
    allow_global_external_nodes: domainId !== DEFAULT_DOMAIN_ID,
    updated_at: null,
  };
}

/** 更新域级评测路由策略。 */
export async function updateDomainJudgePolicy(
  slug: string,
  actorId: string,
  input: {
    routing_mode?: DomainJudgeRoutingMode;
    fallback_wait_timeout_sec?: number;
    allow_global_external_nodes?: boolean;
  },
): Promise<DomainJudgePolicyView> {
  const access = await loadWorkspace(slug, actorId, { write: true });
  assertWorkspacePermission(access.context, "domain:judges");
  const current = await getDomainJudgePolicy(access.domain.id);

  const routingMode = input.routing_mode ?? current.routing_mode;
  if (
    !["prefer_dedicated", "dedicated_only", "platform_only"].includes(
      routingMode,
    )
  ) {
    throw new BadRequestError(`不支持的路由模式：${routingMode}`);
  }
  const timeoutSec = input.fallback_wait_timeout_sec ??
    current.fallback_wait_timeout_sec;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 0 || timeoutSec > 3600) {
    throw new BadRequestError("fallback_wait_timeout_sec 必须是 0–3600 整数");
  }
  const allowGlobalExternal = input.allow_global_external_nodes ??
    current.allow_global_external_nodes;

  // 主站默认域 main 放开外部节点必须由平台管理员显式操作
  if (
    access.domain.id === DEFAULT_DOMAIN_ID &&
    (routingMode !== "platform_only" || allowGlobalExternal) &&
    !(await isUserAdmin(actorId))
  ) {
    throw new ForbiddenError(
      "修改主站默认域的外部评测机策略需要平台管理员权限",
    );
  }

  const now = new Date().toISOString();
  await getDb()
    .insert(domainJudgePolicies)
    .values({
      domain_id: access.domain.id,
      routing_mode: routingMode,
      fallback_wait_timeout_sec: timeoutSec,
      allow_global_external_nodes: allowGlobalExternal,
      updated_at: now,
    })
    .onConflictDoUpdate({
      target: domainJudgePolicies.domain_id,
      set: {
        routing_mode: routingMode,
        fallback_wait_timeout_sec: timeoutSec,
        allow_global_external_nodes: allowGlobalExternal,
        updated_at: now,
      },
    });

  return {
    domain_id: access.domain.id,
    routing_mode: routingMode,
    fallback_wait_timeout_sec: timeoutSec,
    allow_global_external_nodes: allowGlobalExternal,
    updated_at: now,
  };
}

export interface DomainSystemBanner {
  id: string;
  kind: "judge_image_outdated" | "judge_image_warmup" | "judge_agent_outdated";
  severity: "warning" | "error";
  dismissible: false;
  message: string;
  action_label: string | null;
  action_to: string | null;
}

/**
 * 实时计算域内评测机镜像/客户端告警虚拟系统横幅（不写入 `announcements` 表）。
 *
 * - 仅针对本域拥有或已生效共享（`grant_status = 'active'`）的活跃/排空评测机；
 * - 纯使用平台兜底机、未接入自建节点的域直接返回空数组，不制造噪音；
 * - 管理员拉取镜像并在下一次心跳（约 10 秒）上报后，横幅自动消失；
 * - `canManageJudges` 为 false 时隐藏跳转链接，避免普通成员点击进入 403 页面。
 */
export async function computeDomainJudgeSystemBanners(
  domainId: string,
  domainSlug: string,
  canManageJudges = false,
): Promise<DomainSystemBanner[]> {
  const db = getDb();
  const activeGrants = await db
    .select({ node_id: judgeNodeGrants.node_id })
    .from(judgeNodeGrants)
    .where(
      and(
        eq(judgeNodeGrants.domain_id, domainId),
        eq(judgeNodeGrants.grant_status, "active"),
      ),
    );
  const grantedNodeIds = activeGrants.map((g) => g.node_id);

  const ownershipConds = [eq(judgeNodes.owner_domain_id, domainId)];
  if (grantedNodeIds.length > 0) {
    ownershipConds.push(inArray(judgeNodes.id, grantedNodeIds));
  }
  const rows = await db
    .select()
    .from(judgeNodes)
    .where(
      and(
        or(...ownershipConds),
        inArray(judgeNodes.status, ["active", "draining"]),
      ),
    );
  if (rows.length === 0) return [];

  const cachedMap = await readCachedNodeHeartbeats(rows.map((r) => r.id));
  let outdatedCount = 0;
  let warmupPendingCount = 0;
  let agentOutdatedCount = 0;
  let requiredVer: string | null = null;
  let nextVer: string | null = null;
  let nextDeadline: string | null = null;
  let minAgentVer: string | null = null;

  for (const row of rows) {
    const cached = cachedMap.get(row.id);
    const mergedCaps: JudgeNodeCapabilities = {
      ...row.reported_capabilities,
      ...(cached
        ? {
          pools: cached.pools,
          official_images: cached.official_images,
          judge_version: cached.judge_version,
        }
        : {}),
    };
    const pools = effectiveNodePools(mergedCaps, row.runtime_overrides);
    const judgeVersion = cached?.judge_version ?? row.judge_version;
    const compliance = evaluateNodeImageCompliance(
      mergedCaps.official_images,
      pools,
      { judgeVersion },
    );

    if (compliance.requiredVersion) requiredVer = compliance.requiredVersion;
    if (compliance.nextVersion) nextVer = compliance.nextVersion;
    if (compliance.nextDeadline) nextDeadline = compliance.nextDeadline;
    if (compliance.minAgentVersion) minAgentVer = compliance.minAgentVersion;

    const hasOutdatedOrMissing = compliance.items.some(
      (item) => item.status !== "ready",
    );
    if (hasOutdatedOrMissing) {
      outdatedCount += 1;
    } else if (
      compliance.nextVersion &&
      compliance.combinedWarmupPullCommand !== null
    ) {
      warmupPendingCount += 1;
    }

    if (compliance.agentUpdateRequired) {
      agentOutdatedCount += 1;
    }
  }

  const banners: DomainSystemBanner[] = [];
  const actionLabel = canManageJudges ? "前往评测机后台" : null;
  const actionTo = canManageJudges
    ? `/d/${encodeURIComponent(domainSlug)}/settings/judges`
    : null;

  if (outdatedCount > 0) {
    const verText = requiredVer ? `（要求 ${requiredVer}）` : "";
    banners.push({
      id: `sys:judge-image-outdated:${domainId}:${requiredVer ?? "latest"}`,
      kind: "judge_image_outdated",
      severity: "error",
      dismissible: false,
      message:
        `当前域内有 ${outdatedCount} 台评测机镜像已过时或缺失并暂停接单${verText}，请域管理员尽快前往后台拉取最新官方镜像（拉取后约 10 秒自动恢复，无需重启）。`,
      action_label: actionLabel,
      action_to: actionTo,
    });
  } else if (warmupPendingCount > 0 && nextVer) {
    const deadlineText = nextDeadline ? `（截止 ${nextDeadline}）` : "";
    banners.push({
      id: `sys:judge-image-warmup:${domainId}:${nextVer}`,
      kind: "judge_image_warmup",
      severity: "warning",
      dismissible: false,
      message:
        `当前域内有 ${warmupPendingCount} 台评测机的镜像版本落后于即将切换的官方主线（${nextVer}），尚处于过渡期内${deadlineText}，请域管理员提前前往后台拉取新镜像版本（零停机、无需重启）。`,
      action_label: actionLabel,
      action_to: actionTo,
    });
  }

  if (agentOutdatedCount > 0 && minAgentVer) {
    banners.push({
      id: `sys:judge-agent-outdated:${domainId}:${minAgentVer}`,
      kind: "judge_agent_outdated",
      severity: "warning",
      dismissible: false,
      message:
        `当前域内有 ${agentOutdatedCount} 台评测机的 noj-judge 客户端低于最低安全版本（${minAgentVer}），请域管理员前往后台按指引升级容器。`,
      action_label: actionLabel,
      action_to: actionTo,
    });
  }

  return banners;
}

const BUILTIN_TOKEN_PLACEHOLDER_MARKERS = [
  "change-me",
  "change-this",
  "changeme",
  "placeholder",
  "replace-me",
  "your-",
  "example",
] as const;

export function isBuiltinJudgeTokenPlaceholder(token: string): boolean {
  const lower = token.trim().toLowerCase();
  if (!lower || lower === "test" || lower.startsWith("xxx")) return true;
  return BUILTIN_TOKEN_PLACEHOLDER_MARKERS.some((marker) =>
    lower.includes(marker)
  );
}

/**
 * 启动期幂等同步官方内置兜底评测机节点（基于环境变量 `NOJ_BUILTIN_JUDGE_TOKEN`）。
 *
 * 方案 Y 下官方 `noj-judge` 也走内网 HTTP Agent 协议，配置相同 Token 后开箱即用。
 */
export async function ensureBuiltinJudgeNode(): Promise<void> {
  const token = Deno.env.get("NOJ_BUILTIN_JUDGE_TOKEN")?.trim();
  if (!token) return;
  if (isBuiltinJudgeTokenPlaceholder(token)) {
    throw new Error(
      "NOJ_BUILTIN_JUDGE_TOKEN 不能使用公开占位值，请生成高熵随机令牌（如 noj_jn_<48位十六进制>）",
    );
  }
  const tokenHash = hashToken(token);
  const tokenPrefix = token.slice(0, Math.min(token.length, 15));
  const now = new Date().toISOString();
  await getDb()
    .insert(judgeNodes)
    .values({
      id: BUILTIN_JUDGE_NODE_ID,
      slug: "official-builtin",
      name: "官方兜底评测机",
      description: "主站内网自动接入的官方全平台通用评测节点",
      owner_type: "platform",
      owner_domain_id: null,
      created_by: null,
      scope: "global",
      status: "active",
      token_hash: tokenHash,
      token_prefix: tokenPrefix,
      reported_capabilities: {},
      runtime_overrides: {},
      created_at: now,
      updated_at: now,
    })
    .onConflictDoUpdate({
      target: judgeNodes.id,
      set: {
        token_hash: tokenHash,
        token_prefix: tokenPrefix,
        scope: "global",
        status: "active",
        updated_at: now,
      },
    });
}
