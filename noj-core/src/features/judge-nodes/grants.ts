/**
 * 评测机多域共享授权（发起共享 / 目标域接受 / 撤销）与待确认邀请视图装配。
 */
import { and, eq, inArray, or } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import {
  domains,
  type JudgeGrantStatus,
  judgeNodeGrants,
  judgeNodes,
} from "../../shared/db/schema.ts";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import {
  assertWorkspacePermission,
  loadWorkspace,
} from "../../modules/access/contracts/cross-module/workspace_services_access.ts";
import { isUserAdmin } from "../../modules/access/index.ts";
import type { OfficialJudgeImagePool } from "../../shared/judge/official-images.ts";
import { assertCanManageNode, findJudgeNodeOrThrow } from "./node-access.ts";
import { type JudgeNodeGrantView, VALID_POOLS } from "./types.ts";
import { validatePools, validatePriority } from "./validation.ts";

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
  const normalizedTarget = typeof targetDomainSlugOrId === "string"
    ? targetDomainSlugOrId.trim()
    : "";
  if (!normalizedTarget) {
    throw new BadRequestError("target_domain 不能为空");
  }
  const db = getDb();
  const node = await findJudgeNodeOrThrow(nodeId);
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
        eq(domains.id, normalizedTarget),
        eq(domains.slug, normalizedTarget),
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

  const priority = validatePriority(opts?.priority, 50);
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

/** 为域内待确认共享邀请补充节点名与归属域信息。 */
export async function buildPendingInvitationViews(
  pendingGrants: readonly (typeof judgeNodeGrants.$inferSelect)[],
  targetDomain: { slug: string; name: string },
): Promise<JudgeNodeGrantView[]> {
  if (pendingGrants.length === 0) return [];
  const db = getDb();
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

  return pendingGrants.map((g) => {
    const n = nodeMap.get(g.node_id);
    const ownerDom = n?.owner_domain_id
      ? ownerDomMap.get(n.owner_domain_id)
      : undefined;
    return {
      id: g.id,
      node_id: g.node_id,
      node_slug: n?.slug,
      node_name: n?.name,
      owner_domain_slug: ownerDom?.slug ?? null,
      owner_domain_name: ownerDom?.name ?? null,
      domain_id: g.domain_id,
      domain_slug: targetDomain.slug,
      domain_name: targetDomain.name,
      grant_status: g.grant_status,
      priority: g.priority,
      allowed_pools: g.allowed_pools,
      created_at: g.created_at,
      updated_at: g.updated_at,
    };
  });
}
