/**
 * 客观题类型定义：题型、小题 DTO、提交 DTO 与校验函数。
 *
 * 判分规则约定（与 specs/objective-judging 一致）：
 * - single / judge：给定答案与标准答案集合精确相等
 * - multiple：完全匹配（全对才得分）
 * - 卷面分：round(correct / total × 10000)，×100 整数存储（与 SCORE_SCALE 一致）
 */

import {
  type CreateQuestionInput,
  JUDGE_OPTIONS,
  type ObjectiveAnswerValue,
  type ObjectiveAttemptSummary,
  type ObjectiveAttemptView,
  type ObjectiveOption,
  type ObjectiveQuestionResponse,
  type ObjectiveSubmissionList,
  type ObjectiveSubmissionResponse,
  QUESTION_TYPES,
  type QuestionJudgement,
  type QuestionType,
  type SubmitObjectiveContestReceipt,
  type SubmitObjectiveInput,
  type SubmitObjectiveResponse,
  type SubmitObjectiveResult,
  type UpdateQuestionInput,
} from "../../../shared/api-contracts/core-domains.ts";

export {
  type CreateQuestionInput,
  JUDGE_OPTIONS,
  type ObjectiveAnswerValue,
  type ObjectiveAttemptSummary,
  type ObjectiveAttemptView,
  type ObjectiveOption,
  type ObjectiveQuestionResponse,
  type ObjectiveSubmissionList,
  type ObjectiveSubmissionResponse,
  QUESTION_TYPES,
  type QuestionJudgement,
  type QuestionType,
  type SubmitObjectiveContestReceipt,
  type SubmitObjectiveInput,
  type SubmitObjectiveResponse,
  type SubmitObjectiveResult,
  type UpdateQuestionInput,
};

/** 校验题型是否合法。 */
export function isValidQuestionType(value: string): value is QuestionType {
  return (QUESTION_TYPES as readonly string[]).includes(value);
}

/**
 * 校验标准答案数组是否符合题型约束。
 *
 * - single：恰好 1 个字符串选项
 * - multiple：1 个以上字符串选项，且不重复
 * - judge：恰好 1 个布尔值
 *
 * @throws {Error} 不合法时抛出带中文描述的 Error
 */
export function validateAnswerForType(
  type: string,
  answer: unknown,
): asserts answer is ObjectiveAnswerValue[] {
  if (!Array.isArray(answer) || answer.length === 0) {
    throw new Error("答案必须是非空数组");
  }
  if (type === "judge") {
    if (answer.length !== 1 || typeof answer[0] !== "boolean") {
      throw new Error("判断题答案必须是 [true] 或 [false]");
    }
    return;
  }
  // single / multiple：全部为字符串选项
  for (const item of answer) {
    if (typeof item !== "string" || item.length === 0) {
      throw new Error("单选/多选答案必须是选项 key 字符串数组");
    }
  }
  if (new Set(answer as string[]).size !== answer.length) {
    throw new Error("答案不能包含重复选项");
  }
  if (type === "single" && answer.length !== 1) {
    throw new Error("单选题答案必须恰好一个选项");
  }
}

/** 校验选项数组是否合法。 */
export function validateOptions(
  options: unknown,
): asserts options is ObjectiveOption[] {
  if (!Array.isArray(options)) {
    throw new Error("选项必须是数组");
  }
  const keys = new Set<string>();
  for (const item of options) {
    if (
      typeof item !== "object" || item === null ||
      typeof (item as Record<string, unknown>).key !== "string" ||
      typeof (item as Record<string, unknown>).text !== "string"
    ) {
      throw new Error("选项格式必须为 {key: string, text: string}");
    }
    const key = (item as Record<string, unknown>).key as string;
    if (key.length === 0 || keys.has(key)) {
      throw new Error("选项 key 不能为空或重复");
    }
    keys.add(key);
  }
}

/**
 * 校验提交答案载荷：对象、每个小题答案均为非空数组、键为非空字符串。
 * 具体选项合法性由判分时逐题比对（未知 question_id / 非法选项视为错误）。
 */
export function validateAnswersPayload(
  answers: unknown,
): asserts answers is Record<string, ObjectiveAnswerValue[]> {
  if (
    typeof answers !== "object" || answers === null || Array.isArray(answers)
  ) {
    throw new Error("answers 必须是 {question_id: [选项...]} 对象");
  }
  for (
    const [qid, value] of Object.entries(answers as Record<string, unknown>)
  ) {
    if (!qid) throw new Error("answers 键不能为空");
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error(`题目 ${qid} 的答案必须是非空数组`);
    }
  }
}
