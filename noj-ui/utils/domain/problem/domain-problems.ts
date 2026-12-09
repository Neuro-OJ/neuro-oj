import type {
  ContestProtectionRef,
  EffectiveVersionMode,
  JudgeBackend,
  ObjectiveOption,
  ProblemKind,
  ProblemLimits,
  ProblemProgress,
  ProblemReference,
  ProblemSample,
  ProblemTagRef,
  ProblemTagView,
  QuestionType,
  SubmissionMode,
} from '../../generated/core-domain-contracts.ts';

/** 来源题号用于展示，使用域由页面 URL 决定。 */
export type DomainProblemReference = ProblemReference;

export interface DomainProblemSummary {
  contest_protection?: ContestProtectionRef[];
  can_read?: boolean;
  can_practice?: boolean;
  reference: DomainProblemReference;
  title: string;
  kind: ProblemKind;
  version_id: string;
  version: number;
  binding_id: string;
  policy_revision: number;
  difficulty?: string;
  judge_backend?: JudgeBackend | null;
  limits?: ProblemLimits | null;
  tags?: ProblemTagRef[];
  has_hidden_algorithm_tags?: boolean;
  progress?: ProblemProgress | null;
  submit_count?: number;
  best_score?: number | null;
  valid_submissions?: number;
  accepted_submissions?: number;
}
export interface DomainProblemContent {
  kind: DomainProblemSummary['kind'];
  title: string;
  description: string;
  samples: Array<Omit<ProblemSample, 'id'>>;
  submission_mode?: SubmissionMode;
  artifact_max_size_mb?: number | null;
  questions?: Array<{
    key: string;
    sort_order: number;
    type: QuestionType;
    prompt: string;
    options: ObjectiveOption[];
  }>;
}
export interface DomainProblemDetail {
  contest_protection?: DomainProblemSummary['contest_protection'];
  can_practice?: boolean;
  /** 题目需要 LLM 能力（练习时可选用自带模型） */
  uses_llm?: boolean;
  reference: DomainProblemReference;
  binding_id: string;
  policy_revision: number;
  effective_version_mode: EffectiveVersionMode;
  answer_version_id: string;
  required_version_id: string | null;
  version_id: string;
  version: number;
  can_edit: boolean;
  supported_languages?: string[];
  difficulty?: string;
  statistics?: {
    submit_count: number;
    valid_submissions: number;
    accepted_submissions: number;
    progress: ProblemProgress | null;
  };
  judge_backend?: DomainProblemSummary['judge_backend'];
  owner?: { id: string; username: string; avatar_url: string | null } | null;
  tags?: ProblemTagView[];
  has_hidden_algorithm_tags?: boolean;
  limits?: { time_limit_ms: number; memory_limit_mb: number } | null;
  content: DomainProblemContent;
}
/** 独立代码工作区只消费公开题面、版本与执行语言，不接收作者配置。 */
export type DomainCodeProblem =
  & Pick<
    DomainProblemDetail,
    | 'reference'
    | 'version_id'
    | 'version'
    | 'supported_languages'
    | 'difficulty'
    | 'limits'
    | 'content'
  >
  & Partial<Pick<DomainProblemDetail, 'uses_llm'>>;
/** 草稿与账号、域、题目、版本及语言一起定位，两个标签页不会改写提交归属。 */
export function domainAnswerKey(
  actor: string,
  slug: string,
  problem: string,
  version: string,
  language: string,
) {
  return JSON.stringify([
    'domain-answer',
    actor,
    slug,
    problem,
    version,
    language,
  ]);
}
export function domainProblemApiPath(slug: string, reference?: string) {
  return `/api/v1/domains/${encodeURIComponent(slug)}/problems${reference ? `/${encodeURIComponent(reference)}` : ''}`;
}
