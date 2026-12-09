/**
 * 发布后投递知识图谱 AI 打标任务（`knowledge.tag`）。
 *
 * 任务类型与目标约定以**字符串**与 `features/knowledge/tagging.ts` 保持一致：
 * 旧模块不得 import 功能代码（`scripts/check-feature-boundaries.ts`），任务
 * 类型本身就是两者的合同（见 `shared/tasks/contracts.ts`）。
 *
 * 只在总开关与 AI 打标开关都开启时投递，避免给默认关闭的实例堆积无效任务；
 * 开关在任务执行时会再读一次（关闭期间堆积的任务直接成功返回）。
 * 去重键按「题目 + 版本」，与草稿保存无关——草稿不投递。
 *
 * 低峰时段（`knowledge_ai_offpeak_only`，默认开启）：不在时段内时直接把
 * `availableAt` 设为下一个时段开始（北京时间 `knowledge_ai_offpeak_window`），
 * 避免白天被反复领取再顺延；handler 执行时还会再判一次。
 */
import type { DbTx } from "../../../../shared/db/executor.ts";
import { getSetting } from "../../../../shared/config/system-settings.ts";
import { offpeakAvailableAt } from "../../../../shared/tasks/offpeak.ts";
import { enqueueTaskTx } from "../../../../shared/tasks/repository.ts";

/** 与 `features/knowledge/tagging.ts` 的 `KNOWLEDGE_TAG_TASK_TYPE` 一致。 */
const KNOWLEDGE_TAG_TASK_TYPE = "knowledge.tag";

/**
 * 在发布事务内登记打标任务（与版本同提交或同回滚）。
 *
 * 未开启时静默跳过；`enqueueTaskTx` 失败会让发布事务回滚——与搜索索引任务
 * 同样的取舍：宁可发布失败，也不留下「已发布但永远不打标」的静默缺口。
 */
export async function enqueueKnowledgeTagTaskTx(
  tx: DbTx,
  problemId: string,
  versionId: string,
): Promise<void> {
  if (getSetting("knowledge_enabled")?.value !== true) return;
  if (getSetting("knowledge_ai_tagging_enabled")?.value !== true) return;
  const availableAt = offpeakAvailableAt();
  await enqueueTaskTx(tx, {
    taskType: KNOWLEDGE_TAG_TASK_TYPE,
    targetKind: "problem",
    targetId: problemId,
    dedupeKey: `tag:${versionId}`,
    ...(availableAt ? { availableAt } : {}),
    payload: { problem_id: problemId, version_id: versionId },
  });
}
