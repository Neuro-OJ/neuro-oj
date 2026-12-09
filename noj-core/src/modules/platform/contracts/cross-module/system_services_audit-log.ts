/**
 * 跨模块窄能力合同；只列出生产调用方实际需要的符号。
 *
 * `logAudit` 为旧 RequestContext 适配层，待调用方显式传入 actor 迁至
 * `shared/audit/audit-log.ts` 的 `recordAudit` 后可整体移除。
 */
export { logAudit } from "../../system/services/audit-log.ts";
