/**
 * AI 客服与人工工单 HTTP 路由（挂载于 `/api/v1`）。
 *
 * 用户侧：
 * - `GET  /support/config`
 * - `GET  /support/kb/search`
 * - `POST /support/conversations`
 * - `POST /support/conversations/:id/messages`
 * - `POST /support/conversations/:id/escalate`
 * - `GET  /support/tickets`
 * - `GET  /support/tickets/:id`
 * - `POST /support/tickets/:id/close`
 * - `POST /support/messages/:id/feedback`
 *
 * 全站管理员：
 * - `GET  /admin/support/tickets` / `GET /admin/support/tickets/:id`
 * - `POST /admin/support/tickets/:id/replies` / `PATCH /admin/support/tickets/:id`
 * - `GET|POST /admin/support/kb` / `PATCH|DELETE /admin/support/kb/:id`
 * - `POST /admin/support/kb/sync-docs`
 * - `GET  /admin/support/usage`
 *
 * 域管理员：
 * - `GET  /domains/:slug/support/tickets` / `GET /domains/:slug/support/tickets/:id`
 * - `POST /domains/:slug/support/tickets/:id/replies` / `PATCH /domains/:slug/support/tickets/:id`
 * - `GET|POST /domains/:slug/support/kb` / `PATCH|DELETE /domains/:slug/support/kb/:id`
 */
import { Hono } from "hono";
import {
  assertWorkspacePermission,
  authMiddleware,
  DEFAULT_DOMAIN_ID,
  loadWorkspace,
  optionalAuthMiddleware,
} from "../../modules/access/index.ts";
import { isUserAdmin } from "../../modules/access/contracts/cross-module/identity_services_security_permissions.ts";
import { enforceRateLimit, getClientIp } from "../../modules/platform/index.ts";
import { userActorFromAuthenticatedId } from "../../shared/access/actor.ts";
import {
  AppError,
  BadRequestError,
  ForbiddenError,
  UnauthorizedError,
} from "../../shared/base/errors.ts";
import type { AuthEnv } from "../../shared/http/hono-env.ts";
import { parsePagination } from "../../shared/http/pagination.ts";
import { parseJsonBody } from "../../shared/http/request.ts";
import { verifySupportAppealToken } from "../../shared/security/appeal-token.ts";
import { isActorSilencedByRunningContest } from "../contest-community-silence/index.ts";
import { executeSupportMessageAction } from "./actions.ts";
import { isSupportEnabled, readSupportAiUsage } from "./ai.ts";
import {
  postBanAppealMessage,
  readCurrentBanAppeal,
  submitBanAppealTicket,
} from "./appeal.ts";
import {
  collectUserReadOnlyDiagnostics,
  listUserSupportTeams,
} from "./diagnostics.ts";
import {
  createCustomFaqArticle,
  deleteKbArticle,
  listKbArticles,
  searchSupportKb,
  syncBundledDocsToKb,
  updateKbArticle,
} from "./kb.ts";
import {
  closeUserSupportTicket,
  createSupportConversation,
  escalateSupportConversation,
  generateSupportTicketNo,
  getAdminSupportTicketDetail,
  getUserSupportTicketDetail,
  listAdminSupportTickets,
  listUserSupportTickets,
  postUserSupportMessage,
  readSupportConfig,
  replySupportTicketAsAdmin,
  submitSupportMessageFeedback,
  updateSupportTicketAsAdmin,
} from "./service.ts";

export const supportRouter = new Hono<AuthEnv>();

/** 每用户每分钟最多发送 6 条客服消息，防止刷爆 AI 额度。 */
const SUPPORT_CHAT_RATE_LIMIT = { windowSec: 60, max: 6 };
/** 每用户每 10 分钟最多新建 10 个会话或升级操作。 */
const SUPPORT_WRITE_RATE_LIMIT = { windowSec: 600, max: 10 };
/** 封禁申诉受限通道严格频控：每 10 分钟 8 次。 */
const SUPPORT_APPEAL_RATE_LIMIT = { windowSec: 600, max: 8 };

