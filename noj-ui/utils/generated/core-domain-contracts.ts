// deno-fmt-ignore-file
/* eslint-disable */
/**
 * 由 `scripts/gen-api-contracts.ts` 自动生成，禁止手工修改。
 * 事实源：`noj-core/src/shared/api-contracts/core-domains.ts`
 */
/**
 * 核心域共享 API 契约（contests / problems / submissions 跨端唯一事实源）。
 *
 * 约束：
 * - 只能包含纯 TypeScript 类型与字面量常量，不得导入运行时模块或 Deno/Node 专属 API；
 * - 修改本文件后需运行 `deno run -A scripts/gen-api-contracts.ts` 同步各端生成文件；
 * - CI 由 `scripts/gen-api-contracts.ts --check` 拦截双端契约漂移。
 */

// ── Common（分页、域定位、版本策略与尝试基础枚举） ───────────

/** 统一分页响应元数据。 */
export interface PaginationMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
}

/** 结果可见性枚举。 */
export const RESULT_VISIBILITIES = ["hidden", "summary", "cases"] as const;
/** 比赛/提交结果字段层级；最终视图仍需结合资源与组织者授权。 */
export type ResultVisibility = typeof RESULT_VISIBILITIES[number];

/** 题目引用标识（人类可读题号与稳定内部 UUID 分离）。 */
export interface ProblemReference {
  problem_id: string;
  source_domain_id: string;
  source_domain_slug: string;
  number: number;
  qualified_ref: string;
  display_ref: string;
}

/** 用户实际进入的作业及条目；不限定该提交自动计入哪些作业。 */
export interface AssignmentSubmissionOrigin {
  assignment_id: string;
  assignment_item_id: string;
}

/** 公开赛保护的公开元数据；不包含题面或评测内容。 */
export interface ContestProtectionRef {
  contestId: string;
  publicId: string;
  title: string;
}

/** 有效版本策略模式枚举。 */
export const EFFECTIVE_VERSION_MODES = ["any", "exact"] as const;
/** 有效版本策略的存储字面量。 */
export type EffectiveVersionMode = typeof EFFECTIVE_VERSION_MODES[number];

/** 有效版本策略（写/执行口径：`exact` 时要求非空 version_id）。 */
export type EffectiveVersionPolicy =
  | { mode: "any" }
  | { mode: "exact"; version_id: string };

/** 有效版本策略（读/展示口径：迁移期或未固定时允许 `version_id` 为 null）。 */
export type ReadEffectiveVersionPolicy =
  | { mode: "any" }
  | { mode: "exact"; version_id: string | null };

/** 提交的版本来源枚举。 */
export const SUBMISSION_VERSION_ORIGINS = ["known", "legacy_unknown"] as const;
/** 提交的版本来源：`known` 必有提交时版本；`legacy_unknown` 必须为空。 */
export type SubmissionVersionOrigin = typeof SUBMISSION_VERSION_ORIGINS[number];

/** 评测尝试来源枚举。 */
export const ATTEMPT_SOURCES = [
  "initial",
  "rejudge",
  "upgrade",
  "legacy_import",
] as const;
/** 评测尝试的来源。 */
export type AttemptSource = typeof ATTEMPT_SOURCES[number];

/** 评测尝试状态枚举。 */
export const ATTEMPT_STATES = [
  "queued",
  "judging",
  "finished",
  "error",
  "superseded",
] as const;
/** 评测尝试状态机。 */
export type AttemptState = typeof ATTEMPT_STATES[number];

/** 评测尝试判定类别枚举。 */
export const ATTEMPT_RESULT_KINDS = ["graded", "platform_error"] as const;
/** 评测尝试判定类别：正式判定 / 平台错误。 */
export type AttemptResultKind = typeof ATTEMPT_RESULT_KINDS[number];

// ── Contests（竞赛赛制、配置、赛题、榜单与答疑） ──────────────

