/**
 * 评测机节点创建、查询、配置更新、令牌轮换与全平台通用范围管理。
 */
import { and, desc, eq, inArray, or } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import {
  judgeNodeGrants,
  type JudgeNodeRuntimeOverrides,
  judgeNodes,
  type JudgeNodeStatus,
} from "../../shared/db/schema.ts";
import { BadRequestError, ConflictError } from "../../shared/base/errors.ts";
import {
  assertWorkspacePermission,
  loadWorkspace,
} from "../../modules/access/contracts/cross-module/workspace_services_access.ts";
import type { OfficialJudgeImagePool } from "../../shared/judge/official-images.ts";
import { generateOpaqueToken, NODE_TOKEN_PREFIX } from "./auth.ts";
import { buildPendingInvitationViews } from "./grants.ts";
import { hydrateNodeViews } from "./heartbeat.ts";
import {
  assertCanManageNode,
  findJudgeNodeOrThrow,
  requirePlatformAdmin,
} from "./node-access.ts";
import { getDomainJudgePolicy } from "./policy.ts";
import {
  type CreateNodeResult,
  type DomainJudgePolicyView,
  type JudgeNodeGrantView,
  type JudgeNodeView,
  VALID_POOLS,
} from "./types.ts";
import {
  buildDeployCommands,
  resolveUniqueNodeSlug,
  validateNodeName,
  validatePools,
  validatePriority,
  validateRuntimeOverrides,
} from "./validation.ts";

async function loadHydratedNodeView(nodeId: string): Promise<JudgeNodeView> {
  const [row] = await getDb()
    .select()
    .from(judgeNodes)
    .where(eq(judgeNodes.id, nodeId))
    .limit(1);
  const [view] = await hydrateNodeViews([row!]);
  return view!;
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
  const priority = validatePriority(input.priority, 10);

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

  const view = await loadHydratedNodeView(nodeId);
  return {
    node: view,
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
  await requirePlatformAdmin(actorId, "需要平台管理员权限");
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

  const view = await loadHydratedNodeView(nodeId);
  return {
    node: view,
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

  const [rawNodes, pendingInvitations] = await Promise.all([
    hydrateNodeViews(rows),
    buildPendingInvitationViews(pendingGrants, access.domain),
  ]);

  // 非本域自建节点（平台通用或他域共享）：脱敏他域授权关系、节点 IP 与令牌前缀
  const nodes = rawNodes.map((n) =>
    n.owner_domain_id === domainId ? n : {
      ...n,
      token_prefix: "",
      last_ip: null,
      grants: n.grants.filter((g) => g.domain_id === domainId),
    }
  );

  return {
    policy,
    nodes,
    pending_invitations: pendingInvitations,
  };
}

/** 平台管理员列出全站所有评测机节点。 */
export async function listAllJudgeNodes(
  actorId: string,
): Promise<JudgeNodeView[]> {
  await requirePlatformAdmin(actorId, "需要平台管理员权限");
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
  const node = await findJudgeNodeOrThrow(nodeId);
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

  await getDb().update(judgeNodes).set(updates).where(
    eq(judgeNodes.id, nodeId),
  );
  return await loadHydratedNodeView(nodeId);
}

/** 轮换评测机令牌（旧令牌立即失效，返回新明文令牌一次）。 */
export async function rotateJudgeNodeToken(
  nodeId: string,
  actorId: string,
  expectedOwnerDomainSlug?: string,
): Promise<CreateNodeResult> {
  const node = await findJudgeNodeOrThrow(nodeId);
  await assertCanManageNode(node, actorId, expectedOwnerDomainSlug);
  if (node.status === "revoked") {
    throw new ConflictError("已吊销的评测机不能轮换令牌，请新建节点");
  }
  const { token, tokenHash, tokenPrefix } = generateOpaqueToken(
    NODE_TOKEN_PREFIX,
  );
  await getDb().update(judgeNodes).set({
    token_hash: tokenHash,
    token_prefix: tokenPrefix,
    updated_at: new Date().toISOString(),
  }).where(eq(judgeNodes.id, nodeId));
  const view = await loadHydratedNodeView(nodeId);
  return {
    node: view,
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
  await requirePlatformAdmin(
    actorId,
    "只有平台管理员可以设置全平台通用评测机",
  );
  await findJudgeNodeOrThrow(nodeId);
  await getDb().update(judgeNodes).set({
    scope: globalEnabled ? "global" : "domains",
    updated_at: new Date().toISOString(),
  }).where(eq(judgeNodes.id, nodeId));
  return await loadHydratedNodeView(nodeId);
}
