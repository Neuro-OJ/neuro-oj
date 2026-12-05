/**
 * AI 客服与工单申诉表（support_tickets / support_messages / support_kb_articles / support_feedback）。
 *
 * 统一时间线设计：用户发起的 AI 客服会话直接落入 `support_tickets`（初始状态 `ai_handling`），
 * 点击「转人工」或提交封禁申诉后无缝迁移为 `open`，管理员在同一工单时间线中接管并回复，
 * 零上下文丢失。
 *
 * 表 owner：platform（旧模块归属下的共享基础设施；功能代码在 `src/features/support/`）。
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { userBans, users } from "./identity.ts";
import { domains } from "./workspace.ts";

/** AI 回复引用的白名单文档条目。 */
export interface SupportCitation {
  id: string;
  title: string;
  doc_url: string | null;
  excerpt: string;
}

/** AI 可提议、经用户（及敏感操作二次确认后）以本人身份执行的动作类型白名单。 */
export type SupportExecutableActionKind =
  | "daily_checkin"
  | "mark_notifications_read"
  | "test_byok"
  | "update_profile_bio"
  | "delete_byok"
  | "create_team_ticket"
  | "close_ticket";

/** AI 回复附带的推荐快捷动作芯片或待确认代理操作卡片。 */
export interface SupportSuggestedAction {
  id?: string;
  type: "escalate" | "open_doc" | "appeal" | "new_ticket" | "execute_action";
  label: string;
  target?: string;
  action_kind?: SupportExecutableActionKind;
  description?: string;
  requires_confirmation?: boolean;
  risk_level?: "normal" | "warning" | "danger";
  params?: Record<string, unknown>;
  claiming_at?: string;
  executed_at?: string;
  execution_summary?: string;
}