/** 支持的竞赛赛制枚举。 */
export const CONTEST_TYPES = [
  "kaggle",
  "oi",
  "ioi",
  "ioi_strict",
  "acm",
] as const;
export type ContestType = typeof CONTEST_TYPES[number];

/** 竞赛生命周期状态枚举。 */
export const CONTEST_STATUSES = ["pending", "running", "ended"] as const;
export type ContestStatus = typeof CONTEST_STATUSES[number];

/** 榜单可见性枚举。 */
export const RANKING_VISIBILITIES = [
  "public",
  "participants",
  "hidden",
] as const;
export type RankingVisibility = typeof RANKING_VISIBILITIES[number];

/** 赛时社区静默策略枚举。 */
export const COMMUNITY_SILENCE_MODES = [
  "none",
  "contest_participants",
  "domain_all",
] as const;
export type CommunitySilenceMode = typeof COMMUNITY_SILENCE_MODES[number];

/** Kaggle 榜单可见范围。 */
export type ScoreboardScope = "self" | "full";

/**
 * 类 Kaggle 赛制配置。
 * `submission_limits` 为可选字段：`{ "<problem_id>": <number> }`，
 * 表示该题在比赛内最多允许的提交次数；未配置的题目不限制。
 */
export interface KaggleContestConfig {
  submission_limits?: Record<string, number>;
  penalty_minutes?: number;
  /** Kaggle 默认本人榜，赛前可选择完整榜。 */
  scoreboard_scope?: ScoreboardScope;
  /** 赛时社区静默策略：默认 domain_all（兼容存量比赛）。 */
  community_silence_mode?: CommunitySilenceMode;
}

export type ContestConfig = KaggleContestConfig;

/** 竞赛挂载题目的输入项。 */
export interface ContestProblemInput {
  problem_id: string;
  sort_order: number;
  label: string;
  /** 每题满分 ×100，必填 */
  score: number;
}

/** 创建竞赛请求体。 */
export interface CreateContestInput {
  secrecy_enabled?: boolean;
  classroom_ids?: string[];
  title: string;
  description?: string;
  start_time: string;
  end_time: string;
  ranking_visibility?: RankingVisibility;
  freeze_start_time?: string | null;
  freeze_duration_seconds?: number;
  type: ContestType;
  config?: ContestConfig;
  affect_global_ranking?: boolean;
  announcement?: string;
  problems: ContestProblemInput[];
}

/** 更新竞赛请求体。 */
export interface UpdateContestInput {
  secrecy_enabled?: boolean;
  classroom_ids?: string[];
  title?: string;
  description?: string;
  start_time?: string;
  end_time?: string;
  ranking_visibility?: RankingVisibility;
  freeze_start_time?: string | null;
  freeze_duration_seconds?: number;
  type?: ContestType;
  config?: ContestConfig;
  affect_global_ranking?: boolean;
  announcement?: string;
  problems?: ContestProblemInput[];
}

/** 竞赛响应 DTO。 */
export interface ContestResponse {
  secrecy_enabled: boolean;
  id: string;
  domain_id: string | null;
  revision: number;
  public_id: string;
  title: string;
  description: string;
  start_time: string;
  end_time: string;
  ranking_visibility: RankingVisibility;
  freeze_start_time: string | null;
  freeze_duration_seconds: number;
  type: ContestType;
  config: ContestConfig;
  affect_global_ranking: boolean;
  created_by: string | null;
  announcement: string;
  created_at: string;
  updated_at: string;
  status: ContestStatus;
  problem_count: number;
  participant_count: number;
  is_registered?: boolean;
}

/** 参赛者对某道赛题的作答状态。 */
export type ContestProblemUserStatus = "solved" | "attempted" | "untouched";

/** 竞赛题单条响应 DTO。 */
export interface ContestProblemResponse extends ContestProblemInput {
  samples: ProblemSample[];
  limits: { time_limit_ms: number; memory_limit_mb: number } | null;
  judge_type?: JudgeType;
  is_objective?: boolean;
  judge_backend?: JudgeBackend | null;
  supported_languages?: string[];
  title: string;
  description: string;
  difficulty: string;
  display_id: string;
  submission_mode: SubmissionMode;
  artifact_max_size_mb: number | null;
  visibility: ProblemVisibility;
  user_status: ContestProblemUserStatus;
  version_id: string | null;
  version: number | null;
  effective_version_policy?: ReadEffectiveVersionPolicy;
  effective_version_policy_revision?: number;
}

