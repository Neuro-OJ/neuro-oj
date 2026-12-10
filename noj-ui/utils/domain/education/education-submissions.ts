import type {
  AssignmentSubmissionEvidence,
  TeachingAttempt,
  TeachingOiCase,
  TeachingSubmission,
  TeachingSubmissionKind,
} from '../../generated/education-community-contracts.ts';

export type {
  AssignmentSubmissionEvidence,
  TeachingAttempt,
  TeachingOiCase,
  TeachingSubmission,
  TeachingSubmissionKind,
};
/** 教学读取只包含原提交及授权汇总，不携带评测数据或标准答案。 */
/** 没有有效正式分数不推断失败或零分，正式通过仍依据 accepted。 */
export function teachingSubmissionResult(row: TeachingSubmission) {
  if (row.score === null) return ['pending', 'judging'].includes(row.status) ? '评测中' : '暂无有效成绩';
  const score = `${row.score / 100} 分`;
  return row.accepted ? `已通过 · ${score}` : row.verdict ? `${row.verdict} · ${score}` : score;
}

/** 平台失败不变成正式零分；旧判定与当前候选分别说明。 */
export function teachingAttemptLabel(attempt: TeachingAttempt) {
  if (attempt.result_kind === 'platform_error') return '平台评测失败 · 待处理';
  if (attempt.score === null) return ['queued', 'judging'].includes(attempt.state) ? '评测中' : '暂无正式成绩';
  return `${attempt.verdict ? `${attempt.verdict} · ` : ''}${attempt.score / 100} 分${
    attempt.accepted ? ' · 已通过' : ''
  }`;
}