async function requireAppealToken(
  c: { req: { header(name: string): string | undefined } },
): Promise<{ userId: string; banId: string }> {
  const token = c.req.header("X-Support-Appeal-Token")?.trim();
  if (!token) {
    throw new UnauthorizedError("缺少封禁申诉凭证", "APPEAL_TOKEN_REQUIRED");
  }
  const payload = await verifySupportAppealToken(token);
  if (!payload) {
    throw new UnauthorizedError(
      "封禁申诉凭证无效或已过期，请重新尝试登录获取",
      "APPEAL_TOKEN_INVALID",
    );
  }
  return { userId: payload.sub, banId: payload.ban_id };
}

class SupportDisabledError extends AppError {
  constructor() {
    super("客服与工单功能已关闭", 404, "SUPPORT_DISABLED");
    this.name = "SupportDisabledError";
  }
}

function assertSupportEnabled(): void {
  if (!isSupportEnabled()) {
    throw new SupportDisabledError();
  }
}

function requireParam(
  c: { req: { param(name: string): string | undefined } },
  name: string,
): string {
  const value = c.req.param(name);
  if (!value) {
    throw new BadRequestError(`缺少路径参数 ${name}`);
  }
  return value;
}

function requirePlatformAdmin(userId: string | undefined): Promise<string> {
  if (!userId) throw new UnauthorizedError("未登录");
  return isUserAdmin(userId).then((ok) => {
    if (!ok) throw new ForbiddenError("需要平台管理员权限");
    return userId;
  });
}

async function resolveOptionalDomainId(
  slug: string | undefined,
  userId?: string,
): Promise<string> {
  if (!slug || !slug.trim()) return DEFAULT_DOMAIN_ID;
  const actor = userId
    ? userActorFromAuthenticatedId(userId)
    : { kind: "guest" as const };
  const workspace = await loadWorkspace(slug.trim(), actor);
  return workspace.domain.id;
}

async function requireDomainSupportAdmin(
  slug: string,
  userId: string | undefined,
): Promise<{ adminId: string; domainId: string }> {
  if (!userId) throw new UnauthorizedError("未登录");
  const workspace = await loadWorkspace(
    slug,
    userActorFromAuthenticatedId(userId),
  );
  assertWorkspacePermission(workspace.context, "domain:settings");
  return { adminId: userId, domainId: workspace.domain.id };
}

// ── 用户侧接口 ───────────────────────────────────────────────

supportRouter.get("/support/config", optionalAuthMiddleware, async (c) => {
  const userId = c.var.userId as string | undefined;
  const domainId = await resolveOptionalDomainId(
    c.req.query("domain"),
    userId,
  );
  const data = await readSupportConfig({ userId, domainId });
  return c.json({ data });
});

supportRouter.get("/support/kb/search", authMiddleware, async (c) => {
  assertSupportEnabled();
  const userId = c.var.userId as string;
  const domainId = await resolveOptionalDomainId(
    c.req.query("domain"),
    userId,
  );
  const q = c.req.query("q") ?? "";
  const limitRaw = Number(c.req.query("limit") ?? 5);
  const limit = Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 5;
  const items = await searchSupportKb(q, { domainId, limit });
  return c.json({
    data: items.map((item) => ({
      id: item.id,
      title: item.title,
      doc_url: item.doc_url,
      excerpt: item.excerpt,
      source: item.source,
      audience: item.audience,
    })),
  });
});

supportRouter.post("/support/conversations", authMiddleware, async (c) => {
  assertSupportEnabled();
  const userId = c.var.userId as string;
  const userRole = String(c.var.userRole ?? "user");
  await enforceRateLimit(`support-write:${userId}`, SUPPORT_WRITE_RATE_LIMIT);
  const body = await parseJsonBody<Record<string, unknown>>(c);
  const domainId = await resolveOptionalDomainId(
    typeof body.domain_slug === "string" ? body.domain_slug : undefined,
    userId,
  );
  const detail = await createSupportConversation({
    userId,
    userRole,
    domainId,
    pagePath: typeof body.page_path === "string" ? body.page_path : undefined,
    category: body.category,
    priority: body.priority,
    subject: body.subject,
    initialMessage: body.message ?? body.initial_message,
    directToHuman: body.direct_to_human === true,
  });
  return c.json({ data: detail }, 201);
});

