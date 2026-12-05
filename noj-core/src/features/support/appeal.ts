/**
 * 封禁账号安全申诉服务（单用途 `support_appeal` Token 专用）。
 *
 * 严守 NOJ-007：
 * - 仅凭独立 audience 的短期申诉令牌访问；
 * - 严格校验 `ban_id` 归属该用户且仍处于活跃封禁；
 * - 针对同一条 `ban_id` 最多允许 1 条活跃申诉工单（防刷单）；
 * - AI 申诉咨询最多 5 轮，始终提供一键提交正式申诉单入口。
 */
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { nowIso } from "../../shared/base/dates.ts";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import { getDb } from "../../shared/db/connection.ts";
import type { DbRoot, Executor } from "../../shared/db/executor.ts";
import {
  supportMessages,
  supportTickets,
  userBans,
  users,
} from "../../shared/db/schema.ts";
import { DEFAULT_DOMAIN_ID } from "../../shared/workspace/types.ts";
import {
  buildDegradedReply,
  buildEscalationSummary,
  runSupportAiTurn,
} from "./ai.ts";
import { searchSupportKb } from "./kb.ts";
import { generateSupportTicketNo } from "./service.ts";
import {
  normalizeTextField,
  type SupportMessageView,
  type SupportTicketDetail,
} from "./types.ts";

export const MAX_APPEAL_AI_TURNS = 5;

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

async function loadVerifiedActiveBan(
  executor: Executor,
  userId: string,
  banId: string,
  options: { lockForUpdate?: boolean } = {},
) {
  const baseQuery = executor
    .select()
    .from(userBans)
    .where(
      and(
        eq(userBans.id, banId),
        eq(userBans.user_id, userId),
        isNull(userBans.unbanned_at),
      ),
    );
  const [ban] =
    await (options.lockForUpdate ? baseQuery.for("update") : baseQuery).limit(
      1,
    );
  if (!ban) {
    throw new ForbiddenError(
      "该封禁记录已解除或申诉凭证已失效",
      "APPEAL_EXPIRED",
    );
  }
  if (ban.banned_until && Date.parse(ban.banned_until) <= Date.now()) {
    throw new ForbiddenError(
      "该临时封禁已过期，请直接重新登录",
      "APPEAL_EXPIRED",
    );
  }
  const [user] = await executor
    .select({ id: users.id, username: users.username })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) throw new NotFoundError("账号不存在");
  return { ban, username: user.username };
}

/**
 * 查询该封禁记录下最新一条申诉单（含已关闭 `closed` 状态，确保被封禁用户仍能查看管理员最终回复与裁决）。
 */
async function loadLatestAppealTicket(
  executor: Executor,
  userId: string,
  banId: string,
): Promise<SupportTicketDetail | null> {
  const [ticket] = await executor
    .select()
    .from(supportTickets)
    .where(
      and(
        eq(supportTickets.user_id, userId),
        eq(supportTickets.linked_ban_id, banId),
      ),
    )
    .orderBy(desc(supportTickets.updated_at))
    .limit(1);
  if (!ticket) return null;

  const msgs = await executor
    .select()
    .from(supportMessages)
    .where(
      and(
        eq(supportMessages.ticket_id, ticket.id),
        eq(supportMessages.visibility, "public"),
      ),
    )
    .orderBy(asc(supportMessages.created_at));

  return {
    id: ticket.id,
    ticket_no: ticket.ticket_no,
    domain_id: ticket.domain_id,
    user_id: ticket.user_id,
    category: "ban_appeal",
    status: ticket.status as SupportTicketDetail["status"],
    priority: ticket.priority as SupportTicketDetail["priority"],
    subject: ticket.subject,
    ai_summary: ticket.ai_summary,
    linked_ban_id: ticket.linked_ban_id,
    assigned_admin_id: ticket.assigned_admin_id,
    ai_turn_count: ticket.ai_turn_count,
    user_unread_count: ticket.user_unread_count,
    admin_unread_count: ticket.admin_unread_count,
    escalated_at: ticket.escalated_at,
    resolved_at: ticket.resolved_at,
    created_at: ticket.created_at,
    updated_at: ticket.updated_at,
    context_snapshot: ticket.context_snapshot ?? {},
    messages: msgs.map((m): SupportMessageView => ({
      id: m.id,
      ticket_id: m.ticket_id,
      sender_type: m.sender_type as SupportMessageView["sender_type"],
      sender_id: m.sender_id,
      visibility: "public",
      content: m.content,
      citations: Array.isArray(m.citations) ? m.citations : [],
      suggested_actions: Array.isArray(m.suggested_actions)
        ? m.suggested_actions
        : [],
      llm_request_id: m.llm_request_id,
      created_at: m.created_at,
    })),
  };
}

