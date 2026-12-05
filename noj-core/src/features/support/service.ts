/**
 * 客服会话与人工工单核心服务。
 *
 * 负责：
 * - 客服配置与未读计数读取（含竞赛静默态检测）；
 * - 会话创建、多轮 AI 接待、轮次封顶与一键转人工；
 * - 用户侧工单列表/详情/关闭/满意度评价；
 * - 管理员（全站与域级）工单队列查询、公开回复（联动站内通知）、内部备注、指派与状态流转。
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { nowIso } from "../../shared/base/dates.ts";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import { userActorFromAuthenticatedId } from "../../shared/access/actor.ts";
import { recordAudit } from "../../shared/audit/audit-log.ts";
import { getDb } from "../../shared/db/connection.ts";
import type { DbRoot } from "../../shared/db/executor.ts";
import {
  supportFeedback,
  supportMessages,
  supportTickets,
  users,
} from "../../shared/db/schema.ts";
import { DEFAULT_DOMAIN_ID } from "../../shared/workspace/types.ts";
import { loadWorkspace } from "../../modules/access/index.ts";
import { createNotification } from "../../modules/communication/index.ts";
import { isActorSilencedByRunningContest } from "../contest-community-silence/index.ts";
import { collectUserReadOnlyDiagnostics } from "./diagnostics.ts";
import {
  buildDegradedReply,
  buildEscalationSummary,
  isSupportAiEnabled,
  isSupportEnabled,
  runSupportAiTurn,
  SUPPORT_MAX_AI_TURNS,
  supportContestAiPolicy,
} from "./ai.ts";
import { searchSupportKb } from "./kb.ts";
import {
  normalizeTextField,
  parseFeedbackRating,
  parseMessageVisibility,
  parseSupportCategory,
  parseSupportPriority,
  parseSupportStatus,
  type SupportCategory,
  type SupportConfigView,
  type SupportMessageView,
  type SupportMessageVisibility,
  type SupportPriority,
  type SupportTicketDetail,
  type SupportTicketStatus,
  type SupportTicketSummary,
} from "./types.ts";

const TICKET_NO_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** 生成可读的唯一工单号（如 `SUP-202612-K8M4Q2`）。 */
export function generateSupportTicketNo(now: Date = new Date()): string {
  const ym = `${now.getUTCFullYear()}${
    String(now.getUTCMonth() + 1).padStart(2, "0")
  }`;
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let suffix = "";
  for (const b of bytes) {
    suffix += TICKET_NO_ALPHABET[b % TICKET_NO_ALPHABET.length];
  }
  return `SUP-${ym}-${suffix}`;
}

function deriveSubjectFromMessage(message: string): string {
  const firstLine = message.replace(/\s+/g, " ").trim();
  if (firstLine.length <= 48) return firstLine;
  return `${firstLine.slice(0, 48)}…`;
}

function toMessageView(
  row: typeof supportMessages.$inferSelect,
  usernameById?: Map<string, string>,
): SupportMessageView {
  return {
    id: row.id,
    ticket_id: row.ticket_id,
    sender_type: row.sender_type as SupportMessageView["sender_type"],
    sender_id: row.sender_id,
    ...(row.sender_id && usernameById
      ? { sender_username: usernameById.get(row.sender_id) ?? null }
      : {}),
    visibility: row.visibility as SupportMessageVisibility,
    content: row.content,
    citations: Array.isArray(row.citations) ? row.citations : [],
    suggested_actions: Array.isArray(row.suggested_actions)
      ? row.suggested_actions
      : [],
    llm_request_id: row.llm_request_id,
    created_at: row.created_at,
  };
}

function toTicketSummary(
  row: typeof supportTickets.$inferSelect,
  usernameById?: Map<string, string>,
): SupportTicketSummary {
  return {
    id: row.id,
    ticket_no: row.ticket_no,
    domain_id: row.domain_id,
    user_id: row.user_id,
    ...(row.user_id && usernameById
      ? { username: usernameById.get(row.user_id) ?? null }
      : {}),
    category: row.category as SupportCategory,
    status: row.status as SupportTicketStatus,
    priority: row.priority as SupportPriority,
    subject: row.subject,
    ai_summary: row.ai_summary,
    linked_ban_id: row.linked_ban_id,
    assigned_admin_id: row.assigned_admin_id,
    ...(row.assigned_admin_id && usernameById
      ? {
        assigned_admin_username: usernameById.get(row.assigned_admin_id) ??
          null,
      }
      : {}),
    ai_turn_count: row.ai_turn_count,
    user_unread_count: row.user_unread_count,
    admin_unread_count: row.admin_unread_count,
    escalated_at: row.escalated_at,
    resolved_at: row.resolved_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function loadUsernames(
  db: DbRoot,
  ids: (string | null | undefined)[],
): Promise<Map<string, string>> {
  const unique = Array.from(
    new Set(
      ids.filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, username: users.username })
    .from(users)
    .where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, r.username]));
}