/** 客服会话与人工工单主表。 */
export const supportTickets = pgTable(
  "support_tickets",
  {
    id: text("id").primaryKey(),
    ticket_no: text("ticket_no").notNull().unique(),
    domain_id: text("domain_id").notNull().references(() => domains.id, {
      onDelete: "cascade",
    }),
    user_id: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    category: text("category").notNull().default("general"),
    status: text("status").notNull().default("ai_handling"),
    priority: text("priority").notNull().default("normal"),
    subject: text("subject").notNull(),
    ai_summary: text("ai_summary"),
    context_snapshot: jsonb("context_snapshot")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    linked_ban_id: text("linked_ban_id").references(() => userBans.id, {
      onDelete: "set null",
    }),
    assigned_admin_id: text("assigned_admin_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ai_turn_count: integer("ai_turn_count").notNull().default(0),
    user_unread_count: integer("user_unread_count").notNull().default(0),
    admin_unread_count: integer("admin_unread_count").notNull().default(0),
    escalated_at: text("escalated_at"),
    resolved_at: text("resolved_at"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  (table) => ({
    categoryCheck: check(
      "support_tickets_category_check",
      sql`${table.category} IN ('general', 'judge_issue', 'byok_llm', 'ban_appeal', 'anti_cheat_appeal', 'bug_report', 'other')`,
    ),
    statusCheck: check(
      "support_tickets_status_check",
      sql`${table.status} IN ('ai_handling', 'open', 'in_progress', 'waiting_user', 'resolved', 'closed')`,
    ),
    priorityCheck: check(
      "support_tickets_priority_check",
      sql`${table.priority} IN ('low', 'normal', 'high', 'urgent')`,
    ),
    countersCheck: check(
      "support_tickets_counters_check",
      sql`${table.ai_turn_count} >= 0 AND ${table.user_unread_count} >= 0 AND ${table.admin_unread_count} >= 0`,
    ),
    userUpdatedIdx: index("idx_support_tickets_user_updated").on(
      table.user_id,
      table.updated_at,
    ),
    domainStatusUpdatedIdx: index("idx_support_tickets_domain_status_updated")
      .on(table.domain_id, table.status, table.updated_at),
    assignedStatusIdx: index("idx_support_tickets_assigned_status").on(
      table.assigned_admin_id,
      table.status,
    ),
    linkedBanIdx: index("idx_support_tickets_linked_ban").on(
      table.linked_ban_id,
    ),
  }),
);

/** 会话与工单消息统一时间线（支持管理员 internal_note 内部备注）。 */
export const supportMessages = pgTable(
  "support_messages",
  {
    id: text("id").primaryKey(),
    ticket_id: text("ticket_id").notNull().references(() => supportTickets.id, {
      onDelete: "cascade",
    }),
    sender_type: text("sender_type").notNull(),
    sender_id: text("sender_id").references(() => users.id, {
      onDelete: "set null",
    }),
    visibility: text("visibility").notNull().default("public"),
    content: text("content").notNull(),
    citations: jsonb("citations")
      .$type<SupportCitation[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    suggested_actions: jsonb("suggested_actions")
      .$type<SupportSuggestedAction[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    llm_request_id: text("llm_request_id"),
    created_at: text("created_at").notNull(),
  },
  (table) => ({
    senderTypeCheck: check(
      "support_messages_sender_type_check",
      sql`${table.sender_type} IN ('user', 'ai', 'admin', 'system')`,
    ),
    visibilityCheck: check(
      "support_messages_visibility_check",
      sql`${table.visibility} IN ('public', 'internal_note')`,
    ),
    ticketCreatedIdx: index("idx_support_messages_ticket_created").on(
      table.ticket_id,
      table.created_at,
    ),
  }),
);

/** 站内/域内知识库分块（支持 noj-docs 构建索引同步 + 自定义 FAQ）。 */
export const supportKbArticles = pgTable(
  "support_kb_articles",
  {
    id: text("id").primaryKey(),
    /** NULL 表示全站通用知识库；非空表示特定域自定义 FAQ。 */
    domain_id: text("domain_id").references(() => domains.id, {
      onDelete: "cascade",
    }),
    source: text("source").notNull().default("custom_faq"),
    source_key: text("source_key").notNull(),
    title: text("title").notNull(),
    doc_url: text("doc_url"),
    content: text("content").notNull(),
    audience: text("audience").notNull().default("all"),
    tags: jsonb("tags")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    enabled: boolean("enabled").notNull().default(true),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  (table) => ({
    sourceCheck: check(
      "support_kb_articles_source_check",
      sql`${table.source} IN ('noj_docs', 'custom_faq')`,
    ),
    audienceCheck: check(
      "support_kb_articles_audience_check",
      sql`${table.audience} IN ('all', 'student', 'problemsetter', 'operator')`,
    ),
    globalSourceUnique: uniqueIndex("support_kb_articles_global_source_uidx")
      .on(table.source, table.source_key)
      .where(sql`${table.domain_id} IS NULL`),
    domainSourceUnique: uniqueIndex("support_kb_articles_domain_source_uidx")
      .on(table.domain_id, table.source, table.source_key)
      .where(sql`${table.domain_id} IS NOT NULL`),
    domainEnabledIdx: index("idx_support_kb_articles_domain_enabled").on(
      table.domain_id,
      table.enabled,
    ),
  }),
);

/** AI 回复与工单解决满意度反馈。 */
export const supportFeedback = pgTable(
  "support_feedback",
  {
    id: text("id").primaryKey(),
    ticket_id: text("ticket_id").notNull().references(() => supportTickets.id, {
      onDelete: "cascade",
    }),
    message_id: text("message_id").references(() => supportMessages.id, {
      onDelete: "cascade",
    }),
    user_id: text("user_id").notNull().references(() => users.id, {
      onDelete: "cascade",
    }),
    rating: text("rating").notNull(),
    reason: text("reason"),
    created_at: text("created_at").notNull(),
  },
  (table) => ({
    ratingCheck: check(
      "support_feedback_rating_check",
      sql`${table.rating} IN ('helpful', 'unhelpful')`,
    ),
    messageUserUnique: uniqueIndex("support_feedback_message_user_uidx")
      .on(table.message_id, table.user_id)
      .where(sql`${table.message_id} IS NOT NULL`),
    ticketUserUnique: uniqueIndex("support_feedback_ticket_user_uidx")
      .on(table.ticket_id, table.user_id)
      .where(sql`${table.message_id} IS NULL`),
    ticketIdx: index("idx_support_feedback_ticket").on(table.ticket_id),
  }),
);
