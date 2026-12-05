/**
 * AI 客服代理动作规范化与确认式执行引擎（Human-in-the-Loop）。
 *
 * 核心安全原则：
 * 1. 所有可执行动作仅限「登录用户本人原本就拥有权限的操作」，服务端以 `userId` 身份执行；
 * 2. 敏感操作（发团队工单、修改简介、测试/删除 BYOK、批量标已读、关单）的 `requires_confirmation`
 *    与 `risk_level` 由服务端策略表硬编码强制覆盖，LLM 无法降级跳过确认；
 * 3. 执行前校验该动作确实存在于本会话归属用户的消息 `suggested_actions` 中，且尚未执行（防注入、防重放）；
 * 4. 保密竞赛静默期仅放行客服/工单类动作，拒绝非客服状态变更。
 */
import { eq } from "drizzle-orm";
import { nowIso } from "../../shared/base/dates.ts";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../shared/base/errors.ts";
import { userActorFromAuthenticatedId } from "../../shared/access/actor.ts";
import { getDb } from "../../shared/db/connection.ts";
import type { DbRoot } from "../../shared/db/executor.ts";
import {
  type SupportExecutableActionKind,
  supportMessages,
  type SupportSuggestedAction,
  supportTickets,
  users,
} from "../../shared/db/schema.ts";
import { loadWorkspace } from "../../modules/access/index.ts";
import { markNotificationsRead } from "../../modules/communication/index.ts";
import { removeByok, testByok } from "../byok/index.ts";
import { checkIn, getTodayCheckIn } from "../checkin/index.ts";
import { isActorSilencedByRunningContest } from "../contest-community-silence/index.ts";
import {
  buildEscalationSummary,
  normalizeTextField,
  parseSupportCategory,
  type SupportCategory,
} from "./types.ts";

export const SUPPORT_EXECUTABLE_ACTION_KINDS:
  readonly SupportExecutableActionKind[] = [
    "daily_checkin",
    "mark_notifications_read",
    "test_byok",
    "update_profile_bio",
    "delete_byok",
    "create_team_ticket",
    "close_ticket",
  ] as const;

export interface ActionPolicyMeta {
  requires_confirmation: boolean;
  risk_level: "normal" | "warning" | "danger";
  allowed_in_contest: boolean;
  default_label: string;
}

/** 服务端强制策略表：LLM 不可覆盖 `requires_confirmation` 或 `risk_level`。 */
export const SUPPORT_ACTION_POLICIES: Record<
  SupportExecutableActionKind,
  ActionPolicyMeta
> = {
  daily_checkin: {
    requires_confirmation: false,
    risk_level: "normal",
    allowed_in_contest: false,
    default_label: "立即完成今日签到",
  },
  mark_notifications_read: {
    requires_confirmation: true,
    risk_level: "normal",
    allowed_in_contest: false,
    default_label: "将全部站内通知标为已读",
  },
  test_byok: {
    requires_confirmation: true,
    risk_level: "warning",
    allowed_in_contest: false,
    default_label: "测试我的 BYOK 模型连通性",
  },
  update_profile_bio: {
    requires_confirmation: true,
    risk_level: "warning",
    allowed_in_contest: false,
    default_label: "更新我的个人简介",
  },
  delete_byok: {
    requires_confirmation: true,
    risk_level: "danger",
    allowed_in_contest: false,
    default_label: "删除我的 BYOK 配置（不可恢复）",
  },
  create_team_ticket: {
    requires_confirmation: true,
    risk_level: "warning",
    allowed_in_contest: true,
    default_label: "向团队发送工单",
  },
  close_ticket: {
    requires_confirmation: true,
    risk_level: "normal",
    allowed_in_contest: true,
    default_label: "关闭当前工单",
  },
};