/** 读取当前用户可见的客服配置、竞赛静默受限态及本人未读工单消息数。 */
export async function readSupportConfig(input: {
  userId?: string | null;
  domainId?: string;
  db?: DbRoot;
}): Promise<SupportConfigView> {
  const enabled = isSupportEnabled();
  const domainId = input.domainId ?? DEFAULT_DOMAIN_ID;
  const db = input.db ?? getDb();

  let contestRestricted = false;
  let unreadCount = 0;

  if (enabled) {
    contestRestricted = await isActorSilencedByRunningContest(
      domainId,
      db,
      input.userId ?? null,
    ).catch(() => false);

    if (input.userId) {
      const [row] = await db
        .select({
          total: sql<
            number
          >`coalesce(sum(${supportTickets.user_unread_count}), 0)::int`,
        })
        .from(supportTickets)
        .where(eq(supportTickets.user_id, input.userId));
      unreadCount = Number(row?.total ?? 0);
    }
  }

  return {
    enabled,
    ai_enabled: isSupportAiEnabled(),
    contest_restricted: contestRestricted,
    contest_ai_policy: supportContestAiPolicy(),
    unread_count: unreadCount,
    max_ai_turns: SUPPORT_MAX_AI_TURNS,
  };
}

/** 发起新的客服会话或直接创建人工工单。 */
export async function createSupportConversation(input: {
  userId: string;
  userRole: string;
  domainId?: string;
  pagePath?: string;
  category?: unknown;
  priority?: unknown;
  subject?: unknown;
  initialMessage: unknown;
  directToHuman?: boolean;
  db?: DbRoot;
}): Promise<SupportTicketDetail> {
  const db = input.db ?? getDb();
  const domainId = input.domainId ?? DEFAULT_DOMAIN_ID;
  const category = parseSupportCategory(input.category, "general");
  const priority = parseSupportPriority(
    input.priority,
    category === "ban_appeal" || category === "anti_cheat_appeal"
      ? "high"
      : "normal",
  );
  const content = normalizeTextField(input.initialMessage, "消息内容", 2, 4000);
  const subject = input.subject !== undefined && input.subject !== null &&
      String(input.subject).trim().length > 0
    ? normalizeTextField(input.subject, "工单标题", 2, 120)
    : deriveSubjectFromMessage(content);

  const contestRestricted = await isActorSilencedByRunningContest(
    domainId,
    db,
    input.userId,
  ).catch(() => false);

  const diagnostics = await collectUserReadOnlyDiagnostics({
    userId: input.userId,
    contestRestricted,
    db,
  }).catch(() => null);

  const contextSnapshot: Record<string, unknown> = {
    page_path: typeof input.pagePath === "string"
      ? input.pagePath.slice(0, 200)
      : null,
    user_role: input.userRole,
    contest_restricted: contestRestricted,
    ...(diagnostics ? { diagnostics } : {}),
    captured_at: nowIso(),
  };

  const now = nowIso();
  const ticketId = crypto.randomUUID();
  const ticketNo = generateSupportTicketNo();
  const directHuman = input.directToHuman === true;

  const initialStatus: SupportTicketStatus = directHuman
    ? "open"
    : "ai_handling";

  const [ticket] = await db
    .insert(supportTickets)
    .values({
      id: ticketId,
      ticket_no: ticketNo,
      domain_id: domainId,
      user_id: input.userId,
      category,
      status: initialStatus,
      priority,
      subject,
      ai_summary: directHuman
        ? buildEscalationSummary({
          subject,
          category,
          messages: [{ sender_type: "user", content }],
        })
        : null,
      context_snapshot: contextSnapshot,
      ai_turn_count: 0,
      user_unread_count: 0,
      admin_unread_count: directHuman ? 1 : 0,
      escalated_at: directHuman ? now : null,
      created_at: now,
      updated_at: now,
    })
    .returning();

  const [userMsg] = await db
    .insert(supportMessages)
    .values({
      id: crypto.randomUUID(),
      ticket_id: ticketId,
      sender_type: "user",
      sender_id: input.userId,
      visibility: "public",
      content,
      citations: [],
      suggested_actions: [],
      created_at: now,
    })
    .returning();

  const messages: (typeof supportMessages.$inferSelect)[] = [userMsg!];
  let latestTicket = ticket!;

  if (!directHuman) {
    const kbHits = await searchSupportKb(content, { domainId, limit: 5, db });
    const aiDecision = await runSupportAiTurn({
      mode: contestRestricted ? "contest_restricted" : "normal",
      kbHits,
      history: [],
      userMessage: content,
      contextSnapshot,
      domainId,
      allowedTeamSlugs: diagnostics?.teams.map((t) => t.slug) ?? [],
    });
    const aiTime = nowIso();
    const [aiMsg] = await db
      .insert(supportMessages)
      .values({
        id: crypto.randomUUID(),
        ticket_id: ticketId,
        sender_type: "ai",
        sender_id: null,
        visibility: "public",
        content: aiDecision.reply_markdown,
        citations: aiDecision.citations,
        suggested_actions: aiDecision.suggested_actions,
        llm_request_id: aiDecision.llm_request_id,
        created_at: aiTime,
      })
      .returning();
    messages.push(aiMsg!);

    const updatedCategory =
      category === "general" && aiDecision.suggested_category
        ? aiDecision.suggested_category
        : category;
    const updatedSubject = input.subject ? subject : (
      aiDecision.suggested_subject ?? subject
    );
    const [patched] = await db
      .update(supportTickets)
      .set({
        category: updatedCategory,
        subject: updatedSubject,
        ai_turn_count: aiDecision.degraded_reason === null ? 1 : 0,
        updated_at: aiTime,
      })
      .where(eq(supportTickets.id, ticketId))
      .returning();
    if (patched) latestTicket = patched;
  }

  return {
    ...toTicketSummary(latestTicket),
    context_snapshot: latestTicket.context_snapshot ?? {},
    messages: messages.map((m) => toMessageView(m)),
  };
}

