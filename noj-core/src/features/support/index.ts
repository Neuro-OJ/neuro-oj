/**
 * AI 客服与人工工单功能切片对外出口（`defineFeature` 自声明）。
 *
 * 挂载用户侧 `/api/v1/support/*`、全站管理员 `/api/v1/admin/support/*`
 * 与域管理员 `/api/v1/domains/:slug/support/*` 路由。
 */
import { defineFeature } from "../../shared/feature.ts";
import { supportRouter } from "./routes.ts";

export const feature = defineFeature({
  name: "support",
  router: supportRouter,
});

export type {
  SupportCategory,
  SupportConfigView,
  SupportContestAiPolicy,
  SupportKbArticleView,
  SupportKbSearchHit,
  SupportMessageView,
  SupportPriority,
  SupportTicketDetail,
  SupportTicketStatus,
  SupportTicketSummary,
} from "./types.ts";
export {
  isSupportAiEnabled,
  isSupportEnabled,
  SUPPORT_MAX_AI_TURNS,
} from "./ai.ts";