/** 竞赛榜单中单题得分明细。 */
export interface KaggleProblemScore {
  label: string;
  best_score: number | null;
  attempts: number;
  last_best_at: string | null;
  submission_id?: string | null;
  rejudge_seq?: number | null;
  evaluation_status?: string | null;
  evaluation_created_at?: string | null;
  effective_attempt_id?: string | null;
  evaluated_version_id?: string | null;
  submitted_version_id?: string | null;
  pinned_version_id?: string | null;
  version_policy?: ReadEffectiveVersionPolicy;
  policy_revision?: number | null;
  /** OI 系列最后提交未完成时等待处理，不以早期成绩回退。 */
  pending?: boolean;
  accepted?: boolean;
  penalty_ms?: number;
}

/** 竞赛榜单行数据。 */
export interface KaggleRankingRow {
  rank: number;
  user_id: string;
  username: string;
  avatar_url: string | null;
  total_score: number;
  last_submission_at: string | null;
  problem_scores: KaggleProblemScore[];
  solved?: number;
  penalty_ms?: number;
  pending?: boolean;
}

/** 竞赛答疑的参与者身份。 */
export interface ClarificationSender {
  id: string;
  username: string;
  avatar_url: string | null;
}

/** 竞赛答疑回复结构。 */
export interface ClarificationReply {
  id: string;
  content: string;
  is_public: boolean;
  created_at: string;
  sender: ClarificationSender;
}

/** 竞赛答疑响应结构（根提问 + 回复线程）。 */
export interface Clarification {
  id: string;
  contest_id: string;
  problem_id: string | null;
  problem_label: string | null;
  content: string;
  is_public: boolean;
  created_at: string;
  sender: ClarificationSender;
  replies: ClarificationReply[];
}

// ── Problems（题型、难度、样例、运行配置、发布预检与客观题） ─

/** 允许的题目难度等级。 */
export const DIFFICULTIES = ["easy", "medium", "hard"] as const;
export type Difficulty = typeof DIFFICULTIES[number];

/** 允许的提交模式。 */
export const SUBMISSION_MODES = [
  "code",
  "artifact",
  "prediction",
  "ui",
] as const;
export type SubmissionMode = typeof SUBMISSION_MODES[number];

/** 题目可见性枚举。 */
export const PROBLEM_VISIBILITIES = ["public", "private"] as const;
export type ProblemVisibility = typeof PROBLEM_VISIBILITIES[number];

/** 题目大类枚举：AI 双容器 / OI 测试点 / 客观题套卷。 */
export const PROBLEM_KINDS = ["ai", "oi", "objective"] as const;
export type ProblemKind = typeof PROBLEM_KINDS[number];
export type ProblemContentKind = "objective" | "oi" | "ai";

/** 题库做题进度枚举。 */
export const PROBLEM_PROGRESS_STATES = [
  "solved",
  "attempted",
  "unseen",
] as const;
export type ProblemProgress = typeof PROBLEM_PROGRESS_STATES[number];

/** 题目评测模式枚举。 */
export const JUDGE_TYPES = ["dual", "oi"] as const;
export type JudgeType = typeof JUDGE_TYPES[number];

/** 题目公开执行后端枚举。 */
export const JUDGE_BACKENDS = ["dual", "oi-native"] as const;
export type JudgeBackend = typeof JUDGE_BACKENDS[number];

/** 独立的公开题目样例；与隐藏测试数据分开保存。 */
export interface ProblemSample {
  id: string;
  input: string;
  output: string;
  explanation?: string;
}

/** 题目时空限制展示结构。 */
export interface ProblemLimits {
  time_limit_ms: number | null;
  memory_limit_mb: number | null;
}