/** 用户在已有会话/工单中继续发送消息。 */
export async function postUserSupportMessage(input: {
  userId: string;
  userRole: string;
  ticketId: string;
  content: unknown;
  db?: DbRoot;
}): Promise<{
  ticket: SupportTicketSummary;
  user_message: SupportMessageView;
  ai_message: SupportMessageView | null;
}> {
  const db = input.db ?? getDb();
  const content = normalizeTextField(input.content, "消息内容", 1, 4000);

  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, input.ticketId))
    .limit(1);
  if (!ticket || ticket.user_id !== input.userId) {
    throw new NotFoundError("工单不存在");
  }
  if (ticket.status === "closed") {
    throw new BadRequestError(
      "工单已关闭，如需继续咨询请新建会话",
      "TICKET_CLOSED",
    );
  }

  const now = nowIso();
  const [userMsg] = await db
    .insert(supportMessages)
    .values({
      id: crypto.randomUUID(),
      ticket_id: ticket.id,
      sender_type: "user",
      sender_id: input.userId,
      visibility: "public",
      content,
      citations: [],
      suggested_actions: [],
      created_at: now,
    })
    .returning();

  if (ticket.status === "ai_handling") {
    const contestRestricted = await isActorSilencedByRunningContest(
      ticket.domain_id,
      db,
      input.userId,
    ).catch(() => false);
    const kbHits = await searchSupportKb(content, {
      domainId: ticket.domain_id,
      limit: 5,
      db,
    });

    const aiDecision = ticket.ai_turn_count >= SUPPORT_MAX_AI_TURNS
      ? buildDegradedReply({
        reason: "ai_turn_limit",
        kbHits,
        mode: contestRestricted ? "contest_restricted" : "normal",
      })
      : await (async () => {
        const priorRows = await db
          .select({
            sender_type: supportMessages.sender_type,
            content: supportMessages.content,
          })
          .from(supportMessages)
          .where(
            and(
              eq(supportMessages.ticket_id, ticket.id),
              eq(supportMessages.visibility, "public"),
            ),
          )
          .orderBy(asc(supportMessages.created_at));
        const history = priorRows.slice(0, -1);
        const diagnostics = await collectUserReadOnlyDiagnostics({
          userId: input.userId,
          contestRestricted,
          db,
        }).catch(() => null);
        return await runSupportAiTurn({
          mode: contestRestricted ? "contest_restricted" : "normal",
          kbHits,
          history,
          userMessage: content,
          contextSnapshot: {
            ...(ticket.context_snapshot ?? {}),
            user_role: input.userRole,
            contest_restricted: contestRestricted,
            ...(diagnostics ? { diagnostics } : {}),
          },
          domainId: ticket.domain_id,
          allowedTeamSlugs: diagnostics?.teams.map((t) => t.slug) ?? [],
        });
      })();

    const aiTime = nowIso();
    const [aiMsg] = await db
      .insert(supportMessages)
      .values({
        id: crypto.randomUUID(),
        ticket_id: ticket.id,
        sender_type: "ai",
        sender_id: null,
        visibility: "public",
        content: aiDecision.reply_markdown,
        citations: aiDecision.citations,
        suggested_actions: aiDecision.suggested_actions,
        llm_request_id: aiDecision.llm_request_id,
        created_at: aiTime,
      })
      .returning();

    const [updatedTicket] = await db
      .update(supportTickets)
      .set({
        ai_turn_count: aiDecision.degraded_reason === null
          ? ticket.ai_turn_count + 1
          : ticket.ai_turn_count,
        updated_at: aiTime,
      })
      .where(eq(supportTickets.id, ticket.id))
      .returning();

    return {
      ticket: toTicketSummary(updatedTicket ?? ticket),
      user_message: toMessageView(userMsg!),
      ai_message: toMessageView(aiMsg!),
    };
  }

  // 人工工单状态：追加用户消息，通知管理员侧未读 +1；若处于 waiting_user/resolved 自动重新激活为 open。
  const nextStatus: SupportTicketStatus =
    ticket.status === "waiting_user" || ticket.status === "resolved"
      ? "open"
      : ticket.status as SupportTicketStatus;

  const [updatedTicket] = await db
    .update(supportTickets)
    .set({
      status: nextStatus,
      admin_unread_count: ticket.admin_unread_count + 1,
      resolved_at: nextStatus === "open" ? null : ticket.resolved_at,
      updated_at: now,
    })
    .where(eq(supportTickets.id, ticket.id))
    .returning();

  return {
    ticket: toTicketSummary(updatedTicket ?? ticket),
    user_message: toMessageView(userMsg!),
    ai_message: null,
  };
}