supportRouter.post(
  "/support/conversations/:id/messages",
  authMiddleware,
  async (c) => {
    assertSupportEnabled();
    const userId = c.var.userId as string;
    const userRole = String(c.var.userRole ?? "user");
    await enforceRateLimit(`support-chat:${userId}`, SUPPORT_CHAT_RATE_LIMIT);
    const body = await parseJsonBody<Record<string, unknown>>(c);
    const result = await postUserSupportMessage({
      userId,
      userRole,
      ticketId: requireParam(c, "id"),
      content: body.content ?? body.message,
    });
    return c.json({ data: result });
  },
);

supportRouter.get("/support/teams", authMiddleware, async (c) => {
  assertSupportEnabled();
  const userId = c.var.userId as string;
  const teams = await listUserSupportTeams(userId);
  return c.json({ data: teams });
});

supportRouter.get("/support/diagnostics", authMiddleware, async (c) => {
  assertSupportEnabled();
  const userId = c.var.userId as string;
  const domainId = await resolveOptionalDomainId(
    c.req.query("domain"),
    userId,
  );
  const contestRestricted = await isActorSilencedByRunningContest(
    domainId,
    undefined,
    userId,
  ).catch(() => false);
  const diagnostics = await collectUserReadOnlyDiagnostics({
    userId,
    contestRestricted,
  });
  return c.json({ data: diagnostics });
});

supportRouter.post(
  "/support/conversations/:id/actions/execute",
  authMiddleware,
  async (c) => {
    assertSupportEnabled();
    const userId = c.var.userId as string;
    await enforceRateLimit(`support-write:${userId}`, SUPPORT_WRITE_RATE_LIMIT);
    const body = await parseJsonBody<Record<string, unknown>>(c);
    const messageId = typeof body.message_id === "string"
      ? body.message_id
      : "";
    const actionId = typeof body.action_id === "string" ? body.action_id : "";
    if (!messageId || !actionId) {
      throw new BadRequestError("缺少 message_id 或 action_id");
    }
    const ticketId = requireParam(c, "id");
    const result = await executeSupportMessageAction({
      userId,
      ticketId,
      messageId,
      actionId,
      confirmed: body.confirmed === true,
      generateTicketNo: generateSupportTicketNo,
    });
    const detail = await getUserSupportTicketDetail({ userId, ticketId });
    return c.json({ data: { result, ticket: detail } });
  },
);

supportRouter.post(
  "/support/conversations/:id/escalate",
  authMiddleware,
  async (c) => {
    assertSupportEnabled();
    const userId = c.var.userId as string;
    await enforceRateLimit(`support-write:${userId}`, SUPPORT_WRITE_RATE_LIMIT);
    const body = await parseJsonBody<Record<string, unknown>>(c).catch(
      () => ({} as Record<string, unknown>),
    );
    const targetScope = body.target_scope === "platform" ||
        body.target_scope === "team"
      ? body.target_scope
      : undefined;
    const detail = await escalateSupportConversation({
      userId,
      ticketId: requireParam(c, "id"),
      category: body.category,
      priority: body.priority,
      reason: body.reason,
      targetScope,
      targetDomainSlug: typeof body.target_domain_slug === "string"
        ? body.target_domain_slug
        : undefined,
    });
    return c.json({ data: detail });
  },
);

// ── 封禁账号安全申诉受限通道（单用途 X-Support-Appeal-Token）──

supportRouter.get("/support/appeal/current", async (c) => {
  assertSupportEnabled();
  const { userId, banId } = await requireAppealToken(c);
  const data = await readCurrentBanAppeal({ userId, banId });
  return c.json({ data });
});

supportRouter.post("/support/appeal/messages", async (c) => {
  assertSupportEnabled();
  const { userId, banId } = await requireAppealToken(c);
  await enforceRateLimit(
    `support-appeal:${userId}:${getClientIp(c)}`,
    SUPPORT_APPEAL_RATE_LIMIT,
  );
  const body = await parseJsonBody<Record<string, unknown>>(c);
  const data = await postBanAppealMessage({
    userId,
    banId,
    content: body.content ?? body.message,
  });
  return c.json({ data });
});