/**
 * 题目 LLM 配置：出题人只声明预算，Provider/模型由使用域默认配置决定。
 */
export interface LlmConfig {
  /** 单次评测 LLM 调用上限；缺省 = 平台默认 */
  max_calls?: number;
  /** 单次评测 LLM billed token 上限；缺省 = 平台默认 */
  max_tokens?: number;
  /** 允许评测代码调用的模型别名（1–8 项）；缺省 = `["default"]` */
  models?: string[];
}

/** 模型别名格式：小写字母开头，仅含小写字母、数字、`_`、`-`，≤ 32 字符。 */
export const LLM_MODEL_ALIAS_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** 保留别名：恒等于平台默认 Provider + 模型，不入别名表。 */
export const LLM_DEFAULT_MODEL_ALIAS = "default";
/** 题目允许的模型别名数量上限。 */
export const LLM_MAX_MODELS_PER_PROBLEM = 8;

/** Evaluator 容器运行时配置。 */
export interface EvaluatorRuntime {
  image: string;
  command: string;
  time_limit_ms: number;
  memory_limit_mb: number;
  network?: {
    enabled: boolean;
  };
  workspace_size_mb?: number;
}

/** Solution 容器运行时配置。 */
export interface SolutionRuntime {
  image: string;
  call_timeout_ms: number;
  memory_limit_mb: number;
}

/** 双容器模式的 Runtime 配置。prediction 模式省略 solution。 */
export interface RuntimeConfig {
  evaluator: EvaluatorRuntime;
  solution?: SolutionRuntime;
}

/** OI 测试点配置。 */
export interface OiTestCase {
  id?: string;
  score?: number;
  input: string;
  output: string;
  time_limit_ms?: number;
  memory_limit_mb?: number;
}

/** OI 子任务配置。 */
export interface OiSubtask {
  id: string;
  score: number;
  scoring?: "all" | "min" | "max" | "sum";
  depends_on?: string[];
  time_limit_ms?: number;
  memory_limit_mb?: number;
  cases: OiTestCase[];
}

/** OI 比较器配置。 */
export interface OiCheckerConfig {
  type: "default" | "strict" | "testlib";
  path?: string;
}

/** OI 题在原生 Docker 执行后端的时空限制配置。 */
export interface OiRuntimeConfig {
  self_test?: { no_compare_inputs: string[] };
  scoring_version?: 2;
  backend: "native";
  languages: Array<"c" | "cc">;
  time_limit_ms: number;
  memory_limit_mb: number;
  checker: OiCheckerConfig;
  subtasks: OiSubtask[];
  filename?: string;
  compile_extra_files?: string[];
  checker_extra_files?: string[];
  user_extra_files?: string[];
}

/** 按题目 judge_type 解释的运行配置。 */
export type ProblemRuntimeConfig = RuntimeConfig | OiRuntimeConfig;

/** 题目响应中的标签项。 */
export interface ProblemTagRef {
  id: string;
  name: string;
  kind: string;
}

/** 题目标签视图（kind 限定为 problem / algorithm）。 */
export interface ProblemTagView {
  id: string;
  name: string;
  kind: "problem" | "algorithm";
}

/** 创建题目请求体。 */
export interface CreateProblemInput {
  visibility?: ProblemVisibility;
  samples?: ProblemSample[];
  title: string;
  description: string;
  difficulty?: string;
  support_package_storage_url?: string | null;
  runtime_config?: ProblemRuntimeConfig | null;
  judge_type?: JudgeType;
  tag_ids?: string[];
  is_objective?: boolean;
  submission_mode?: string;
  artifact_max_size_mb?: number | null;
  llm?: LlmConfig | null;
  number?: number;
}

