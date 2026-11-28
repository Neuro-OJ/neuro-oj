/**
 * 评测机节点管理与统一 HTTP 租约调度功能切片（方案 Y）。
 */
import { defineFeature } from "../../shared/feature.ts";
import { judgeNodesRouter } from "./routes.ts";
import { startJudgeLeaseReclaimWorker } from "./leases.ts";

export const feature = defineFeature({
  name: "judge-nodes",
  router: judgeNodesRouter,
  workers: [startJudgeLeaseReclaimWorker],
});

export {
  acceptJudgeNodeGrant,
  buildDeployCommands,
  BUILTIN_JUDGE_NODE_ID,
  computeDomainJudgeSystemBanners,
  createDomainJudgeNode,
  createPlatformJudgeNode,
  type DomainSystemBanner,
  ensureBuiltinJudgeNode,
  getDomainJudgePolicy,
  grantJudgeNodeToDomain,
  listAllJudgeNodes,
  listDomainJudgeNodes,
  revokeJudgeNodeGrant,
  rotateJudgeNodeToken,
  setJudgeNodeGlobalScope,
  updateDomainJudgePolicy,
  updateJudgeNode,
} from "./service.ts";
export {
  _setEnqueueJudgeLeaseHookForTest,
  cancelJudgeLeaseByRunId,
  completeJudgeLease,
  countQueuedLeases,
  enqueueJudgeLease,
  enqueueJudgeLeaseTx,
  findActiveLeaseRunIds,
  findJudgeNodesForSubmissions,
  getQueuedLeasePosition,
  type JudgeLeaseEvaluationCallbacks,
  listQueuedLeaseTasks,
  pollNextLeaseForNode,
  readLeasePoolHealth,
  reclaimExpiredJudgeLeases,
  registerJudgeLeaseCallbacks,
} from "./leases.ts";
export { notifyJudgeTaskAvailable } from "./wakeup.ts";
