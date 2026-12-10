/**
 * 评测机节点的查询与管理权限断言辅助。
 */
import { eq } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import { domains, judgeNodes } from "../../shared/db/schema.ts";
import { ForbiddenError, NotFoundError } from "../../shared/base/errors.ts";
import {
  assertWorkspacePermission,
  loadWorkspace,
} from "../../modules/access/contracts/cross-module/workspace_services_access.ts";
import { isUserAdmin } from "../../modules/access/index.ts";
import type { JudgeNodeRow } from "./auth.ts";

/** 按 ID 查询评测机节点，不存在时抛 NotFoundError。 */
export async function findJudgeNodeOrThrow(
  nodeId: string,
): Promise<JudgeNodeRow> {
  const [node] = await getDb()
    .select()
    .from(judgeNodes)
    .where(eq(judgeNodes.id, nodeId))
    .limit(1);
  if (!node) throw new NotFoundError("评测机节点不存在");
  return node;
}

/** 校验操作者为平台管理员，否则抛 ForbiddenError。 */
export async function requirePlatformAdmin(
  actorId: string,
  message: string,
): Promise<void> {
  if (!(await isUserAdmin(actorId))) {
    throw new ForbiddenError(message);
  }
}

/** 校验操作者是否有权管理目标节点（平台管理员或归属域管理员）。 */
export async function assertCanManageNode(
  node: JudgeNodeRow,
  actorId: string,
  expectedOwnerDomainSlug?: string,
): Promise<{ isAdmin: boolean }> {
  let ownerDomainSlug: string | undefined;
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
    ownerDomainSlug = ownerDom.slug;
  }
  const admin = await isUserAdmin(actorId);
  if (admin) return { isAdmin: true };
  if (node.owner_type !== "domain" || !node.owner_domain_id) {
    throw new ForbiddenError("只有平台管理员可以管理官方评测机");
  }
  if (!ownerDomainSlug) {
    const [dom] = await getDb()
      .select({ slug: domains.slug })
      .from(domains)
      .where(eq(domains.id, node.owner_domain_id))
      .limit(1);
    if (!dom) throw new ForbiddenError("节点归属域不存在");
    ownerDomainSlug = dom.slug;
  }
  const access = await loadWorkspace(ownerDomainSlug, actorId, { write: true });
  assertWorkspacePermission(access.context, "domain:judges");
  return { isAdmin: false };
}