/** 更新题目请求体。 */
export interface UpdateProblemInput {
  expected_revision?: number;
  visibility?: ProblemVisibility;
  oi_data_files?: Record<
    string,
    { storage_url: string; size: number; hash: string }
  >;
  samples?: ProblemSample[];
  title?: string;
  description?: string;
  difficulty?: string;
  support_package_storage_url?: string | null;
  runtime_config?: ProblemRuntimeConfig | null;
  judge_type?: JudgeType;
  tag_ids?: string[];
  is_objective?: boolean;
  submission_mode?: string;
  artifact_max_size_mb?: number | null;
  template_content?: string | null;
  llm?: LlmConfig | null;
}

/** 题目列表查询参数。 */
export interface ProblemListQuery {
  judge_type?: string;
  judge_backend?: string;
  page?: number;
  limit?: number;
  difficulty?: string;
  tag?: string;
  keyword?: string;
  number?: number;
  owner_id?: string;
}

/** 题目响应（含标签信息）。 */
export interface ProblemResponseWithTags {
  domain_id: string;
  samples: ProblemSample[];
  id: string;
  title: string;
  description: string;
  difficulty: string;
  support_package_storage_url?: string | null;
  has_support_package: boolean;
  runtime_config?: ProblemRuntimeConfig | null;
  judge_type: JudgeType;
  judge_backend?: JudgeBackend | null;
  supported_languages?: string[];
  tags: ProblemTagRef[];
  has_hidden_algorithm_tags: boolean;
  created_at: string;
  updated_at: string;
  number: number;
  owner_id: string;
  owner_username?: string;
  owner_avatar_url?: string | null;
  visibility: ProblemVisibility;
  is_objective: boolean;
  submission_mode: SubmissionMode;
  artifact_max_size_mb: number | null;
  llm_config?: LlmConfig | null;
  display_id: string;
}

/** 发布预检问题条目。 */
export interface PublishPreflightIssue {
  code: string;
  message: string;
  path?: string;
}

/** 单个文件引用的发布预检结果。 */
export interface PublishPreflightFile {
  role: string;
  path: string;
  state: string;
  exists: boolean | null;
  byte_size: number | null;
  sha256: string | null;
}

/** 发布预检报告。 */
export interface PublishPreflightReport {
  problem_id: string;
  revision: number;
  base_version_id: string | null;
  content_complete: boolean;
  content_hash: string | null;
  files: PublishPreflightFile[];
  errors: PublishPreflightIssue[];
  warnings: PublishPreflightIssue[];
  ready: boolean;
}

/** 版本发布结果。 */
export interface PublishProblemVersionResult {
  problem_id: string;
  version_id: string;
  version: number;
  draft_revision: number;
  unchanged: boolean;
}

/** 域题目批量摘要条目。 */
export interface DomainProblemSummaryItem {
  reference: string;
  contest_protection?: ContestProtectionRef[];
  can_read?: boolean;
  can_practice?: boolean;
  availability: "available" | "unavailable";
  title: string | null;
  kind: ProblemKind | null;
  answer_version_id: string | null;
  answer_version: number | null;
  progress: ProblemProgress | null;
  best_score?: number | null;
}

// ── Objective（客观题套卷与判定） ─────────────────────────────

/** 允许的小题题型。 */
export const QUESTION_TYPES = ["single", "multiple", "judge"] as const;
export type QuestionType = typeof QUESTION_TYPES[number];

/** 判断题固定选项（对/错）。 */
export const JUDGE_OPTIONS = [
  { key: "true", text: "正确" },
  { key: "false", text: "错误" },
] as const;

/** 客观题选项结构。 */
export interface ObjectiveOption {
  key: string;
  text: string;
}

/** 标准答案值：选项 key 字符串或判断题布尔值。 */
export type ObjectiveAnswerValue = string | boolean;

/** 创建小题请求体。 */
export interface CreateQuestionInput {
  type: string;
  prompt: string;
  options?: ObjectiveOption[];
  answer: ObjectiveAnswerValue[];
  explanation?: string;
  sort_order?: number;
}

/** 更新小题请求体（全部可选）。 */
export interface UpdateQuestionInput {
  type?: string;
  prompt?: string;
  options?: ObjectiveOption[];
  answer?: ObjectiveAnswerValue[];
  explanation?: string;
  sort_order?: number;
}

