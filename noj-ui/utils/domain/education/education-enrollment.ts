import type {
  ClassroomImportAction,
  ClassroomImportEntry,
  ClassroomImportPreview,
  ClassroomImportResult,
  ClassroomImportRow,
  ClassroomImportSummary,
  ClassroomInvitationRecord,
  ClassroomJoinRequest,
  ClassroomJoinRequestStatus,
  ClassroomJoinReviewDecision,
  ClassroomJoinView,
} from '../../generated/education-community-contracts.ts';

export type {
  ClassroomImportAction,
  ClassroomImportEntry,
  ClassroomImportPreview,
  ClassroomImportResult,
  ClassroomImportRow,
  ClassroomImportSummary,
  ClassroomInvitationRecord,
  ClassroomJoinRequest,
  ClassroomJoinRequestStatus,
  ClassroomJoinReviewDecision,
  ClassroomJoinView,
};

export const CLASSROOM_IMPORT_LABELS: Record<ClassroomImportAction, string> = {
  join: '加入班级',
  invite: '生成邀请',
  replace_invite: '撤销旧链接并重签',
  already_member: '已是学生',
  already_invited: '已有有效邀请',
  error: '不执行',
};
/** CSV 输出防止电子表格将账号字段当成公式，不保存或恢复缺失的邀请令牌。 */
export function classroomImportResultCsv(rows: ClassroomImportRow[], invitationLink: (token: string) => string) {
  const cell = (value: string) => `"${(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value).replaceAll('"', '""')}"`;
  const records = rows.map(
    (r) => [
      String(r.row),
      r.email,
      r.matched_username ?? r.username,
      CLASSROOM_IMPORT_LABELS[r.action],
      r.error ?? '',
      r.token ? invitationLink(r.token) : '',
    ],
  );
  return '\uFEFF' +
    [['行', '邮箱', '用户名', '处理结果', '说明', '首次邀请链接'], ...records].map((r) => r.map(cell).join(',')).join(
      '\r\n',
    );
}