/** 一键将 AI 会话升级为人工工单（无缝保留对话历史并自动生成摘要）。 */
/** 显式计算转人工目标域：支持保持当前域、显式转给平台官方（DEFAULT_DOMAIN_ID）或指定团队域。 */
export function resolveEscalationTargetDomain(input: {
  currentDomainId: string;
  targetScope?: "platform" | "team";
  targetDomainSlug?: string;
  resolvedTeamDomain?: { id: string; name: string } | null;
}): { domainId: string; destinationLabel: string } {
  if (input.targetScope === "platform") {
    return {
      domainId: DEFAULT_DOMAIN_ID,
      destinationLabel: "平台官方客服收件箱",
    };
  }
  if (input.resolvedTeamDomain) {
    return {
      domainId: input.resolvedTeamDomain.id,
      destinationLabel: `团队「${input.resolvedTeamDomain.name}」管理员收件箱`,
    };
  }
  return {
    domainId: input.currentDomainId,
    destinationLabel: input.currentDomainId === DEFAULT_DOMAIN_ID
      ? "平台官方客服收件箱"
      : "当前团队管理员收件箱",
  };
}

export async function escalateSupportConversation(input: {
  userId: string;
  ticketId: string;
  category?: unknown;
  priority?: unknown;
  reason?: unknown;
  targetScope?: "platform" | "team";
  targetDomainSlug?: string;
  db?: DbRoot;
}): Promise<SupportTicketDetail> {
  const db = input.db ?? getDb();
  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, input.ticketId))
    .limit(1);
  if (!ticket || ticket.user_id !== input.userId) {
    throw new NotFoundError("工单不存在");
  }
  if (ticket.status === "closed") {
    throw new BadRequestError("已关闭的工单无法转人工", "TICKET_CLOSED");
  }

  const reason = typeof input.reason === "string" && input.reason.trim()
    ? input.reason.trim().slice(0, 1000)
    : undefined;
  const nextCategory = input.category !== undefined
    ? parseSupportCategory(input.category)
    : ticket.category as SupportCategory;
  const nextPriority = input.priority !== undefined
    ? parseSupportPriority(input.priority)
    : nextCategory === "ban_appeal" || nextCategory === "anti_cheat_appeal"
    ? "high"
    : ticket.priority as SupportPriority;

  let resolvedTeamDomain: { id: string; name: string } | null = null;
  if (
    input.targetScope !== "platform" &&
    input.targetDomainSlug &&
    input.targetDomainSlug.trim()
  ) {
    if (nextCategory === "ban_appeal") {
      throw new ForbiddenError("封禁申诉需提交给平台管理员，不可发往团队");
    }
    const workspace = await loadWorkspace(
      input.targetDomainSlug.trim(),
      userActorFromAuthenticatedId(input.userId),
    );
    resolvedTeamDomain = {
      id: workspace.domain.id,
      name: workspace.domain.name,
    };
  }

  const { domainId: targetDomainId, destinationLabel: destination } =
    resolveEscalationTargetDomain({
      currentDomainId: ticket.domain_id,
      targetScope: input.targetScope,
      targetDomainSlug: input.targetDomainSlug,
      resolvedTeamDomain,
    });

  const existingMessages = await db
    .select()
    .from(supportMessages)
    .where(
      and(
        eq(supportMessages.ticket_id, ticket.id),
        eq(supportMessages.visibility, "public"),
      ),
    )
    .orderBy(asc(supportMessages.created_at));

  const now = nowIso();
  if (ticket.status === "ai_handling") {
    const summary = buildEscalationSummary({
      subject: ticket.subject,
      category: nextCategory,
      messages: existingMessages,
      reason,
    });
    const sysContent = reason
      ? `用户已请求转人工处理（已路由至${destination}）。补充说明：${reason}`
      : `用户已请求转人工处理，工单已进入${destination}。`;
    const [sysMsg] = await db
      .insert(supportMessages)
      .values({
        id: crypto.randomUUID(),
        ticket_id: ticket.id,
        sender_type: "system",
        sender_id: null,
        visibility: "public",
        content: sysContent,
        citations: [],
        suggested_actions: [],
        created_at: now,
      })
      .returning();

    const [updated] = await db
      .update(supportTickets)
      .set({
        domain_id: targetDomainId,
        status: "open",
        category: nextCategory,
        priority: nextPriority,
        ai_summary: summary,
        escalated_at: now,
        admin_unread_count: ticket.admin_unread_count + 1,
        updated_at: now,
      })
      .where(eq(supportTickets.id, ticket.id))
      .returning();

    return {
      ...toTicketSummary(updated ?? ticket),
      context_snapshot: (updated ?? ticket).context_snapshot ?? {},
      messages: [...existingMessages, sysMsg!].map((m) => toMessageView(m)),
    };
  }

  return {
    ...toTicketSummary(ticket),
    context_snapshot: ticket.context_snapshot ?? {},
    messages: existingMessages.map((m) => toMessageView(m)),
  };
}

