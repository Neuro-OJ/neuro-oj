import type {
  JudgeResourcePool,
  QueueItem,
  QueueItemJudgeNode,
  QueueScope,
  QueueWaitingReason,
} from '~/utils/generated/core-domain-contracts';

export type { JudgeResourcePool, QueueItem, QueueItemJudgeNode, QueueScope, QueueWaitingReason };

export interface QueuePoolStats {
  pending: number;
  processing: number;
  active?: number;
  compiling?: number;
  running?: number;
  task_capacity?: number;
  run_capacity?: number;
}

export interface QueueStats {
  pending_count: number;
  judging_count: number;
  completed_today: number;
  pools?: Record<string, QueuePoolStats>;
  resource_memory?: { reserved_mb: number; budget_mb: number };
}

export interface QueueData {
  pending: QueueItem[];
  judging: QueueItem[];
  recently_completed: QueueItem[];
  stats: QueueStats;
  scope?: QueueScope;
  visible_counts?: {
    pending: number;
    judging: number;
    completed_today: number;
  };
}

/**
 * 评测队列 API 调用封装。
 * 支持域队列（/api/v1/domains/:slug/queue）与实例队列（/api/v1/instance/queue）。
 * 对应的 SSE 路径末尾为 /events。
 */
export function useDomainQueue() {
  const { api } = useApi();
  const load = (slug: string, scope: QueueScope) =>
    scope === 'instance'
      ? api.get<QueueData>('/api/v1/instance/queue', { silent: true })
      : api.get<QueueData>(`/api/v1/domains/${encodeURIComponent(slug)}/queue`, { silent: true });
  return {
    getQueue: (slug: string, scope: QueueScope = 'domain') => load(slug, scope),
    sseUrl: (slug: string, scope: QueueScope = 'domain') =>
      scope === 'instance'
        ? '/api/v1/instance/queue/events'
        : `/api/v1/domains/${encodeURIComponent(slug)}/queue/events`,
  };
}