/** 小题响应 DTO。 */
export interface ObjectiveQuestionResponse {
  id: string;
  paper_id: string;
  sort_order: number;
  type: QuestionType;
  prompt: string;
  options: ObjectiveOption[];
  answer?: ObjectiveAnswerValue[];
  explanation?: string;
  created_at: string;
  updated_at: string;
}

/** 客观题小题快照。 */
export interface ObjectiveQuestionSnapshot {
  key: string;
  sort_order: number;
  type: QuestionType;
  prompt: string;
  options: ObjectiveOption[];
  answer: ObjectiveAnswerValue[];
  explanation: string;
}

/** 客观题提交请求体。 */
export interface SubmitObjectiveInput {
  answers: Record<string, ObjectiveAnswerValue[]>;
  contest_id?: string;
  version_id?: string;
}

/** 单题判定结果。 */
export interface QuestionJudgement {
  correct?: boolean;
  expected?: ObjectiveAnswerValue[];
  given: ObjectiveAnswerValue[];
  explanation?: string;
}

/** 练习模式提交判定结果（含逐题对错与解析）。 */
export interface SubmitObjectiveResult {
  submission_id: string;
  paper_id: string;
  score: number;
  score_db: number;
  correct_count: number;
  total_count: number;
  details: Record<string, QuestionJudgement>;
  contest_mode: false;
}

/** 比赛正式交卷回执。 */
export interface SubmitObjectiveContestReceipt {
  submission_id: string;
  paper_id: string;
  status: "finished";
  contest_mode: true;
  score: number | null;
  score_db: number | null;
  correct_count: null;
  total_count: number;
  details: Record<string, QuestionJudgement>;
}

/** 客观题提交响应联合类型。 */
export type SubmitObjectiveResponse =
  | SubmitObjectiveResult
  | SubmitObjectiveContestReceipt;

/** 客观题逐次执行历史条目。 */
export interface ObjectiveAttemptView {
  attempt_id: string;
  sequence: number;
  problem_version_id: string | null;
  version: number | null;
  source: AttemptSource;
  state: AttemptState;
  result_kind: AttemptResultKind | null;
  status: string;
  score: number;
  time_ms: number | null;
  memory_kb: number | null;
  is_effective: boolean;
  is_accepted: boolean;
  is_latest: boolean;
  created_at: string;
  finished_at: string | null;
}

/** 客观题最近执行 / 当前有效成绩摘要。 */
export interface ObjectiveAttemptSummary {
  attempt_id: string;
  sequence: number;
  problem_version_id: string | null;
  version: number | null;
  state: AttemptState;
  result_kind: AttemptResultKind | null;
  status: string;
  score: number;
  time_ms: number | null;
  memory_kb: number | null;
  created_at: string;
  finished_at: string | null;
}

/** 客观题提交记录响应。 */
export interface ObjectiveSubmissionResponse {
  id: string;
  paper_id: string;
  user_id: string;
  contest_id: string | null;
  submission_type: "practice" | "contest";
  answers: Record<string, ObjectiveAnswerValue[]>;
  status: string;
  score: number | null;
  details: Record<string, QuestionJudgement>;
  created_at: string;
  submitted_version_id: string | null;
  submitted_version: number | null;
  version_origin: SubmissionVersionOrigin;
  is_latest: boolean;
  is_valid: boolean | null;
  is_accepted: boolean | null;
  active_attempt_id: string | null;
  latest_attempt_id: string | null;
  effective_attempt_id: string | null;
  accepted_attempt_id: string | null;
  upgraded_from_id: string | null;
  attempts: ObjectiveAttemptView[];
  latest_attempt: ObjectiveAttemptSummary | null;
  effective_attempt: ObjectiveAttemptSummary | null;
}

/** 客观题历史查询结果。 */
export interface ObjectiveSubmissionList {
  data: ObjectiveSubmissionResponse[];
  total: number;
  best_score: number | null;
}

