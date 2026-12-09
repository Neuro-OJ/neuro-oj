/** access 模块公共门面；只显式导出稳定合同和本地用例入口。 */
export type {
  Actor,
  GuestActor,
  SystemActor,
  SystemPurpose,
  UserActor,
  UserId,
} from "../../shared/access/actor.ts";
export type { AuthEnv, OptionalAuthEnv } from "../../shared/http/hono-env.ts";
export {
  guestActor,
  isSystemActor,
  isUserActor,
  requireUserActor,
  userActorFromAuthenticatedId,
} from "../../shared/access/actor.ts";

export type {
  DomainConfiguration,
  DomainLimits,
  DomainPreset,
  DomainRole,
} from "./types.ts";
export {
  DEFAULT_DOMAIN_ID,
  DEFAULT_DOMAIN_SLUG,
  DOMAIN_MEMBER_ROLES,
  DOMAIN_PRESETS,
  domainPermissions,
  isDomainMemberRole,
  isDomainRole,
  isPlatformRole,
  parseDomainMemberRole,
  parsePlatformRole,
  presetConfiguration,
  validateDomainConfiguration,
  validateDomainSlug,
} from "./types.ts";
export type { DomainMemberRole, PlatformRole } from "./types.ts";

export type {
  AccessActor,
  WorkspaceAccessContext,
  WorkspaceAccessResult,
} from "./policy.ts";
export {
  assertWorkspacePermission,
  domainMemberWhere,
  domainReadableWhere,
  loadDomainForJoiningTx,
  loadWorkspace,
  loadWorkspaceTx,
  requireWorkspaceUser,
} from "./policy.ts";

export type {
  ContestAccessInfo,
  ContestPolicySnapshot,
  ContestSecrecyPolicy,
  ContestType,
  PublicContestSecrecyRef,
} from "./contest-policy.ts";

export type {
  ProblemSubmissionSummary,
  SubmissionQueryScope,
} from "./submission-policy.ts";
export {
  domainProblemProgressWhere,
  getProblemSubmissionSummaries,
  submissionQueryVisibility,
} from "./submission-policy.ts";
export type { DomainResourceName } from "./resource-counters.ts";
export {
  adjustDomainResourceCounterTx,
  lockDomainResourceCounterTx,
  setDomainResourceCounterTx,
  setDomainResourceReservedTx,
} from "./resource-counters.ts";
export type { InvitationRegistrationBoundary } from "./registration.ts";
export { allocateDomainProblemNumberTx } from "./domain-capabilities.ts";
export {
  filterProblemsInRunningContest,
  getContestPolicySnapshot,
  isProblemInRunningContest,
  isProblemInUnendedPublicContest,
  loadDomainProblemProtection,
  loadPublicContestSecrecy,
  resolveContestId,
  runningWindowCondition,
  unendedPublicContestForProblem,
  verifyContestAccess as verifyContestAccessWithActor,
} from "./contest-policy.ts";

export type { AccessAuditActor, AccessAuditMeta } from "./audit.ts";
export { workspaceAudit, workspaceAuditTx } from "./audit.ts";

export type { AccessWriteMeta, MemberRemovalBoundary } from "./members.ts";
export {
  addDomainMemberTx,
  assertAccountHasNoOwnedDomainTx,
  joinDomain,
  joinDomainTx,
  listDomainMembers,
  listDomainMembersPage,
  removeDomainMember,
  removeDomainMemberTx,
  retireAccountWorkspaceMembershipsTx,
  reviewJoinRequest,
  reviewJoinRequestTx,
  setMemberRole,
  setMemberRoleTx,
  transferDomain,
  transferDomainTx,
} from "./members.ts";

export type {
  ClassroomInvitationBoundary,
  DomainInvitationInput,
} from "./invitations.ts";
export {
  assertInvitationRegistrationAllowed,
  consumeDomainInvitation,
  consumeDomainInvitationTx,
  createDomainInvitation,
  createDomainInvitationTx,
  hashInvitationToken,
  isInvitationCredential,
  listDomainInvitations,
  previewDomainInvitation,
  revokeDomainInvitation,
  revokeDomainInvitationTx,
} from "./invitations.ts";

export type { DomainChangeBoundary, DomainWriteMeta } from "./domains.ts";
export {
  createDomain,
  createDomainTx,
  ensureDefaultWorkspace,
  ensureDefaultWorkspaceTx,
  listDomains,
  setDomainStatus,
  setDomainStatusTx,
  updateDomain,
  updateDomainTx,
} from "./domains.ts";

export type { AccountLifecycleBoundary } from "./account.ts";
export {
  adminDeleteAccount,
  adminDeleteAccountTx,
  deleteOwnAccount,
  deleteOwnAccountTx,
  verifyOwnAccountPassword,
} from "./account.ts";

export {
  assertInstanceRegistration,
  enrollRegisteredAccountTx,
} from "./registration.ts";

// 迁移期：供 src/features/* 经模块出口使用鉴权中间件（见 core 重构提案）。
export {
  authMiddleware,
  optionalAuthMiddleware,
} from "./identity/middleware/auth.ts";

// 迁移期：供 src/features/* 与其他未迁出模块使用
export {
  assertPermission,
  checkPermission,
  findPlatformRole,
  getAdminUserIds,
  getUserPermissions,
  isCurrentUserAdmin,
  isUserAdmin,
  requireAdmin,
  requirePermission,
  resolvePermissions,
} from "./identity/services/security/permissions.ts";
export {
  assertActiveInstanceAccount,
  assertContentWriteAccount,
  assertInstanceAccountNotBanned,
} from "./identity/services/security/account-access.ts";
export {
  comparePassword,
  hashPassword,
} from "./identity/services/security/password.ts";
export { lockActiveWorkspaceAccount } from "./workspace/services/account-lifecycle.ts";
export {
  assertDomainFeatureEnabled,
  getDomainEffectiveLimits,
} from "./workspace/services/limits.ts";
export { consumeDomainSubmissionQuota } from "./workspace/services/submission-limit.ts";

// 迁移期：供 src/features/checkin 使用
export { resolveUserId } from "./identity/services/users/users-id.ts";

// 迁移期：供 communication 封禁联动使用
export { invalidateBanCache } from "./identity/services/security/banCache.ts";
