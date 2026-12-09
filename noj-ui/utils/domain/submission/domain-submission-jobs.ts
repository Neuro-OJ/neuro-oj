import type {
  DomainJobScope,
  DomainJobSource,
  DomainJobTarget,
  DomainSubmissionJob,
  DomainSubmissionJobItem,
  DomainSubmissionJobReceipt,
  DomainSubmissionJobRequest,
} from '../../generated/core-domain-contracts.ts';

export type {
  DomainJobScope,
  DomainJobSource,
  DomainJobTarget,
  DomainSubmissionJob,
  DomainSubmissionJobItem,
  DomainSubmissionJobReceipt,
  DomainSubmissionJobRequest,
};
export const DOMAIN_JOB_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  completed: '已完成',
  completed_with_errors: '已完成，含失败条目',
  pending: '待处理',
  preparing: '准备中',
  dispatched: '已派发',
  succeeded: '已评测',
  failed: '失败',
  skipped: '已跳过',
};
export function domainJobTerminal(status: string) {
  return status === 'completed' || status === 'completed_with_errors';
}