/** 用户分页查看本人会话与工单列表。 */
export async function listUserSupportTickets(input: {
  userId: string;
  status?: string;
  page: number;
  perPage: number;
  db?: DbRoot;
}): Promise<{ items: SupportTicketSummary[]; total: number }> {
  const db = input.db ?? getDb();
  const conditions = [eq(supportTickets.user_id, input.userId)];
  if (input.status) {
    conditions.push(
      eq(supportTickets.status, parseSupportStatus(input.status)),
    );
  }
  const all = await db
    .select()
    .from(supportTickets)
    .where(and(...conditions))
    .orderBy(desc(supportTickets.updated_at));
  const offset = (input.page - 1) * input.perPage;
  return {
    items: all.slice(offset, offset + input.perPage).map((r) =>
      toTicketSummary(r)
    ),
    total: all.length,
  };
}

/** 用户读取单条工单详情（自动清零 `user_unread_count`，严格隐藏 `internal_note`）。 */
export async function getUserSupportTicketDetail(input: {
  userId: string;
  ticketId: string;
  db?: DbRoot;
}): Promise<SupportTicketDetail> {
  const db = input.db ?? getDb();
  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, input.ticketId))
    .limit(1);
  if (!ticket || ticket.user_id !== input.userId) {
    throw new NotFoundError("工单不存在");
  }

  let current = ticket;
  if (ticket.user_unread_count > 0) {
    const [cleared] = await db
      .update(supportTickets)
      .set({ user_unread_count: 0 })
      .where(eq(supportTickets.id, ticket.id))
      .returning();
    if (cleared) current = cleared;
  }

  const msgs = await db
    .select()
    .from(supportMessages)
    .where(
      and(
        eq(supportMessages.ticket_id, ticket.id),
        eq(supportMessages.visibility, "public"),
      ),
    )
    .orderBy(asc(supportMessages.created_at));

  const usernames = await loadUsernames(db, [
    current.user_id,
    current.assigned_admin_id,
    ...msgs.map((m) => m.sender_id),
  ]);

  return {
    ...toTicketSummary(current, usernames),
    context_snapshot: current.context_snapshot ?? {},
    messages: msgs.map((m) => toMessageView(m, usernames)),
  };
}

