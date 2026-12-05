/**
 * AI 客服与人工工单核心领域类型与纯参数校验。
 */
import { BadRequestError } from "../../shared/base/errors.ts";
import type {
  SupportCitation,
  SupportSuggestedAction,
} from "../../shared/db/schema.ts";

export const SUPPORT_CATEGORIES = [
  "general",
  "judge_issue",
  "byok_llm",
  "ban_appeal",
  "anti_cheat_appeal",
  "bug_report",
  "other",
] as const;
export type SupportCategory = typeof SUPPORT_CATEGORIES[number];

export const SUPPORT_TICKET_STATUSES = [
  "ai_handling",
  "open",
  "in_progress",
  "waiting_user",
  "resolved",
  "closed",
] as const;
export type SupportTicketStatus = typeof SUPPORT_TICKET_STATUSES[number];

export const SUPPORT_PRIORITIES = [
  "low",
  "normal",
  "high",
  "urgent",
] as const;
export type SupportPriority = typeof SUPPORT_PRIORITIES[number];

export const SUPPORT_KB_AUDIENCES = [
  "all",
  "student",
  "problemsetter",
  "operator",
] as const;
export type SupportKbAudience = typeof SUPPORT_KB_AUDIENCES[number];

export const SUPPORT_MESSAGE_VISIBILITIES = [
  "public",
  "internal_note",
] as const;
export type SupportMessageVisibility =
  typeof SUPPORT_MESSAGE_VISIBILITIES[number];

export const SUPPORT_FEEDBACK_RATINGS = ["helpful", "unhelpful"] as const;
export type SupportFeedbackRating = typeof SUPPORT_FEEDBACK_RATINGS[number];

export const SUPPORT_CONTEST_AI_POLICIES = ["restrict", "disable"] as const;
export type SupportContestAiPolicy = typeof SUPPORT_CONTEST_AI_POLICIES[number];

export type SupportAiMode = "normal" | "contest_restricted" | "appeal";

export interface SupportConfigView {
  enabled: boolean;
  ai_enabled: boolean;
  contest_restricted: boolean;
  contest_ai_policy: SupportContestAiPolicy;
  unread_count: number;
  max_ai_turns: number;
}

export interface SupportMessageView {
  id: string;
  ticket_id: string;
  sender_type: "user" | "ai" | "admin" | "system";
  sender_id: string | null;
  sender_username?: string | null;
  visibility: SupportMessageVisibility;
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

export interface SupportKbArticleView {
  id: string;
  domain_id: string | null;
  source: "noj_docs" | "custom_faq";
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

export interface SupportKbSearchHit {
  id: string;
  title: string;
  doc_url: string | null;
  excerpt: string;
  content: string;
  source: "noj_docs" | "custom_faq";
  audience: SupportKbAudience;
  score: number;
}

export function parseSupportCategory(
  value: unknown,
  fallback?: SupportCategory,
): SupportCategory {
  if (value === undefined || value === null || value === "") {
    if (fallback) return fallback;
    throw new BadRequestError("工单分类不能为空", "INVALID_SUPPORT_CATEGORY");
  }
  if (
    typeof value === "string" &&
    (SUPPORT_CATEGORIES as readonly string[]).includes(value)
  ) {
    return value as SupportCategory;
  }
  throw new BadRequestError("不支持的工单分类", "INVALID_SUPPORT_CATEGORY");
}

export function parseSupportStatus(value: unknown): SupportTicketStatus {
  if (
    typeof value === "string" &&
    (SUPPORT_TICKET_STATUSES as readonly string[]).includes(value)
  ) {
    return value as SupportTicketStatus;
  }
  throw new BadRequestError("不支持的工单状态", "INVALID_SUPPORT_STATUS");
}

export function parseSupportPriority(
  value: unknown,
  fallback?: SupportPriority,
): SupportPriority {
  if (value === undefined || value === null || value === "") {
    if (fallback) return fallback;
    throw new BadRequestError("工单优先级不能为空", "INVALID_SUPPORT_PRIORITY");
  }
  if (
    typeof value === "string" &&
    (SUPPORT_PRIORITIES as readonly string[]).includes(value)
  ) {
    return value as SupportPriority;
  }
  throw new BadRequestError("不支持的工单优先级", "INVALID_SUPPORT_PRIORITY");
}

export function parseSupportAudience(
  value: unknown,
  fallback: SupportKbAudience = "all",
): SupportKbAudience {
  if (value === undefined || value === null || value === "") return fallback;
  if (
    typeof value === "string" &&
    (SUPPORT_KB_AUDIENCES as readonly string[]).includes(value)
  ) {
    return value as SupportKbAudience;
  }
  throw new BadRequestError("不支持的知识库受众范围", "INVALID_KB_AUDIENCE");
}

export function parseMessageVisibility(
  value: unknown,
): SupportMessageVisibility {
  if (value === undefined || value === null || value === "") return "public";
  if (
    typeof value === "string" &&
    (SUPPORT_MESSAGE_VISIBILITIES as readonly string[]).includes(value)
  ) {
    return value as SupportMessageVisibility;
  }
  throw new BadRequestError("不支持的消息可见性", "INVALID_MESSAGE_VISIBILITY");
}

export function parseFeedbackRating(value: unknown): SupportFeedbackRating {
  if (
    typeof value === "string" &&
    (SUPPORT_FEEDBACK_RATINGS as readonly string[]).includes(value)
  ) {
    return value as SupportFeedbackRating;
  }
  throw new BadRequestError(
    "评价只能是 helpful 或 unhelpful",
    "INVALID_FEEDBACK_RATING",
  );
}

export function normalizeTextField(
  value: unknown,
  fieldLabel: string,
  minLen: number,
  maxLen: number,
): string {
  if (typeof value !== "string") {
    throw new BadRequestError(`${fieldLabel}必须是文本`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen) {
    throw new BadRequestError(`${fieldLabel}至少需要 ${minLen} 个字符`);
  }
  if (trimmed.length > maxLen) {
    throw new BadRequestError(`${fieldLabel}不能超过 ${maxLen} 个字符`);
  }
  return trimmed;
}

/** 为转人工工单生成确定性结构化摘要（不额外阻塞或耗费大量 Token）。 */
export function buildEscalationSummary(input: {
  subject: string;
  category: SupportCategory;
  messages: readonly { sender_type: string; content: string }[];
  reason?: string;
}): string {
  const userMsgs = input.messages
    .filter((m) => m.sender_type === "user")
    .map((m) => m.content.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const firstUser = userMsgs[0]?.slice(0, 160) ?? "";
  const latestUser = userMsgs.length > 1
    ? userMsgs[userMsgs.length - 1]!.slice(0, 160)
    : "";

  const lines = [
    `分类：${input.category}｜主题：${input.subject}`,
    firstUser ? `初始诉求：${firstUser}` : null,
    latestUser ? `最新补充：${latestUser}` : null,
    input.reason?.trim()
      ? `转人工说明：${input.reason.trim().slice(0, 200)}`
      : null,
  ].filter((line): line is string => Boolean(line));

  return lines.join("\n");
}