/** 校验并规范化 AI 提议的代理动作；非法或竞赛期禁用则返回 null。 */
export function normalizeProposedAction(
  raw: unknown,
  options: {
    contestRestricted: boolean;
    allowedTeamSlugs?: readonly string[];
  },
): SupportSuggestedAction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = obj.action_kind;
  if (
    typeof kind !== "string" ||
    !(SUPPORT_EXECUTABLE_ACTION_KINDS as readonly string[]).includes(kind)
  ) {
    return null;
  }
  const actionKind = kind as SupportExecutableActionKind;
  const policy = SUPPORT_ACTION_POLICIES[actionKind];
  if (options.contestRestricted && !policy.allowed_in_contest) {
    return null;
  }

  const rawParams = obj.params && typeof obj.params === "object" &&
      !Array.isArray(obj.params)
    ? (obj.params as Record<string, unknown>)
    : {};
  const params: Record<string, unknown> = {};
  let description =
    typeof obj.description === "string" && obj.description.trim()
      ? obj.description.trim().slice(0, 240)
      : undefined;

  if (actionKind === "update_profile_bio") {
    const bio = typeof rawParams.bio === "string" ? rawParams.bio.trim() : "";
    if (!bio || bio.length > 500) return null;
    params.bio = bio;
    description ??= `将个人简介修改为：「${bio.slice(0, 80)}${
      bio.length > 80 ? "…" : ""
    }」`;
  } else if (actionKind === "create_team_ticket") {
    const slug = typeof rawParams.domain_slug === "string"
      ? rawParams.domain_slug.trim()
      : "";
    if (!slug) return null;
    if (
      options.allowedTeamSlugs &&
      !options.allowedTeamSlugs.includes(slug)
    ) {
      return null;
    }
    const subject = typeof rawParams.subject === "string"
      ? rawParams.subject.trim().slice(0, 120)
      : "";
    const content = typeof rawParams.content === "string"
      ? rawParams.content.trim().slice(0, 3000)
      : "";
    if (subject.length < 2 || content.length < 2) return null;
    let category: SupportCategory = "general";
    try {
      category = parseSupportCategory(rawParams.category, "general");
      if (category === "ban_appeal") category = "other";
    } catch {
      category = "general";
    }
    params.domain_slug = slug;
    params.subject = subject;
    params.content = content;
    params.category = category;
    description ??= `向团队（${slug}）发送工单「${subject}」`;
  } else if (actionKind === "delete_byok") {
    description ??=
      "永久删除你保存的个人 BYOK 模型地址与加密密钥，操作不可恢复。";
  } else if (actionKind === "test_byok") {
    description ??=
      "向你配置的上游模型发起一次 max_tokens=1 的连通性测试（费用由你的 API 账号承担）。";
  } else if (actionKind === "mark_notifications_read") {
    description ??= "将你的所有未读站内通知一次性标记为已读。";
  }

  const label = typeof obj.label === "string" && obj.label.trim().length > 0
    ? obj.label.trim().slice(0, 48)
    : policy.default_label;

  return {
    id: crypto.randomUUID(),
    type: "execute_action",
    label,
    action_kind: actionKind,
    description,
    requires_confirmation: policy.requires_confirmation,
    risk_level: policy.risk_level,
    params,
  };
}

export interface ExecuteActionResult {
  action_id: string;
  action_kind: SupportExecutableActionKind;
  summary: string;
  data?: Record<string, unknown>;
  system_message_id: string;
}

/** 抢占标记的崩溃恢复兜底时长（2 分钟）；仅防止进程异常退出后永久锁死。 */
const CLAIM_STALE_MS = 120_000;

/**
 * 纯逻辑原子抢占检查：动作不存在抛 NotFoundError；已完成或仍在有效抢占期内抛 ConflictError。
 * 成功时返回写入 `claiming_at` 后的新动作数组与目标动作。
 */
export function claimActionInList(
  actions: readonly SupportSuggestedAction[],
  actionId: string,
  now: string,
): {
  nextActions: SupportSuggestedAction[];
  actionIndex: number;
  action: SupportSuggestedAction;
} {
  const nextActions = [...actions];
  const actionIndex = nextActions.findIndex(
    (a) => a.type === "execute_action" && a.id === actionId,
  );
  if (actionIndex === -1) {
    throw new NotFoundError("未找到对应的可执行操作");
  }
  const action = nextActions[actionIndex]!;
  if (action.executed_at) {
    throw new ConflictError(
      "该操作已执行，请勿重复提交",
      "ACTION_ALREADY_EXECUTED",
    );
  }
  if (action.claiming_at) {
    const claimedMs = Date.parse(action.claiming_at);
    const nowMs = Date.parse(now);
    if (
      Number.isNaN(claimedMs) ||
      Number.isNaN(nowMs) ||
      nowMs - claimedMs < CLAIM_STALE_MS
    ) {
      throw new ConflictError(
        "该操作正在执行中，请勿重复提交",
        "ACTION_ALREADY_EXECUTED",
      );
    }
  }
  nextActions[actionIndex] = { ...action, claiming_at: now };
  return { nextActions, actionIndex, action };
}