supportRouter.post("/support/appeal/submit", async (c) => {
  assertSupportEnabled();
  const { userId, banId } = await requireAppealToken(c);
  await enforceRateLimit(
    `support-appeal:${userId}:${getClientIp(c)}`,
    SUPPORT_APPEAL_RATE_LIMIT,
  );
  const body = await parseJsonBody<Record<string, unknown>>(c).catch(
    () => ({} as Record<string, unknown>),
  );
  const data = await submitBanAppealTicket({
    userId,
    banId,
    reason: body.reason,
  });
  return c.json({ data }, 201);
});

supportRouter.get("/support/tickets", authMiddleware, async (c) => {
  assertSupportEnabled();
  const userId = c.var.userId as string;
  const { page, perPage } = parsePagination(c);
  const result = await listUserSupportTickets({
    userId,
    status: c.req.query("status") || undefined,
    page,
    perPage,
  });
  return c.json({
    data: result.items,
    pagination: { page, per_page: perPage, total: result.total },
  });
});

supportRouter.get("/support/tickets/:id", authMiddleware, async (c) => {
  assertSupportEnabled();
  const userId = c.var.userId as string;
  const detail = await getUserSupportTicketDetail({
    userId,
    ticketId: requireParam(c, "id"),
  });
  return c.json({ data: detail });
});

supportRouter.post("/support/tickets/:id/close", authMiddleware, async (c) => {
  assertSupportEnabled();
  const userId = c.var.userId as string;
  const ticket = await closeUserSupportTicket({
    userId,
    ticketId: requireParam(c, "id"),
  });
  return c.json({ data: ticket });
});

supportRouter.post(
  "/support/messages/:id/feedback",
  authMiddleware,
  async (c) => {
    assertSupportEnabled();
    const userId = c.var.userId as string;
    const body = await parseJsonBody<Record<string, unknown>>(c);
    const result = await submitSupportMessageFeedback({
      userId,
      messageId: requireParam(c, "id"),
      rating: body.rating,
      reason: body.reason,
    });
    return c.json({ data: result });
  },
);

// ── 全站管理员收件箱与知识库接口 ────────────────────────────

supportRouter.get("/admin/support/tickets", authMiddleware, async (c) => {
  await requirePlatformAdmin(c.var.userId as string | undefined);
  const { page, perPage } = parsePagination(c);
  const domainSlug = c.req.query("domain");
  const domainId = domainSlug
    ? await resolveOptionalDomainId(domainSlug, c.var.userId as string)
    : undefined;
  const result = await listAdminSupportTickets({
    domainId,
    status: c.req.query("status") || undefined,
    category: c.req.query("category") || undefined,
    priority: c.req.query("priority") || undefined,
    assignedAdminId: c.req.query("assigned_admin_id") || undefined,
    includeAiHandling: c.req.query("include_ai") === "true",
    q: c.req.query("q") || undefined,
    page,
    perPage,
  });
  return c.json({
    data: result.items,
    pagination: { page, per_page: perPage, total: result.total },
  });
});

supportRouter.get("/admin/support/tickets/:id", authMiddleware, async (c) => {
  await requirePlatformAdmin(c.var.userId as string | undefined);
  const detail = await getAdminSupportTicketDetail({
    ticketId: requireParam(c, "id"),
  });
  return c.json({ data: detail });
});

supportRouter.post(
  "/admin/support/tickets/:id/replies",
  authMiddleware,
  async (c) => {
    const adminId = await requirePlatformAdmin(
      c.var.userId as string | undefined,
    );
    const body = await parseJsonBody<Record<string, unknown>>(c);
    const result = await replySupportTicketAsAdmin({
      adminId,
      ticketId: requireParam(c, "id"),
      content: body.content,
      visibility: body.visibility,
      nextStatus: body.status,
      ipAddress: getClientIp(c),
    });
    return c.json({ data: result }, 201);
  },
);

