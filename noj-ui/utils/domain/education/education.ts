import type { AssignmentSubmissionOrigin } from '../../generated/core-domain-contracts.ts';
import type {
  Assignment,
  AssignmentCopyInput,
  AssignmentDetail,
  AssignmentDetailItem,
  AssignmentDraftInput,
  AssignmentDraftItemInput,
  AssignmentFeedback,
  AssignmentHelp,
  AssignmentHelpInput,
  AssignmentHelpReply,
  AssignmentHelpState,
  AssignmentLifecycleAction,
  AssignmentProgressStatus,
  AssignmentRecipientFilter,
  AssignmentRequirement,
  AssignmentState,
  AssignmentSubmissionSource,
  AssignmentTrainingRule,
  Classroom,
  ClassroomDetail,
  ClassroomMember,
  ClassroomMemberStatus,
  ClassroomRole,
  ClassroomStatus,
  FeedbackListOrder,
  FeedbackListScope,
  LineAnnotation,
  MatrixData,
  MatrixRow,
  MyProgress,
  ProgressScope,
  SubmissionAnnotationInput,
  TeachingCapability,
  TeachingCell,
  TeachingContestProtectionRef,
  TeachingItem,
  TeachingPage,
  TeachingProblemDisplayReference,
  TeachingProblemOption,
  TeachingText,
  TeachingTextFileEntry,
  TeachingTextFilesResponse,
} from '../../generated/education-community-contracts.ts';
import { stripMarkdown } from '../../markdown.ts';

/** 实际作答入口；成绩候选仍由服务端按同域规则计算。 */
export type { AssignmentSubmissionOrigin };
export type ProgressStatus = AssignmentProgressStatus;
export type {
  Assignment,
  AssignmentCopyInput,
  AssignmentDetail,
  AssignmentDetailItem,
  AssignmentDraftInput,
  AssignmentDraftItemInput,
  AssignmentFeedback,
  AssignmentHelp,
  AssignmentHelpInput,
  AssignmentHelpReply,
  AssignmentHelpState,
  AssignmentLifecycleAction,
  AssignmentProgressStatus,
  AssignmentRecipientFilter,
  AssignmentRequirement,
  AssignmentState,
  AssignmentSubmissionSource,
  AssignmentTrainingRule,
  Classroom,
  ClassroomDetail,
  ClassroomMember,
  ClassroomMemberStatus,
  ClassroomRole,
  ClassroomStatus,
  FeedbackListOrder,
  FeedbackListScope,
  LineAnnotation,
  MatrixData,
  MatrixRow,
  MyProgress,
  ProgressScope,
  SubmissionAnnotationInput,
  TeachingCapability,
  TeachingCell,
  TeachingContestProtectionRef,
  TeachingItem,
  TeachingPage,
  TeachingProblemDisplayReference,
  TeachingProblemOption,
  TeachingText,
  TeachingTextFileEntry,
  TeachingTextFilesResponse,
};
export const TEACHING_CAPABILITY_LABELS: Record<TeachingCapability, string> = {
  'progress:read': '查看学情',
  'submissions:read': '查看学生提交',
  'assignments:manage': '创建和管理作业',
  'feedback:write': '撰写反馈',
  'help:manage': '处理求助',
  'students:manage': '管理学生成员',
};

/** 显示分精确转为 ×100 整数，不把三位小数静默舍入为另一项达标要求。 */
export function teachingScore(value: string | number) {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) throw new Error('最低分需要 0–100，最多两位小数');
  const score = Number(match[1]) * 100 +
    Number((match[2] ?? '').padEnd(2, '0'));
  if (score > 10000) throw new Error('最低分不能超过 100');
  return score;
}
/** 表单在客户端按用户时区编辑，接口统一使用 UTC。 */
export function teachingLocalTime(iso: string | null) {
  if (!iso) return '';
  const d = new Date(iso), two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}
export function teachingUtcTime(local: string) {
  if (!local) return null;
  const date = new Date(local);
  if (!Number.isFinite(date.getTime())) throw new Error('时间格式错误');
  return date.toISOString();
}
/** 题单链接提取稳定资源标识，执行始终使用当前目标域。 */
export function teachingTrainingId(value: string) {
  const input = value.trim();
  if (!input) throw new Error('请选择题单或粘贴题单链接');
  if (!input.includes('/')) return input;
  const url = new URL(input, 'https://noj.local');
  const match = /^\/d\/[a-z0-9-]+\/trainings\/([^/]+)\/?$/.exec(url.pathname);
  if (!match) throw new Error('请使用带空间的题单链接');
  return decodeURIComponent(match[1]!);
}
/** 从求助正文提取 Issue 列表单行标题（优先首行非空文本，剥离 Markdown 符号）。 */
export function helpRequestTitle(body: string, maxLength = 80) {
  const firstLine = body.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  return stripMarkdown(firstLine, maxLength) || stripMarkdown(body, maxLength) || '（无正文内容）';
}
/** 格式化教学互动时间戳（精确到分钟）。 */
export function formatTeachingTime(value?: string | null) {
  if (!value) return '';
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ts));
}
export function classroomCan(
  detail: ClassroomDetail,
  _capability: TeachingCapability,
) {
  return detail.manages_domain;
}
/** 缓存包含使用域、查看者和资源／筛选，不依赖上次使用域。 */
export function educationCacheKey(
  slug: string,
  actor: string | null,
  ...resources: unknown[]
) {
  return `education:${JSON.stringify([slug, actor, ...resources])}`;
}
export const PROGRESS_LABELS: Record<ProgressStatus, string> = {
  not_started: '未开始',
  judging: '评测中',
  below_target: '未达标',
  achieved: '已达标',
  unavailable: '资源不可用',
};
export function teachingCellLabel(cell: TeachingCell) {
  if (cell.updating || cell.status === 'updating') return '更新中';
  const status = PROGRESS_LABELS[cell.status];
  return cell.score === null ? status : `${cell.score / 100} · ${status}${cell.late ? ' · 逾期' : ''}`;
}
/** 截止只结束按时统计，不把仍在评测的任务视为成绩永久冻结。 */
export function assignmentPhase(
  task: Pick<Assignment, 'state' | 'ended_at' | 'deadline_at'>,
  now = Date.now(),
) {
  if (task.state === 'draft') return '草稿';
  if (task.state === 'scheduled') return '定时发布';
  if (task.state === 'archived') return '已归档';
  if (task.ended_at) return '已提前结束';
  return task.deadline_at && Date.parse(task.deadline_at) <= now ? '已截止，可继续练习' : '进行中';
}