/** 服务端受控执行 AI 提议的用户代理动作（先在行锁事务内原子抢占，再执行副作用）。 */
export async function executeSupportMessageAction(input: {
  userId: string;
  ticketId: string;
  messageId: string;
  actionId: string;
  confirmed: boolean;
  generateTicketNo: () => string;
  db?: DbRoot;
}): Promise<ExecuteActionResult> {
  const db = input.db ?? getDb();

  const [ticket] = await db
    .select()
    .from(supportTickets)
    .where(eq(supportTickets.id, input.ticketId))
    .limit(1);
  if (!ticket || ticket.user_id !== input.userId) {
    throw new NotFoundError("工单不存在");
  }

  const contestRestricted = await isActorSilencedByRunningContest(
    ticket.domain_id,
    db,
    input.userId,
  ).catch(() => false);

  // 第一阶段：在短事务中通过 `FOR UPDATE` 行锁原子校验并写入 `claiming_at`，彻底杜绝并发重放。
  const claimTime = nowIso();
  const claimed = await db.transaction(async (tx) => {
    const [lockedMsg] = await tx
      .select()
      .from(supportMessages)
      .where(eq(supportMessages.id, input.messageId))
      .for("update")
      .limit(1);
    if (
      !lockedMsg || lockedMsg.ticket_id !== ticket.id ||
      lockedMsg.visibility !== "public"
    ) {
      throw new NotFoundError("消息不存在");
    }

    const rawActions = Array.isArray(lockedMsg.suggested_actions)
      ? lockedMsg.suggested_actions
      : [];
    const { nextActions, action } = claimActionInList(
      rawActions,
      input.actionId,
      claimTime,
    );
    const kind = action.action_kind;
    if (!kind || !(kind in SUPPORT_ACTION_POLICIES)) {
      throw new BadRequestError("不支持的操作类型");
    }
    const policy = SUPPORT_ACTION_POLICIES[kind];
    if (policy.requires_confirmation && !input.confirmed) {
      throw new BadRequestError(
        "该操作属于敏感变更，需要你明确确认后才能执行",
        "CONFIRMATION_REQUIRED",
      );
    }
    if (contestRestricted && !policy.allowed_in_contest) {
      throw new ForbiddenError(
        "保密竞赛静默期仅允许执行工单类操作，当前操作暂不可用",
        "CONTEST_ACTION_RESTRICTED",
      );
    }

    await tx
      .update(supportMessages)
      .set({ suggested_actions: nextActions })
      .where(eq(supportMessages.id, lockedMsg.id));

    return { msgId: lockedMsg.id, action, kind };
  });

  const { msgId, action, kind } = claimed;
  let summary = "";
  let extraData: Record<string, unknown> | undefined;
  const params = action.params ?? {};

  try {
    switch (kind) {
      case "daily_checkin": {
        try {
          const result = await checkIn(input.userId);
          summary = `已为你完成今日签到！当前连续签到 ${result.streak} 天。`;
          extraData = {
            already_checked_in: false,
            streak: result.streak,
          };
        } catch (err) {
          if (err instanceof ConflictError) {
            const today = await getTodayCheckIn(input.userId).catch(() => null);
            const streak = today?.streak ?? 0;
            summary = `你今日已完成签到（当前连续 ${streak} 天）。`;
            extraData = { already_checked_in: true, streak };
          } else {
            throw err;
          }
        }
        break;
      }
      case "mark_notifications_read": {
        await markNotificationsRead(input.userId);
        summary = "已将你的全部站内通知标记为已读。";
        break;
      }
      case "test_byok": {
        const testRes = await testByok(input.userId);
        summary = testRes.status === "ok"
          ? "你的 BYOK 模型连通性测试通过！"
          : `BYOK 连通性测试失败：${
            testRes.message ?? testRes.code ?? "未知错误"
          }`;
        extraData = { ...testRes };
        break;
      }
      case "update_profile_bio": {
        const bio = normalizeTextField(params.bio, "个人简介", 1, 500);
        await db
          .update(users)
          .set({ bio, updated_at: nowIso() })
          .where(eq(users.id, input.userId));
        summary = `已更新你的个人简介为：「${bio.slice(0, 80)}${
          bio.length > 80 ? "…" : ""
        }」`;
        break;
      }
      case "delete_byok": {
        await removeByok(input.userId);
        summary = "已永久删除你的个人 BYOK 模型配置与密钥。";
        break;
      }
      case "create_team_ticket": {
        const slug = normalizeTextField(params.domain_slug, "团队标识", 2, 64);
        const subject = normalizeTextField(params.subject, "工单标题", 2, 120);
        const content = normalizeTextField(params.content, "工单内容", 2, 3000);
        const category = parseSupportCategory(params.category, "general");
        if (category === "ban_appeal") {
          throw new ForbiddenError("封禁申诉需提交给平台管理员，不可发往团队");
        }
        const workspace = await loadWorkspace(
          slug,
          userActorFromAuthenticatedId(input.userId),
        );
        const createdAt = nowIso();
        const newTicketId = crypto.randomUUID();
        const newTicketNo = input.generateTicketNo();
        await db.insert(supportTickets).values({
          id: newTicketId,
          ticket_no: newTicketNo,
          domain_id: workspace.domain.id,
          user_id: input.userId,
          category,
          status: "open",
          priority: "normal",
          subject,
          ai_summary: buildEscalationSummary({
            subject,
            category,
            messages: [{ sender_type: "user", content }],
            reason: `经 AI 客服确认转发至团队「${workspace.domain.name}」`,
          }),
          context_snapshot: {
            ...(ticket.context_snapshot ?? {}),
            routed_from_ticket_no: ticket.ticket_no,
            target_team_slug: workspace.domain.slug,
            target_team_name: workspace.domain.name,
          },
          ai_turn_count: 0,
          user_unread_count: 0,
          admin_unread_count: 1,
          escalated_at: createdAt,
          created_at: createdAt,
          updated_at: createdAt,
        });
        await db.insert(supportMessages).values([
          {
            id: crypto.randomUUID(),
            ticket_id: newTicketId,
            sender_type: "user",
            sender_id: input.userId,
            visibility: "public",
            content,
            citations: [],
            suggested_actions: [],
            created_at: createdAt,
          },
          {
            id: crypto.randomUUID(),
            ticket_id: newTicketId,
            sender_type: "system",
            sender_id: null,
            visibility: "public",
            content:
              `工单已由 AI 客服经用户确认转发至团队「${workspace.domain.name}」收件箱。`,
            citations: [],
            suggested_actions: [],
            created_at: nowIso(),
          },
        ]);
        summary =
          `已向团队「${workspace.domain.name}」发送工单（编号 ${newTicketNo}），团队管理员将在工单收件箱收到通知。`;
        extraData = {
          ticket_id: newTicketId,
          ticket_no: newTicketNo,
          team_name: workspace.domain.name,
          team_slug: workspace.domain.slug,
        };
        break;
      }
      case "close_ticket": {
        const now = nowIso();
        await db
          .update(supportTickets)
          .set({
            status: "closed",
            resolved_at: ticket.resolved_at ?? now,
            user_unread_count: 0,
            updated_at: now,
          })
          .where(eq(supportTickets.id, ticket.id));
        summary = "已为你关闭当前工单。";
        break;
      }
    }
  } catch (err) {
    // 副作用执行失败时释放抢占标记，允许用户在修复前置条件后重试。
    await db.transaction(async (tx) => {
      const [latest] = await tx
        .select({ suggested_actions: supportMessages.suggested_actions })
        .from(supportMessages)
        .where(eq(supportMessages.id, msgId))
        .for("update")
        .limit(1);
      if (!latest || !Array.isArray(latest.suggested_actions)) return;
      const released = latest.suggested_actions.map((item) => {
        if (item.id !== input.actionId) return item;
        const { claiming_at: _drop, ...rest } = item;
        return rest;
      });
      await tx
        .update(supportMessages)
        .set({ suggested_actions: released })
        .where(eq(supportMessages.id, msgId));
    }).catch(() => undefined);
    throw err;
  }

  // 第二阶段：在行锁事务内落库 `executed_at` + `execution_summary` 并追加系统审计消息。
  const executedAt = nowIso();
  const systemMessageId = crypto.randomUUID();
  await db.transaction(async (tx) => {
    const [latest] = await tx
      .select({ suggested_actions: supportMessages.suggested_actions })
      .from(supportMessages)
      .where(eq(supportMessages.id, msgId))
      .for("update")
      .limit(1);
    const finalized = (Array.isArray(latest?.suggested_actions)
      ? latest!.suggested_actions
      : []).map((item) => {
        if (item.id !== input.actionId) {
          return item;
        }
        const { claiming_at: _drop, ...rest } = item;
        return {
          ...rest,
          executed_at: executedAt,
          execution_summary: summary,
        };
      });
    await tx
      .update(supportMessages)
      .set({ suggested_actions: finalized })
      .where(eq(supportMessages.id, msgId));

    await tx.insert(supportMessages).values({
      id: systemMessageId,
      ticket_id: ticket.id,
      sender_type: "system",
      sender_id: null,
      visibility: "public",
      content: `【已执行操作：${action.label}】${summary}`,
      citations: [],
      suggested_actions: [],
      created_at: executedAt,
    });

    await tx
      .update(supportTickets)
      .set({ updated_at: executedAt })
      .where(eq(supportTickets.id, ticket.id));
  });

  return {
    action_id: input.actionId,
    action_kind: kind,
    summary,
    ...(extraData ? { data: extraData } : {}),
    system_message_id: systemMessageId,
  };
}