/** 用户主动关闭自己的会话/工单。 */
export async function closeUserSupportTicket(input: {
  userId: string;
  ticketId: string;
  db?: DbRoot;
}): Promise<SupportTicketSummary> {
  const db = input.db ?? getDb();
  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, input.ticketId))
    .limit(1);
  if (!ticket || ticket.user_id !== input.userId) {
    throw new NotFoundError("工单不存在");
  }
  if (ticket.status === "closed") return toTicketSummary(ticket);
  const now = nowIso();
  const [updated] = await db
    .update(supportTickets)
    .set({
      status: "closed",
      resolved_at: ticket.resolved_at ?? now,
      user_unread_count: 0,
      updated_at: now,
    })
    .where(eq(supportTickets.id, ticket.id))
    .returning();
  return toTicketSummary(updated ?? ticket);
}

/** 用户提交对某条 AI 回复的有用/无用评价（幂等更新）。 */
export async function submitSupportMessageFeedback(input: {
  userId: string;
  messageId: string;
  rating: unknown;
  reason?: unknown;
  db?: DbRoot;
}): Promise<{
  id: string;
  rating: "helpful" | "unhelpful";
  offer_escalation: boolean;
}> {
  const db = input.db ?? getDb();
  const rating = parseFeedbackRating(input.rating);
  const reason = typeof input.reason === "string" && input.reason.trim()
    ? input.reason.trim().slice(0, 500)
    : null;

  const [msg] = await db
    .select()
    .from(supportMessages)
    .where(eq(supportMessages.id, input.messageId))
    .limit(1);
  if (!msg || msg.visibility !== "public") {
    throw new NotFoundError("消息不存在");
  }

  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, msg.ticket_id))
    .limit(1);
  if (!ticket || ticket.user_id !== input.userId) {
    throw new NotFoundError("消息不存在");
  }

  const [existing] = await db
    .select()
    .from(supportFeedback)
    .where(
      and(
        eq(supportFeedback.message_id, msg.id),
        eq(supportFeedback.user_id, input.userId),
      ),
    )
    .limit(1);

  if (existing) {
    await db
      .update(supportFeedback)
      .set({ rating, reason })
      .where(eq(supportFeedback.id, existing.id));
    return {
      id: existing.id,
      rating,
      offer_escalation: rating === "unhelpful" &&
        ticket.status === "ai_handling",
    };
  }

  const id = crypto.randomUUID();
  await db.insert(supportFeedback).values({
    id,
    ticket_id: ticket.id,
    message_id: msg.id,
    user_id: input.userId,
    rating,
    reason,
    created_at: nowIso(),
  });
  return {
    id,
    rating,
    offer_escalation: rating === "unhelpful" && ticket.status === "ai_handling",
  };
}

// ── 管理员收件箱服务（全站 & 域级）────────────────────────────