supportRouter.patch(
  "/admin/support/tickets/:id",
  authMiddleware,
  async (c) => {
    const adminId = await requirePlatformAdmin(
      c.var.userId as string | undefined,
    );
    const body = await parseJsonBody<Record<string, unknown>>(c);
    const ticket = await updateSupportTicketAsAdmin({
      adminId,
      ticketId: requireParam(c, "id"),
      status: body.status,
      priority: body.priority,
      category: body.category,
      assignedAdminId: body.assigned_admin_id,
      ipAddress: getClientIp(c),
    });
    return c.json({ data: ticket });
  },
);

supportRouter.get("/admin/support/usage", authMiddleware, async (c) => {
  await requirePlatformAdmin(c.var.userId as string | undefined);
  const data = await readSupportAiUsage();
  return c.json({ data });
});

supportRouter.get("/admin/support/kb", authMiddleware, async (c) => {
  await requirePlatformAdmin(c.var.userId as string | undefined);
  const { page, perPage } = parsePagination(c);
  const sourceParam = c.req.query("source");
  const source = sourceParam === "noj_docs" || sourceParam === "custom_faq"
    ? sourceParam
    : undefined;
  const result = await listKbArticles({
    source,
    q: c.req.query("q") || undefined,
    page,
    perPage,
  });
  return c.json({
    data: result.items,
    pagination: { page, per_page: perPage, total: result.total },
  });
});

supportRouter.post("/admin/support/kb", authMiddleware, async (c) => {
  const adminId = await requirePlatformAdmin(
    c.var.userId as string | undefined,
  );
  const body = await parseJsonBody<Record<string, unknown>>(c);
  const article = await createCustomFaqArticle({
    domainId: null,
    title: body.title as string,
    content: body.content as string,
    docUrl: body.doc_url as string | null | undefined,
    audience: body.audience,
    tags: body.tags,
    enabled: typeof body.enabled === "boolean" ? body.enabled : true,
    adminId,
    ipAddress: getClientIp(c),
  });
  return c.json({ data: article }, 201);
});

supportRouter.patch("/admin/support/kb/:id", authMiddleware, async (c) => {
  const adminId = await requirePlatformAdmin(
    c.var.userId as string | undefined,
  );
  const body = await parseJsonBody<Record<string, unknown>>(c);
  const article = await updateKbArticle({
    id: requireParam(c, "id"),
    title: body.title,
    content: body.content,
    docUrl: body.doc_url,
    audience: body.audience,
    tags: body.tags,
    enabled: body.enabled,
    adminId,
    ipAddress: getClientIp(c),
  });
  return c.json({ data: article });
});

supportRouter.delete("/admin/support/kb/:id", authMiddleware, async (c) => {
  const adminId = await requirePlatformAdmin(
    c.var.userId as string | undefined,
  );
  await deleteKbArticle({
    id: requireParam(c, "id"),
    adminId,
    ipAddress: getClientIp(c),
  });
  return c.body(null, 204);
});

supportRouter.post("/admin/support/kb/sync-docs", authMiddleware, async (c) => {
  const adminId = await requirePlatformAdmin(
    c.var.userId as string | undefined,
  );
  const summary = await syncBundledDocsToKb({
    adminId,
    ipAddress: getClientIp(c),
  });
  return c.json({ data: summary });
});

// ── 域管理员收件箱与本域自定义 FAQ 接口 ──────────────────────

supportRouter.get(
  "/domains/:slug/support/tickets",
  authMiddleware,
  async (c) => {
    const { domainId } = await requireDomainSupportAdmin(
      requireParam(c, "slug"),
      c.var.userId as string | undefined,
    );
    const { page, perPage } = parsePagination(c);
    const result = await listAdminSupportTickets({
      domainId,
      status: c.req.query("status") || undefined,
      category: c.req.query("category") || undefined,
      priority: c.req.query("priority") || undefined,
      assignedAdminId: c.req.query("assigned_admin_id") || undefined,
      includeAiHandling: c.req.query("include_ai") === "true",
      q: c.req.query("q") || undefined,
      page,
      perPage,
    });
    return c.json({
      data: result.items,
      pagination: { page, per_page: perPage, total: result.total },
    });
  },
);

