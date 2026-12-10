/**
 * 域内评测机镜像与客户端版本合规性虚拟系统横幅计算。
 */
import { and, eq, inArray, or } from "drizzle-orm";
import { getDb } from "../../shared/db/connection.ts";
import { judgeNodeGrants, judgeNodes } from "../../shared/db/schema.ts";
import { evaluateNodeImageCompliance } from "../../shared/judge/official-images.ts";
import {
  effectiveNodePools,
  mergeNodeCapabilities,
  readCachedNodeHeartbeats,
} from "./heartbeat.ts";
import type { DomainSystemBanner } from "./types.ts";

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