/** 三类内容共有的题面部分。 */
export interface ProblemContentBase {
  title: string;
  description: string;
  samples: ProblemSample[];
}

/** 客观题版本内容。 */
export interface ObjectiveProblemContent extends ProblemContentBase {
  kind: "objective";
  questions: ObjectiveQuestionSnapshot[];
}

/** OI 题目版本内容。 */
export interface OiProblemContent extends ProblemContentBase {
  kind: "oi";
  runtime_config: OiRuntimeConfig;
}

/** AI 题目版本内容。 */
export interface AiProblemContent extends ProblemContentBase {
  kind: "ai";
  submission_mode: SubmissionMode;
  runtime_config: RuntimeConfig;
  template_content: string;
  artifact_max_size_mb: number | null;
  llm_config: LlmConfig | null;
}

/** 已发布的作答与评测内容联合类型。 */
export type ProblemContentV1 =
  | ObjectiveProblemContent
  | OiProblemContent
  | AiProblemContent;

/** 草稿内容骨架。 */
export type ProblemDraftContent = {
  kind: ProblemContentKind;
  title: string;
  description: string;
  samples: ProblemSample[];
} & Record<string, unknown>;

/** 参与内容哈希的文件引用。 */
export interface ProblemContentFileRef {
  role: "support_package" | "oi_file";
  path: string;
  sha256: string | null;
}

// ── Submissions / Evaluations（状态、裁决、尝试、批任务与队列） ─

/** 提交状态枚举。 */
export const SUBMISSION_STATUSES = [
  "pending",
  "judging",
  "finished",
  "error",
] as const;
export type SubmissionStatus = typeof SUBMISSION_STATUSES[number];

/** 自测状态枚举。 */
export const SELF_TEST_STATUSES = [
  "pending",
  "judging",
  "finished",
  "error",
  "cancelled",
] as const;
export type SelfTestStatus = typeof SELF_TEST_STATUSES[number];

/** 标准评测细分裁决代码枚举。 */
export const JUDGE_VERDICTS = [
  "AC",
  "WA",
  "TLE",
  "MLE",
  "OLE",
  "RE",
  "CE",
  "SE",
  "FE",
  "IGN",
] as const;
export type JudgeVerdict = typeof JUDGE_VERDICTS[number];

/** 测试点可见性枚举。 */
export const SUBMISSION_CASE_VISIBILITIES = ["visible", "hidden"] as const;
export type SubmissionCaseVisibility =
  typeof SUBMISSION_CASE_VISIBILITIES[number];

/** 单个题目版本的当前正式判定视图。 */
export interface SubmissionVersionResultView {
  problem_version_id: string | null;
  version: number | null;
  attempt_id: string;
  sequence: number;
  status: string;
  score: number;
  time_ms: number | null;
  memory_kb: number | null;
  is_effective: boolean;
  is_accepted: boolean;
}

/** 一次评测尝试的读模型。 */
export interface SubmissionAttemptView {
  attempt_id: string;
  sequence: number;
  problem_version_id: string | null;
  version: number | null;
  source: AttemptSource;
  state: AttemptState;
  result_kind: AttemptResultKind | null;
  status: string;
  score: number;
  time_ms: number | null;
  memory_kb: number | null;
  is_effective: boolean;
  is_accepted: boolean;
  is_latest: boolean;
  created_at: string;
  finished_at: string | null;
}

/** 最近一次执行 / 当前有效成绩定位摘要。 */
export interface SubmissionAttemptSummary {
  attempt_id: string;
  sequence: number;
  problem_version_id: string | null;
  version: number | null;
  state: AttemptState;
  result_kind: AttemptResultKind | null;
  status: string;
  score: number;
  time_ms: number | null;
  memory_kb: number | null;
  created_at: string;
  finished_at: string | null;
}

/** 批任务类型。 */
export type SubmissionJobKind = "rejudge" | "upgrade";
/** 批任务状态。 */
export type SubmissionJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "completed_with_errors";
/** 批任务条目状态。 */
export type SubmissionJobItemStatus =
  | "pending"
  | "preparing"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "skipped";