supportRouter.get(
  "/domains/:slug/support/tickets/:id",
  authMiddleware,
  async (c) => {
    const { domainId } = await requireDomainSupportAdmin(
      requireParam(c, "slug"),
      c.var.userId as string | undefined,
    );
    const detail = await getAdminSupportTicketDetail({
      ticketId: requireParam(c, "id"),
      domainId,
    });
    return c.json({ data: detail });
  },
);

supportRouter.post(
  "/domains/:slug/support/tickets/:id/replies",
  authMiddleware,
  async (c) => {
    const { adminId, domainId } = await requireDomainSupportAdmin(
      requireParam(c, "slug"),
      c.var.userId as string | undefined,
    );
    const body = await parseJsonBody<Record<string, unknown>>(c);
    const result = await replySupportTicketAsAdmin({
      adminId,
      domainId,
      ticketId: requireParam(c, "id"),
      content: body.content,
      visibility: body.visibility,
      nextStatus: body.status,
      ipAddress: getClientIp(c),
    });
    return c.json({ data: result }, 201);
  },
);

supportRouter.patch(
  "/domains/:slug/support/tickets/:id",
  authMiddleware,
  async (c) => {
    const { adminId, domainId } = await requireDomainSupportAdmin(
      requireParam(c, "slug"),
      c.var.userId as string | undefined,
    );
    const body = await parseJsonBody<Record<string, unknown>>(c);
    const ticket = await updateSupportTicketAsAdmin({
      adminId,
      domainId,
      ticketId: requireParam(c, "id"),
      status: body.status,
      priority: body.priority,
      category: body.category,
      assignedAdminId: body.assigned_admin_id,
      ipAddress: getClientIp(c),
    });
    return c.json({ data: ticket });
  },
);

supportRouter.get("/domains/:slug/support/kb", authMiddleware, async (c) => {
  const { domainId } = await requireDomainSupportAdmin(
    requireParam(c, "slug"),
    c.var.userId as string | undefined,
  );
  const { page, perPage } = parsePagination(c);
  const result = await listKbArticles({
    domainId,
    source: "custom_faq",
    q: c.req.query("q") || undefined,
    page,
    perPage,
  });
  return c.json({
    data: result.items,
    pagination: { page, per_page: perPage, total: result.total },
  });
});

supportRouter.post("/domains/:slug/support/kb", authMiddleware, async (c) => {
  const { adminId, domainId } = await requireDomainSupportAdmin(
    requireParam(c, "slug"),
    c.var.userId as string | undefined,
  );
  const body = await parseJsonBody<Record<string, unknown>>(c);
  const article = await createCustomFaqArticle({
    domainId,
    title: body.title as string,
    content: body.content as string,
    docUrl: body.doc_url as string | null | undefined,
    audience: body.audience,
    tags: body.tags,
    enabled: typeof body.enabled === "boolean" ? body.enabled : true,
    adminId,
    ipAddress: getClientIp(c),
  });
  return c.json({ data: article }, 201);
});

supportRouter.patch(
  "/domains/:slug/support/kb/:id",
  authMiddleware,
  async (c) => {
    const { adminId, domainId } = await requireDomainSupportAdmin(
      requireParam(c, "slug"),
      c.var.userId as string | undefined,
    );
    const body = await parseJsonBody<Record<string, unknown>>(c);
    const article = await updateKbArticle({
      id: requireParam(c, "id"),
      domainId,
      title: body.title,
      content: body.content,
      docUrl: body.doc_url,
      audience: body.audience,
      tags: body.tags,
      enabled: body.enabled,
      adminId,
      ipAddress: getClientIp(c),
    });
    return c.json({ data: article });
  },
);

supportRouter.delete(
  "/domains/:slug/support/kb/:id",
  authMiddleware,
  async (c) => {
    const { adminId, domainId } = await requireDomainSupportAdmin(
      requireParam(c, "slug"),
      c.var.userId as string | undefined,
    );
    await deleteKbArticle({
      id: requireParam(c, "id"),
      domainId,
      adminId,
      ipAddress: getClientIp(c),
    });
    return c.body(null, 204);
  },
);
