export {
  isImageInWhitelist,
  isValidJudgeImageKind,
  JUDGE_IMAGE_KINDS,
  parseImageRef,
} from "../../platform/types/judge-images.ts";
export type {
  CreateJudgeImageInput,
  JudgeImageKind,
  JudgeImageResponse,
  ParsedImageRef,
  UpdateJudgeImageInput,
} from "../../platform/types/judge-images.ts";

import {
  type CreateProblemInput,
  DIFFICULTIES,
  type Difficulty,
  LLM_DEFAULT_MODEL_ALIAS,
  LLM_MAX_MODELS_PER_PROBLEM,
  LLM_MODEL_ALIAS_PATTERN,
  type LlmConfig,
  type ProblemListQuery,
  type ProblemResponseWithTags,
  type ProblemTagRef,
  SUBMISSION_MODES,
  type SubmissionMode,
  type UpdateProblemInput,
} from "../../../shared/api-contracts/core-domains.ts";

export {
  type CreateProblemInput,
  DIFFICULTIES,
  type Difficulty,
  LLM_DEFAULT_MODEL_ALIAS,
  LLM_MAX_MODELS_PER_PROBLEM,
  LLM_MODEL_ALIAS_PATTERN,
  type LlmConfig,
  type ProblemListQuery,
  type ProblemResponseWithTags,
  type ProblemTagRef,
  SUBMISSION_MODES,
  type SubmissionMode,
  type UpdateProblemInput,
};

/**
 * 校验难度值是否合法。
 */
export function isValidDifficulty(value: string): value is Difficulty {
  return DIFFICULTIES.includes(value as Difficulty);
}

/**
 * 校验提交模式是否合法。
 */
export function isValidSubmissionMode(value: string): value is SubmissionMode {
  return SUBMISSION_MODES.includes(value as SubmissionMode);
}

/**
 * 校验 LLM 配置是否合法。
 *
 * 只校验可选预算与模型别名字段（格式，不查别名是否存在）；未知键（含存量的 provider_id/model）忽略，保持前向兼容。
 */
export function isValidLlmConfig(value: unknown): value is LlmConfig {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  const isValidPositiveInt = (v: unknown): boolean =>
    v === undefined ||
    (typeof v === "number" && Number.isInteger(v) && v > 0);
  const isValidModels = (v: unknown): boolean =>
    v === undefined ||
    (Array.isArray(v) && v.length >= 1 &&
      v.length <= LLM_MAX_MODELS_PER_PROBLEM &&
      new Set(v).size === v.length &&
      v.every((a) => typeof a === "string" && LLM_MODEL_ALIAS_PATTERN.test(a)));
  return isValidPositiveInt(obj.max_calls) &&
    isValidPositiveInt(obj.max_tokens) && isValidModels(obj.models);
}

/**
 * 双容器 Runtime 配置（与 ./index.ts RuntimeConfig 对齐）。
 *
 * 仅 admin 可设置；普通用户创建题目时该字段被忽略。
 */
import type { ProblemRuntimeConfig } from "./runtime-config.ts";
import { isOiRuntimeConfig } from "./runtime-config.ts";

/** 提取可公开的提交语言，不向选手暴露测试点、checker 或存储配置。 */
export function getSubmissionLanguages(
  judgeType: string | null | undefined,
  config: ProblemRuntimeConfig | null | undefined,
): string[] {
  if (judgeType !== "oi") return ["python3"];
  return isOiRuntimeConfig(config) ? [...config.languages] : [];
}
export {
  type EvaluatorRuntime,
  getJudgeBackend,
  isOiRuntimeConfig,
  type JudgeBackend,
  type JudgeType,
  judgeTypeForRuntimeConfig,
  normalizeOiRuntimeConfig,
  type OiRuntimeConfig,
  type ProblemRuntimeConfig,
  type RuntimeConfig,
  type SolutionRuntime,
  validateOiRuntimeConfig,
} from "./runtime-config.ts";

// CreateProblemInput / UpdateProblemInput / ProblemListQuery / ProblemTagRef /
// ProblemResponseWithTags 统一由 shared/api-contracts/core-domains.ts 导出。

// JudgeImage* / parseImageRef / isImageInWhitelist 已统一由 platform/types/judge-images.ts 导出。
