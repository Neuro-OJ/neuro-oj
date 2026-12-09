/**
 * @deprecated 审计事实已迁至 `shared/audit/audit-log.ts`。
 *
 * 旧 system 路径只保留 `logAudit` 迁移适配（从 RequestContext 取主体与 IP）。
 * 新代码必须直接调用 `shared/audit/audit-log.ts` 的 `recordAudit`/`recordAuthAudit`。
 */
import { recordAudit } from "../../../../shared/audit/audit-log.ts";
import type { Actor } from "../../../../shared/access/actor.ts";
import type {
  AuditAction,
  AuditDetail,
} from "../../../../shared/audit/types.ts";
import type { DbTx } from "../../../../shared/db/executor.ts";
import { getRequestContext } from "./request-context.ts";

function contextActor(): Actor | null {
  const context = getRequestContext();
  return context.actor ?? null;
}

/** 旧 admin service 适配：身份仍来自已注入的旧观测上下文。 */
export async function logAudit(
  action: AuditAction,
  detail: AuditDetail,
  target?: { type: string; id: string },
  tx?: DbTx,
): Promise<void> {
  try {
    const context = getRequestContext();
    await recordAudit(
      contextActor(),
      {
        ipAddress: context.actorIp,
        requestId: context.requestId,
      },
      action,
      detail,
      target,
      tx,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("RequestContext 未注入")
    ) return;
    throw error;
  }
}