export async function listAdminSupportTickets(input: {
  domainId?: string;
  status?: string;
  category?: string;
  priority?: string;
  assignedAdminId?: string;
  includeAiHandling?: boolean;
  q?: string;
  page: number;
  perPage: number;
  db?: DbRoot;
}): Promise<{ items: SupportTicketSummary[]; total: number }> {
  const db = input.db ?? getDb();
  const conditions = [];
  if (input.domainId) {
    conditions.push(eq(supportTickets.domain_id, input.domainId));
  }
  if (input.status) {
    conditions.push(
      eq(supportTickets.status, parseSupportStatus(input.status)),
    );
  }
  if (input.category) {
    conditions.push(
      eq(supportTickets.category, parseSupportCategory(input.category)),
    );
  }
  if (input.priority) {
    conditions.push(
      eq(supportTickets.priority, parseSupportPriority(input.priority)),
    );
  }
  if (input.assignedAdminId) {
    conditions.push(
      eq(supportTickets.assigned_admin_id, input.assignedAdminId),
    );
  }

  const rows = await db
    .select()
    .from(supportTickets)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(supportTickets.updated_at));

  const keyword = input.q?.trim().toLowerCase() ?? "";
  const filtered = rows.filter((row) => {
    if (
      !input.status && !input.includeAiHandling && row.status === "ai_handling"
    ) {
      return false;
    }
    // 域管理员不能处理全站封禁申诉单（全站封禁属平台级权限）。
    if (input.domainId && row.category === "ban_appeal") {
      return false;
    }
    if (!keyword) return true;
    return (
      row.ticket_no.toLowerCase().includes(keyword) ||
      row.subject.toLowerCase().includes(keyword) ||
      (row.ai_summary?.toLowerCase().includes(keyword) ?? false)
    );
  });

  const offset = (input.page - 1) * input.perPage;
  const pageRows = filtered.slice(offset, offset + input.perPage);
  const usernames = await loadUsernames(
    db,
    pageRows.flatMap((r) => [r.user_id, r.assigned_admin_id]),
  );

  return {
    items: pageRows.map((r) => toTicketSummary(r, usernames)),
    total: filtered.length,
  };
}

export async function getAdminSupportTicketDetail(input: {
  ticketId: string;
  domainId?: string;
  db?: DbRoot;
}): Promise<SupportTicketDetail> {
  const db = input.db ?? getDb();
  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, input.ticketId))
    .limit(1);
  if (!ticket) throw new NotFoundError("工单不存在");
  if (input.domainId && ticket.domain_id !== input.domainId) {
    throw new NotFoundError("工单不存在");
  }
  if (input.domainId && ticket.category === "ban_appeal") {
    throw new ForbiddenError("全站封禁申诉仅平台管理员可查看");
  }

  let current = ticket;
  if (ticket.admin_unread_count > 0) {
    const [cleared] = await db
      .update(supportTickets)
      .set({ admin_unread_count: 0 })
      .where(eq(supportTickets.id, ticket.id))
      .returning();
    if (cleared) current = cleared;
  }

  const msgs = await db
    .select()
    .from(supportMessages)
    .where(eq(supportMessages.ticket_id, ticket.id))
    .orderBy(asc(supportMessages.created_at));

  const usernames = await loadUsernames(db, [
    current.user_id,
    current.assigned_admin_id,
    ...msgs.map((m) => m.sender_id),
  ]);

  return {
    ...toTicketSummary(current, usernames),
    context_snapshot: current.context_snapshot ?? {},
    messages: msgs.map((m) => toMessageView(m, usernames)),
  };
}