/** 读取被封禁账号当前的封禁信息与最新申诉会话/工单（含已关闭裁决结果）。 */
export async function readCurrentBanAppeal(input: {
  userId: string;
  banId: string;
  db?: DbRoot;
}): Promise<BanAppealStateView> {
  const db = input.db ?? getDb();
  const { ban, username } = await loadVerifiedActiveBan(
    db,
    input.userId,
    input.banId,
  );
  const ticket = await loadLatestAppealTicket(db, input.userId, input.banId);
  return {
    ban: {
      id: ban.id,
      reason: ban.reason,
      banned_until: ban.banned_until,
      banned_at: ban.banned_at,
      scope: ban.scope,
    },
    username,
    ticket,
    max_ai_turns: MAX_APPEAL_AI_TURNS,
  };
}

/** 在封禁申诉受限模式下发送消息（对 `user_bans` 行加 `FOR UPDATE` 串行建单，彻底杜绝并发重复建单）。 */
export async function postBanAppealMessage(input: {
  userId: string;
  banId: string;
  content: unknown;
  db?: DbRoot;
}): Promise<BanAppealStateView> {
  const db = input.db ?? getDb();
  const content = normalizeTextField(input.content, "申诉内容", 2, 3000);
  const now = nowIso();

  // 在短事务中锁住对应 `user_bans` 行，串行化检查/建单与用户消息写入（不把 LLM 网络调用放进事务锁）。
  const prepared = await db.transaction(async (tx) => {
    const { ban, username } = await loadVerifiedActiveBan(
      tx,
      input.userId,
      input.banId,
      { lockForUpdate: true },
    );
    const existing = await loadLatestAppealTicket(
      tx,
      input.userId,
      input.banId,
    );
    if (existing?.status === "closed") {
      throw new BadRequestError(
        "该封禁申诉已审结关闭，无法继续发送消息",
        "APPEAL_ALREADY_CLOSED",
      );
    }

    const contextSnapshot: Record<string, unknown> = {
      page_path: "/login",
      user_role: "banned_user",
      contest_restricted: false,
      ban_scope: ban.scope,
      ban_reason: ban.reason,
      banned_until: ban.banned_until,
      banned_at: ban.banned_at,
      captured_at: now,
    };

    let ticketId = existing?.id;
    let currentStatus = existing?.status ?? "ai_handling";
    let currentAiTurns = existing?.ai_turn_count ?? 0;

    if (!ticketId) {
      ticketId = crypto.randomUUID();
      await tx.insert(supportTickets).values({
        id: ticketId,
        ticket_no: generateSupportTicketNo(),
        domain_id: DEFAULT_DOMAIN_ID,
        user_id: input.userId,
        category: "ban_appeal",
        status: "ai_handling",
        priority: "high",
        subject: `账号封禁申诉 · ${username}`,
        ai_summary: null,
        context_snapshot: contextSnapshot,
        linked_ban_id: ban.id,
        ai_turn_count: 0,
        user_unread_count: 0,
        admin_unread_count: 0,
        created_at: now,
        updated_at: now,
      });
      currentStatus = "ai_handling";
      currentAiTurns = 0;
    }

    await tx.insert(supportMessages).values({
      id: crypto.randomUUID(),
      ticket_id: ticketId,
      sender_type: "user",
      sender_id: input.userId,
      visibility: "public",
      content,
      citations: [],
      suggested_actions: [],
      created_at: now,
    });

    if (currentStatus !== "ai_handling") {
      await tx
        .update(supportTickets)
        .set({
          status: currentStatus === "waiting_user" ? "open" : currentStatus,
          admin_unread_count: (existing?.admin_unread_count ?? 0) + 1,
          updated_at: now,
        })
        .where(eq(supportTickets.id, ticketId));
    }

    return {
      ticketId,
      currentStatus,
      currentAiTurns,
      contextSnapshot,
      history: existing?.messages ?? [],
    };
  });

  if (prepared.currentStatus === "ai_handling") {
    const kbHits = await searchSupportKb(`${content} 封禁 申诉`, {
      domainId: DEFAULT_DOMAIN_ID,
      limit: 4,
      db,
    });
    const aiDecision = prepared.currentAiTurns >= MAX_APPEAL_AI_TURNS
      ? buildDegradedReply({
        reason: "ai_turn_limit",
        kbHits,
        mode: "appeal",
      })
      : await runSupportAiTurn({
        mode: "appeal",
        kbHits,
        history: prepared.history,
        userMessage: content,
        contextSnapshot: prepared.contextSnapshot,
        domainId: DEFAULT_DOMAIN_ID,
      });

    const aiTime = nowIso();
    await db.insert(supportMessages).values({
      id: crypto.randomUUID(),
      ticket_id: prepared.ticketId,
      sender_type: "ai",
      sender_id: null,
      visibility: "public",
      content: aiDecision.reply_markdown,
      citations: aiDecision.citations,
      suggested_actions: aiDecision.suggested_actions,
      llm_request_id: aiDecision.llm_request_id,
      created_at: aiTime,
    });

    await db
      .update(supportTickets)
      .set({
        ai_turn_count: aiDecision.degraded_reason === null
          ? prepared.currentAiTurns + 1
          : prepared.currentAiTurns,
        updated_at: aiTime,
      })
      .where(eq(supportTickets.id, prepared.ticketId));
  }

  return await readCurrentBanAppeal({
    userId: input.userId,
    banId: input.banId,
    db,
  });
}