/** 批任务 / 本人历史来源种类。 */
export type SubmissionJobSourceKind = "submission" | "objective";

/** 批任务来源定位。 */
export type DomainJobSource = {
  kind: SubmissionJobSourceKind;
  id: string;
};

/** 批任务作用范围。 */
export type DomainJobScope =
  | { type: "selected"; submissions: DomainJobSource[] }
  | { type: "problem"; problem_id: string }
  | { type: "contest"; contest_id: string };

/** 重测目标版本策略。 */
export type DomainJobTarget =
  | { mode: "submitted" }
  | { mode: "latest" }
  | { mode: "specified"; versions: Record<string, string> };

/** 域级批任务创建请求体（升级 / 重测）。 */
export type DomainSubmissionJobRequest =
  | {
    kind: "upgrade";
    submissions: DomainJobSource[];
    context: "practice" | "source_contest";
  }
  | {
    kind: "rejudge";
    scope: DomainJobScope;
    target: DomainJobTarget;
    policy_changes: {
      problem_id: string;
      contest_id?: string;
      expected_revision: number;
      policy: EffectiveVersionPolicy;
      reason: string;
    }[];
  };

/** 域级批任务受理回执。 */
export interface DomainSubmissionJobReceipt {
  job_id: string;
  status: string;
  total_items: number;
  skipped_items?: number;
  existing: boolean;
}

/** 域级批任务详情。 */
export interface DomainSubmissionJob {
  id: string;
  domain_id: string;
  kind: string;
  actor_id: string;
  status: string;
  created_at: string;
  finished_at: string | null;
  total_items: number;
  counts: Record<string, number>;
  cancel_requested: boolean;
}

/** 域级批任务单条明细。 */
export interface DomainSubmissionJobItem {
  id: string;
  ordinal: number;
  source_kind: SubmissionJobSourceKind;
  source_id: string;
  problem_id: string;
  target_version_id: string | null;
  target_version_ref: string | null;
  status: string;
  attempt_id: string | null;
  reason_code: string | null;
  reason_message: string | null;
  result_submission_id: string | null;
  domain_id: string | null;
  domain_problem_binding_id: string | null;
}

/** 评测资源池枚举。 */
export const JUDGE_RESOURCE_POOLS = ["oi-native", "ai"] as const;
export type JudgeResourcePool = typeof JUDGE_RESOURCE_POOLS[number];

/** 队列查询作用域。 */
export type QueueScope = "domain" | "instance";
/** 队列等待原因。 */
export type QueueWaitingReason = "pool_full" | "user_busy" | "memory";
/** 队列条目类别。 */
export type QueueItemKind = "submission" | "self_test";

/** 队列条目关联的执行评测机归属信息。 */
export interface QueueItemJudgeNode {
  id: string;
  slug: string;
  name: string;
  owner_type: "platform" | "domain";
  owner_domain_slug: string | null;
  owner_domain_name: string | null;
}

/** 队列中的单条任务（pending / judging / recently_completed 共用）。 */
export interface QueueItem {
  id: string;
  public_id?: string;
  problem_id: string;
  problem_title: string;
  language: string;
  submitted_at: string;
  submitted_by: string;
  domain_id?: string;
  domain_slug?: string;
  kind: QueueItemKind;
  resource_pool?: JudgeResourcePool;
  waiting_reason?: QueueWaitingReason;
  judge_node?: QueueItemJudgeNode | null;
  judge_started_at?: string | null;
  judge_finished_at?: string | null;
  status?: string;
  score?: number | null;
}

/** 提交统计快照（总计 / 满分 / 非满分）。 */
export interface TodayStats {
  total: number;
  full_score: number;
  not_full_score: number;
}

/** 提交评测结果摘要（状态 / 分数 / 耗时 / 内存）。 */
export interface SubmissionResultSummary {
  status: string;
  score: number;
  time_ms: number | null;
  memory_kb: number | null;
}
