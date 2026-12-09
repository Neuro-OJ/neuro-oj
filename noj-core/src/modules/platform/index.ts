/**
 * platform 业务窄门面。
 *
 * 只导出 HTTP/application 需要绑定的业务合同；测试重置、任务启动器、transport
 * 和旧 request-context 适配器保留在具体文件或 runtime descriptor 中。
 */
export {
  createAnnouncement,
  deleteAnnouncement,
  getLatestBannerAnnouncement,
  getPublicAnnouncement,
  listAdminAnnouncements,
  listPublicAnnouncements,
  resolveAnnouncementId,
  updateAnnouncement,
} from "./services/announcements.ts";
export type {
  AdminAnnouncementItem,
  AnnouncementBanner,
  AnnouncementDetail,
  AnnouncementSummary,
  CreateAnnouncementInput,
  PublicAnnouncementListResponse,
  UpdateAnnouncementInput,
} from "./services/announcements.ts";
export { contentScopeWhere, contentSource } from "./services/content-scope.ts";
export type { ContentScope } from "./services/content-scope.ts";
export {
  getInstanceAccessPolicy,
  getInstancePolicy,
  getInstanceResourcePolicy,
} from "./contracts/resource-policy.ts";
export {
  cleanupBootstrapRow,
  getSetting,
  initSystemSettings,
  listOrphanedBootstrapRows,
  listRuntimeEnvConflicts,
  listSettings,
  notifySettingsChanged,
  refreshSettingsCache,
  registerSettingsInvalidationListener,
  reloadSingleKey,
  resetSetting,
  updateSetting,
} from "../../shared/config/system-settings.ts";
export type {
  RuntimeEnvConflict,
  SettingValue,
  SystemSettingListItem,
} from "../../shared/config/system-settings.ts";
export {
  cleanupOldAuditLogs,
  listAuditLogs,
  recordAudit,
  recordAuthAudit,
  startAuditLogRetentionTask,
} from "../../shared/audit/audit-log.ts";
export type { AuditMeta } from "../../shared/audit/audit-log.ts";
export type {
  AuditAction,
  AuditDetail,
  AuditLogEntry,
  AuditLogListFilter,
} from "../../shared/audit/types.ts";
export {
  readInstanceSettings,
  saveInstanceSettings,
} from "./services/instance-settings.ts";
export {
  createJudgeImage,
  deleteJudgeImage,
  listJudgeImages,
  listJudgeImagesByKind,
  updateJudgeImage,
  validateJudgeImage,
  validateJudgeImageWithKind,
} from "./services/judge-images.ts";
export type {
  CreateJudgeImageInput,
  JudgeImageKind,
  JudgeImageResponse,
  UpdateJudgeImageInput,
} from "./types/judge-images.ts";

// 迁移期：供 src/features/* 与其他模块使用限流合同（原经 cross-module 合同）。
export {
  enforceCheckinRateLimit,
  enforceContestRegisterRateLimit,
  enforceContestSubmissionRateLimit,
  enforceEducationWriteRateLimit,
  enforceEmailDeliveryEventRateLimit,
  enforceEmailVerificationResendRateLimit,
  enforceObjectiveSubmitRateLimit,
  enforcePasswordResetEmailRateLimit,
  enforcePasswordResetIpRateLimit,
  enforceProblemCreateRateLimit,
  enforceProblemImportRateLimit,
  enforceRateLimit,
  enforceRegisterRateLimit,
  enforceReportRateLimit,
  enforceSelfTestRateLimit,
  enforceSubmissionRateLimit,
  enforceUpgradeJobRateLimit,
  SUBMISSION_QUOTA_BUCKETS,
  submissionQuotaRedisKey,
} from "./system/services/hardening-rate-limit.ts";
export type { SubmissionQuotaBucket } from "./system/services/hardening-rate-limit.ts";
// 迁移期：供 src/features/* 使用（客户端 IP 遵循 TRUSTED_PROXIES，审计与限流须用它而非直接读请求头）。
export { getClientIp } from "./system/services/rate-limit-env.ts";
// 迁移期：旧 RequestContext 审计与邮件投递适配导出。
export { logAudit } from "./system/services/audit-log.ts";
export { isEmailSuppressed } from "./system/services/email-delivery/service.ts";
export {
  sendEmailVerificationEmail,
  sendNotificationEmail,
  sendPasswordResetEmail,
} from "./system/services/email.ts";
export {
  assertLlmLimitsWithinDefault,
  resolveLlmLimits,
} from "./gateway/services/llm-limits.ts";
export {
  buildJudgeTaskLlm,
  isByokExecution,
} from "./gateway/services/llm-token.ts";
export type { FrozenLlmExecution } from "./gateway/services/llm-token.ts";
export {
  listLlmGatewayModelCapabilities,
  revokeUserLlmProvider,
} from "./gateway/services/llm.ts";
export {
  // 供 src/features/byok：用户自带模型的 gateway 客户端
  deleteUserLlmProvider,
  getUserLlmProvider,
  LlmGatewayError,
  saveUserLlmProvider,
  testUserLlmProvider,
} from "./gateway/index.ts";
export type {
  UserLlmProviderInput,
  UserLlmProviderView,
} from "./gateway/index.ts";
// 迁移期：供 src/features/knowledge 与 evaluation-feedback 使用（平台身份模型调用与评测 LLM 汇总）。
export {
  getSubmissionLlmSummary,
  KNOWLEDGE_TAG_MODEL_ALIAS,
  listLlmGatewayModelAliases,
  listLlmModelAliases,
  mapPlatformCompletionError,
  PLATFORM_MAX_OUTPUT_TOKENS,
  PLATFORM_PURPOSES,
  platformCompletion,
  PlatformCompletionError,
  queryPlatformUsage,
} from "./gateway/index.ts";
export type {
  LlmModelBreakdown,
  LlmSubmissionSummaryData,
  LlmSubmissionSummaryQuery,
  LlmSubmissionSummaryResult,
  LlmSubmissionSummaryStats,
  LlmTraceItem,
  PlatformChatMessage,
  PlatformCompletionErrorCode,
  PlatformCompletionInput,
  PlatformCompletionResult,
  PlatformCompletionUsage,
  PlatformPurpose,
  PlatformUsageSummary,
} from "./gateway/index.ts";
