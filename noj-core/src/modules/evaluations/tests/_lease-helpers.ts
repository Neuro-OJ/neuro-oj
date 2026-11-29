/**
 * 评测测试辅助：从 PostgreSQL `judge_task_leases` 读取已入队的 JudgeTask（方案 Y）。
 */
import { asc, eq, inArray } from "drizzle-orm";
import { getDb } from "../../../shared/db/connection.ts";
import { judgeTaskLeases } from "../../../shared/db/schema.ts";
import type { JudgeTask } from "../types/index.ts";

/** 按入队顺序读取所有处于 `queued` 或 `leased` 状态的评测任务负载。 */
export async function listQueuedJudgeTasksForTest(
  statuses: ("queued" | "leased")[] = ["queued"],
): Promise<JudgeTask[]> {
  const rows = await getDb()
    .select({ task_payload: judgeTaskLeases.task_payload })
    .from(judgeTaskLeases)
    .where(inArray(judgeTaskLeases.status, statuses))
    .orderBy(asc(judgeTaskLeases.created_at));
  return rows.map((r) => r.task_payload as unknown as JudgeTask);
}

/** 按 submission_id 读取最近一条租约的 JudgeTask。 */
export async function findLeaseTaskBySubmissionForTest(
  submissionId: string,
): Promise<JudgeTask | undefined> {
  const rows = await getDb()
    .select({ task_payload: judgeTaskLeases.task_payload })
    .from(judgeTaskLeases)
    .where(eq(judgeTaskLeases.submission_id, submissionId))
    .orderBy(asc(judgeTaskLeases.created_at));
  const last = rows.at(-1);
  return last ? (last.task_payload as unknown as JudgeTask) : undefined;
}
