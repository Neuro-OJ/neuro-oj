// 待调度队列读取：从 PostgreSQL `judge_task_leases` 读取 pending 排队任务、长度、位置与快照。
import {
  countQueuedLeases,
  getQueuedLeasePosition,
  listQueuedLeaseTasks,
} from "../../../../features/judge-nodes/index.ts";
import type { JudgeQueuePool } from "../../../../shared/mq/judge-queues.ts";

/** 监控/列表路径默认只读取的 pending 条目数。 */
export const PENDING_LIST_LIMIT = 1000;

export interface PendingSchedulingTask {
  submission_id: string;
  resource_pool?: JudgeQueuePool;
  run_id?: string;
  rejudge_seq?: number;
}

/** 等待诊断只有匹配当前评测轮次时才显示，拒绝任意 Worker 字段。 */
export function matchingResourceWaitReason(
  task: { run_id?: string; rejudge_seq?: number },
  value: unknown,
): "user_busy" | "memory" | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const waiting = value as Record<string, unknown>;
  if (
    waiting.run_id !== (task.run_id ?? null) ||
    waiting.rejudge_seq !== (task.rejudge_seq ?? 0)
  ) return null;
  return waiting.reason === "user_busy" || waiting.reason === "memory"
    ? waiting.reason
    : null;
}

export async function getPendingSchedulingTasks(
  limit: number,
): Promise<PendingSchedulingTask[]> {
  return await listQueuedLeaseTasks(limit);
}

/** 提取待调度提交标识；源码和测试包不进入响应。 */
export async function getPendingSubmissionIds(
  limit = PENDING_LIST_LIMIT,
): Promise<string[]> {
  return (await getPendingSchedulingTasks(limit)).map((task) =>
    task.submission_id
  );
}

/** 获取 pending 队列实际长度。 */
export async function getPendingQueueLength(): Promise<number> {
  return await countQueuedLeases();
}

/** 计算提交在所属资源池中的 1-based 排队位置。 */
export async function getPendingQueuePosition(
  submissionId: string,
): Promise<{ position: number | null; queueLength: number }> {
  return await getQueuedLeasePosition(submissionId);
}

/** 获取 pending 队列快照。 */
export async function getPendingQueueSnapshot(): Promise<{
  ids: string[];
  length: number;
  scheduling: Map<string, PendingSchedulingTask>;
}> {
  const length = await getPendingQueueLength();
  if (length === 0) {
    return { ids: [], length: 0, scheduling: new Map() };
  }
  const tasks = await getPendingSchedulingTasks(
    length > PENDING_LIST_LIMIT ? -1 : PENDING_LIST_LIMIT,
  );
  return {
    ids: tasks.map((task) => task.submission_id),
    length,
    scheduling: new Map(tasks.map((task) => [task.submission_id, task])),
  };
}