/** 管理员回复工单（支持 `public` 公开回复或 `internal_note` 内部备注）。 */
export async function replySupportTicketAsAdmin(input: {
  adminId: string;
  ticketId: string;
  content: unknown;
  visibility?: unknown;
  nextStatus?: unknown;
  ipAddress: string;
  domainId?: string;
  db?: DbRoot;
}): Promise<{ ticket: SupportTicketSummary; message: SupportMessageView }> {
  const db = input.db ?? getDb();
  const content = normalizeTextField(input.content, "回复内容", 1, 4000);
  const visibility = parseMessageVisibility(input.visibility);

  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, input.ticketId))
    .limit(1);
  if (!ticket) throw new NotFoundError("工单不存在");
  if (input.domainId && ticket.domain_id !== input.domainId) {
    throw new NotFoundError("工单不存在");
  }
  if (input.domainId && ticket.category === "ban_appeal") {
    throw new ForbiddenError("全站封禁申诉仅平台管理员可处理");
  }

  const now = nowIso();
  const [msg] = await db
    .insert(supportMessages)
    .values({
      id: crypto.randomUUID(),
      ticket_id: ticket.id,
      sender_type: "admin",
      sender_id: input.adminId,
      visibility,
      content,
      citations: [],
      suggested_actions: [],
      created_at: now,
    })
    .returning();

  let targetStatus = ticket.status as SupportTicketStatus;
  if (
    input.nextStatus !== undefined && input.nextStatus !== null &&
    input.nextStatus !== ""
  ) {
    targetStatus = parseSupportStatus(input.nextStatus);
  } else if (
    visibility === "public" &&
    (ticket.status === "ai_handling" || ticket.status === "open" ||
      ticket.status === "in_progress")
  ) {
    targetStatus = "waiting_user";
  }

  const [updated] = await db
    .update(supportTickets)
    .set({
      status: targetStatus,
      assigned_admin_id: ticket.assigned_admin_id ?? input.adminId,
      user_unread_count: visibility === "public"
        ? ticket.user_unread_count + 1
        : ticket.user_unread_count,
      admin_unread_count: 0,
      resolved_at: targetStatus === "resolved" || targetStatus === "closed"
        ? (ticket.resolved_at ?? now)
        : null,
      updated_at: now,
    })
    .where(eq(supportTickets.id, ticket.id))
    .returning();

  if (visibility === "public" && ticket.user_id) {
    await createNotification(
      ticket.user_id,
      input.adminId,
      "reply",
      null,
      null,
      {
        kind: "support_reply",
        ticket_id: ticket.id,
        ticket_no: ticket.ticket_no,
        subject: ticket.subject,
        preview: content.slice(0, 120),
      },
      undefined,
      ticket.domain_id,
    ).catch(() => undefined);
  }

  await recordAudit(
    userActorFromAuthenticatedId(input.adminId),
    { ipAddress: input.ipAddress },
    "support.ticket_reply",
    {
      action: "support.ticket_reply",
      ticket_no: ticket.ticket_no,
      visibility,
      status: targetStatus,
    },
    { type: "support_ticket", id: ticket.id },
  );

  const usernames = await loadUsernames(db, [
    ticket.user_id,
    updated?.assigned_admin_id ?? input.adminId,
    input.adminId,
  ]);
  return {
    ticket: toTicketSummary(updated ?? ticket, usernames),
    message: toMessageView(msg!, usernames),
  };
}

/** 管理员更新工单状态、优先级、分类或指派人。 */
export async function updateSupportTicketAsAdmin(input: {
  adminId: string;
  ticketId: string;
  status?: unknown;
  priority?: unknown;
  category?: unknown;
  assignedAdminId?: unknown;
  ipAddress: string;
  domainId?: string;
  db?: DbRoot;
}): Promise<SupportTicketSummary> {
  const db = input.db ?? getDb();
  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, input.ticketId))
    .limit(1);
  if (!ticket) throw new NotFoundError("工单不存在");
  if (input.domainId && ticket.domain_id !== input.domainId) {
    throw new NotFoundError("工单不存在");
  }
  if (input.domainId && ticket.category === "ban_appeal") {
    throw new ForbiddenError("全站封禁申诉仅平台管理员可管理");
  }

  const now = nowIso();
  const patch: Partial<typeof supportTickets.$inferInsert> = {
    updated_at: now,
  };
  if (input.status !== undefined) {
    const nextStatus = parseSupportStatus(input.status);
    patch.status = nextStatus;
    if (nextStatus === "resolved" || nextStatus === "closed") {
      patch.resolved_at = ticket.resolved_at ?? now;
    } else {
      patch.resolved_at = null;
    }
  }
  if (input.priority !== undefined) {
    patch.priority = parseSupportPriority(input.priority);
  }
  if (input.category !== undefined) {
    const nextCat = parseSupportCategory(input.category);
    if (input.domainId && nextCat === "ban_appeal") {
      throw new ForbiddenError("域管理员不可将工单设为全站封禁申诉");
    }
    patch.category = nextCat;
  }
  if (input.assignedAdminId !== undefined) {
    if (input.assignedAdminId === null || input.assignedAdminId === "") {
      patch.assigned_admin_id = null;
    } else if (typeof input.assignedAdminId === "string") {
      patch.assigned_admin_id = input.assignedAdminId;
    } else {
      throw new BadRequestError("assigned_admin_id 必须是字符串或 null");
    }
  }

  const [updated] = await db
    .update(supportTickets)
    .set(patch)
    .where(eq(supportTickets.id, ticket.id))
    .returning();

  await recordAudit(
    userActorFromAuthenticatedId(input.adminId),
    { ipAddress: input.ipAddress },
    "support.ticket_update",
    {
      action: "support.ticket_update",
      ticket_no: ticket.ticket_no,
      changes: patch,
    },
    { type: "support_ticket", id: ticket.id },
  );

  const usernames = await loadUsernames(db, [
    ticket.user_id,
    (updated ?? ticket).assigned_admin_id,
  ]);
  return toTicketSummary(updated ?? ticket, usernames);
}
