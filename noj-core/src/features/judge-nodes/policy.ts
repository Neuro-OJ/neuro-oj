/**
 * 域级评测路由策略查询与更新服务。
 */
import { eq } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import {
  domainJudgePolicies,
  type DomainJudgeRoutingMode,
} from "../../shared/db/schema.ts";
import { BadRequestError, ForbiddenError } from "../../shared/base/errors.ts";
import {
  assertWorkspacePermission,
  loadWorkspace,
} from "../../modules/access/contracts/cross-module/workspace_services_access.ts";
import { isUserAdmin } from "../../modules/access/index.ts";
import { DEFAULT_DOMAIN_ID } from "../../shared/workspace/types.ts";
import type { DomainJudgePolicyView } from "./types.ts";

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