/** 正式提交封禁申诉单进入平台管理员收件箱（对 `user_bans` 行加 `FOR UPDATE` 串行防重复建单）。 */
export async function submitBanAppealTicket(input: {
  userId: string;
  banId: string;
  reason?: unknown;
  db?: DbRoot;
}): Promise<BanAppealStateView> {
  const db = input.db ?? getDb();
  const reasonText = typeof input.reason === "string" && input.reason.trim()
    ? normalizeTextField(input.reason, "申诉理由", 5, 3000)
    : undefined;

  await db.transaction(async (tx) => {
    const { ban, username } = await loadVerifiedActiveBan(
      tx,
      input.userId,
      input.banId,
      { lockForUpdate: true },
    );
    const existing = await loadLatestAppealTicket(
      tx,
      input.userId,
      input.banId,
    );
    if (existing?.status === "closed") {
      throw new BadRequestError(
        "该封禁申诉已审结关闭，不能针对同一封禁记录重复提交",
        "APPEAL_ALREADY_CLOSED",
      );
    }

    if (!existing && !reasonText) {
      throw new BadRequestError("请填写至少 5 个字的申诉理由");
    }

    const now = nowIso();
    const contextSnapshot: Record<string, unknown> = {
      page_path: "/login",
      user_role: "banned_user",
      contest_restricted: false,
      ban_scope: ban.scope,
      ban_reason: ban.reason,
      banned_until: ban.banned_until,
      banned_at: ban.banned_at,
      captured_at: now,
    };

    if (!existing) {
      const ticketId = crypto.randomUUID();
      const subject = `账号封禁申诉 · ${username}`;
      await tx.insert(supportTickets).values({
        id: ticketId,
        ticket_no: generateSupportTicketNo(),
        domain_id: DEFAULT_DOMAIN_ID,
        user_id: input.userId,
        category: "ban_appeal",
        status: "open",
        priority: "high",
        subject,
        ai_summary: buildEscalationSummary({
          subject,
          category: "ban_appeal",
          messages: [{ sender_type: "user", content: reasonText! }],
          reason: `关联封禁原因：${ban.reason || "未填写"}`,
        }),
        context_snapshot: contextSnapshot,
        linked_ban_id: ban.id,
        ai_turn_count: 0,
        user_unread_count: 0,
        admin_unread_count: 1,
        escalated_at: now,
        created_at: now,
        updated_at: now,
      });
      await tx.insert(supportMessages).values([
        {
          id: crypto.randomUUID(),
          ticket_id: ticketId,
          sender_type: "user",
          sender_id: input.userId,
          visibility: "public",
          content: reasonText!,
          citations: [],
          suggested_actions: [],
          created_at: now,
        },
        {
          id: crypto.randomUUID(),
          ticket_id: ticketId,
          sender_type: "system",
          sender_id: null,
          visibility: "public",
          content:
            "封禁申诉已正式提交，平台管理员将在后台工单收件箱中复核处理。",
          citations: [],
          suggested_actions: [],
          created_at: nowIso(),
        },
      ]);
    } else if (existing.status === "ai_handling") {
      const messagesForSummary = reasonText
        ? [...existing.messages, { sender_type: "user", content: reasonText }]
        : existing.messages;
      if (reasonText) {
        await tx.insert(supportMessages).values({
          id: crypto.randomUUID(),
          ticket_id: existing.id,
          sender_type: "user",
          sender_id: input.userId,
          visibility: "public",
          content: reasonText,
          citations: [],
          suggested_actions: [],
          created_at: now,
        });
      }
      await tx.insert(supportMessages).values({
        id: crypto.randomUUID(),
        ticket_id: existing.id,
        sender_type: "system",
        sender_id: null,
        visibility: "public",
        content: "封禁申诉已正式提交，平台管理员将在后台工单收件箱中复核处理。",
        citations: [],
        suggested_actions: [],
        created_at: nowIso(),
      });
      await tx
        .update(supportTickets)
        .set({
          status: "open",
          priority: "high",
          ai_summary: buildEscalationSummary({
            subject: existing.subject,
            category: "ban_appeal",
            messages: messagesForSummary,
            reason: `关联封禁原因：${ban.reason || "未填写"}`,
          }),
          escalated_at: now,
          admin_unread_count: existing.admin_unread_count + 1,
          updated_at: now,
        })
        .where(eq(supportTickets.id, existing.id));
    }
  });

  return await readCurrentBanAppeal({
    userId: input.userId,
    banId: input.banId,
    db,
  });
}
