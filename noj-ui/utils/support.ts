/**
 * AI 客服与工单系统前端纯类型、文案映射与安全链接辅助函数。
 */

export type SupportCategory =
  | 'general'
  | 'judge_issue'
  | 'byok_llm'
  | 'ban_appeal'
  | 'anti_cheat_appeal'
  | 'bug_report'
  | 'other';

export type SupportTicketStatus =
  | 'ai_handling'
  | 'open'
  | 'in_progress'
  | 'waiting_user'
  | 'resolved'
  | 'closed';

export type SupportPriority = 'low' | 'normal' | 'high' | 'urgent';

export type SupportKbAudience = 'all' | 'student' | 'problemsetter' | 'operator';

export interface SupportCitation {
  id: string;
  title: string;
  doc_url: string | null;
  excerpt: string;
}

export type SupportExecutableActionKind =
  | 'daily_checkin'
  | 'mark_notifications_read'
  | 'test_byok'
  | 'update_profile_bio'
  | 'delete_byok'
  | 'create_team_ticket'
  | 'close_ticket';

export interface SupportSuggestedAction {
  id?: string;
  type: 'escalate' | 'open_doc' | 'appeal' | 'new_ticket' | 'execute_action';
  label: string;
  target?: string;
  action_kind?: SupportExecutableActionKind;
  description?: string;
  requires_confirmation?: boolean;
  risk_level?: 'normal' | 'warning' | 'danger';
  params?: Record<string, unknown>;
  executed_at?: string;
  execution_summary?: string;
}

export interface SupportTeamOption {
  id: string;
  slug: string;
  name: string;
  preset: string;
  role: string;
}

export interface BanAppealStateView {
  ban: {
    id: string;
    reason: string;
    banned_until: string | null;
    banned_at: string;
    scope: string;
  };
  username: string;
  ticket: SupportTicketDetail | null;
  max_ai_turns: number;
}

export interface SupportConfigView {
  enabled: boolean;
  ai_enabled: boolean;
  contest_restricted: boolean;
  contest_ai_policy: 'restrict' | 'disable';
  unread_count: number;
  max_ai_turns: number;
}

export interface SupportMessageView {
  id: string;
  ticket_id: string;
  sender_type: 'user' | 'ai' | 'admin' | 'system';
  sender_id: string | null;
  sender_username?: string | null;
  visibility: 'public' | 'internal_note';
  content: string;
  citations: SupportCitation[];
  suggested_actions: SupportSuggestedAction[];
  llm_request_id: string | null;
  created_at: string;
}

export interface SupportTicketSummary {
  id: string;
  ticket_no: string;
  domain_id: string;
  user_id: string | null;
  username?: string | null;
  category: SupportCategory;
  status: SupportTicketStatus;
  priority: SupportPriority;
  subject: string;
  ai_summary: string | null;
  linked_ban_id: string | null;
  assigned_admin_id: string | null;
  assigned_admin_username?: string | null;
  ai_turn_count: number;
  user_unread_count: number;
  admin_unread_count: number;
  escalated_at: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SupportTicketDetail extends SupportTicketSummary {
  context_snapshot: Record<string, unknown>;
  messages: SupportMessageView[];
}

export interface SupportKbSearchItem {
  id: string;
  title: string;
  doc_url: string | null;
  excerpt: string;
  source: 'noj_docs' | 'custom_faq';
  audience: SupportKbAudience;
}

export interface SupportKbArticleView {
  id: string;
  domain_id: string | null;
  source: 'noj_docs' | 'custom_faq';
  source_key: string;
  title: string;
  doc_url: string | null;
  content: string;
  audience: SupportKbAudience;
  tags: string[];
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface SupportAiUsageView {
  ai_enabled: boolean;
  monthly_token_budget: number;
  used_tokens: number;
  input_tokens: number;
  output_tokens: number;
  requests: number;
  cost: number;
  budget_exhausted: boolean;
  since: string;
}

export const SUPPORT_CATEGORY_LABELS: Record<SupportCategory, string> = {
  general: '常规咨询',
  judge_issue: '评测与提交',
  byok_llm: 'BYOK / LLM',
  ban_appeal: '封禁申诉',
  anti_cheat_appeal: '反作弊申诉',
  bug_report: '故障反馈',
  other: '其他',
};

export const SUPPORT_STATUS_LABELS: Record<SupportTicketStatus, string> = {
  ai_handling: 'AI 接待中',
  open: '待处理',
  in_progress: '处理中',
  waiting_user: '等待用户回复',
  resolved: '已解决',
  closed: '已关闭',
};

export const SUPPORT_PRIORITY_LABELS: Record<SupportPriority, string> = {
  low: '低',
  normal: '普通',
  high: '高',
  urgent: '紧急',
};

export const SUPPORT_AUDIENCE_LABELS: Record<SupportKbAudience, string> = {
  all: '全部用户',
  student: '选手 / 学生',
  problemsetter: '出题人',
  operator: '运维 / 管理员',
};

export type SupportBadgeColor = 'primary' | 'secondary' | 'success' | 'info' | 'warning' | 'error' | 'neutral';

export function supportStatusColor(status: SupportTicketStatus): SupportBadgeColor {
  switch (status) {
    case 'ai_handling':
      return 'info';
    case 'open':
      return 'warning';
    case 'in_progress':
      return 'primary';
    case 'waiting_user':
      return 'secondary';
    case 'resolved':
      return 'success';
    case 'closed':
      return 'neutral';
  }
}

export function supportPriorityColor(priority: SupportPriority): SupportBadgeColor {
  switch (priority) {
    case 'urgent':
      return 'error';
    case 'high':
      return 'warning';
    case 'normal':
      return 'neutral';
    case 'low':
      return 'neutral';
  }
}

export function supportCategoryColor(category: SupportCategory): SupportBadgeColor {
  if (category === 'ban_appeal' || category === 'anti_cheat_appeal') return 'error';
  if (category === 'bug_report' || category === 'judge_issue') return 'warning';
  if (category === 'byok_llm') return 'info';
  return 'neutral';
}

/** 仅允许站内相对路径或 http(s) 安全文档链接，防 javascript: 等协议注入。 */
export function isSafeSupportDocUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  return (
    trimmed.startsWith('/') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  );
}

/** 根据当前路由提取域 slug（`/d/<slug>/...`），否则返回 undefined。 */
export function extractDomainSlugFromPath(path: string): string | undefined {
  const match = path.match(/^\/d\/([a-z0-9-]+)(?:\/|$)/i);
  return match?.[1];
}
