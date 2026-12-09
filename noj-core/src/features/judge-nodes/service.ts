/**
 * 评测机节点生命周期、多域授权（域专属 / 多域共用 / 全平台通用）与域路由策略服务。
 *
 * 内部按职责拆分为 `types.ts`、`validation.ts`、`node-access.ts`、`heartbeat.ts`、
 * `banners.ts`、`policy.ts`、`grants.ts`、`nodes.ts`、`builtin.ts`，本文件保留精炼兼容出口。
 */
export {
  BUILTIN_JUDGE_NODE_ID,
  type CreateNodeResult,
  type DomainJudgePolicyView,
  type DomainSystemBanner,
  type JudgeNodeGrantView,
  type JudgeNodeHeartbeatCache,
  type JudgeNodeView,
} from "./types.ts";
export {
  buildDeployCommands,
  resolveJudgeAgentImageTag,
  validateNodeSlug,
} from "./validation.ts";
export {
  cacheNodeHeartbeat,
  effectiveNodePools,
  isNodeOnline,
  readCachedNodeHeartbeats,
} from "./heartbeat.ts";
export { computeDomainJudgeSystemBanners } from "./banners.ts";
export { getDomainJudgePolicy, updateDomainJudgePolicy } from "./policy.ts";
export {
  acceptJudgeNodeGrant,
  grantJudgeNodeToDomain,
  revokeJudgeNodeGrant,
} from "./grants.ts";
export {
  createDomainJudgeNode,
  createPlatformJudgeNode,
  listAllJudgeNodes,
  listDomainJudgeNodes,
  rotateJudgeNodeToken,
  setJudgeNodeGlobalScope,
  updateJudgeNode,
} from "./nodes.ts";
export {
  ensureBuiltinJudgeNode,
  isBuiltinJudgeTokenPlaceholder,
} from "./builtin.ts";
