/**
 * AI 客服与人工工单组合函数：统一经 `useApi()` 调用 `/api/v1/support/*` 与管理端接口，
 * 并通过 `useState` 在全站共享悬浮抽屉展开态、配置与未读计数。
 */
import type {
  BanAppealStateView,
  SupportAiUsageView,
  SupportCategory,
  SupportConfigView,
  SupportKbArticleView,
  SupportKbAudience,
  SupportKbSearchItem,
  SupportMessageView,
  SupportPriority,
  SupportTeamOption,
  SupportTicketDetail,
  SupportTicketStatus,
  SupportTicketSummary,
} from '~/utils/support';

export interface SupportPagination {
  page: number;
  per_page: number;
  total: number;
}

export function useSupport() {
  const { api } = useApi();

  const drawerOpen = useState<boolean>('support:drawer-open', () => false);
  const config = useState<SupportConfigView | null>('support:config', () => null);
  const disabled = useState<boolean>('support:disabled', () => false);

  function openDrawer() {
    drawerOpen.value = true;
  }

  function closeDrawer() {
    drawerOpen.value = false;
  }

  function toggleDrawer() {
    drawerOpen.value = !drawerOpen.value;
  }

  async function fetchConfig(domainSlug?: string): Promise<SupportConfigView | null> {
    try {
      const res = await api.get<{ data: SupportConfigView }>('/api/v1/support/config', {
        params: domainSlug ? { domain: domainSlug } : undefined,
        silent: true,
        redirectOnUnauthorized: false,
      });
      config.value = res.data;
      disabled.value = !res.data.enabled;
      return res.data;
    } catch {
      return config.value;
    }
  }

  async function searchKb(q: string, domainSlug?: string, limit = 5): Promise<SupportKbSearchItem[]> {
    const trimmed = q.trim();
    if (!trimmed) return [];
    const res = await api.get<{ data: SupportKbSearchItem[] }>('/api/v1/support/kb/search', {
      params: { q: trimmed, limit, ...(domainSlug ? { domain: domainSlug } : {}) },
      silent: true,
    });
    return res.data;
  }

  async function createConversation(payload: {
    message: string;
    page_path?: string;
    domain_slug?: string;
    category?: SupportCategory;
    priority?: SupportPriority;
    subject?: string;
    direct_to_human?: boolean;
  }): Promise<SupportTicketDetail> {
    const res = await api.post<{ data: SupportTicketDetail }>('/api/v1/support/conversations', payload);
    return res.data;
  }

  async function sendMessage(
    ticketId: string,
    content: string,
  ): Promise<{
    ticket: SupportTicketSummary;
    user_message: SupportMessageView;
    ai_message: SupportMessageView | null;
  }> {
    const res = await api.post<{
      data: {
        ticket: SupportTicketSummary;
        user_message: SupportMessageView;
        ai_message: SupportMessageView | null;
      };
    }>(`/api/v1/support/conversations/${encodeURIComponent(ticketId)}/messages`, { content });
    return res.data;
  }

  async function escalateConversation(
    ticketId: string,
    payload: {
      category?: SupportCategory;
      priority?: SupportPriority;
      reason?: string;
      target_scope?: 'platform' | 'team';
      target_domain_slug?: string;
    } = {},
  ): Promise<SupportTicketDetail> {
    const res = await api.post<{ data: SupportTicketDetail }>(
      `/api/v1/support/conversations/${encodeURIComponent(ticketId)}/escalate`,
      payload,
    );
    return res.data;
  }

  async function listMyTeams(): Promise<SupportTeamOption[]> {
    const res = await api.get<{ data: SupportTeamOption[] }>('/api/v1/support/teams', {
      silent: true,
    });
    return res.data;
  }

  async function executeAction(
    ticketId: string,
    payload: { message_id: string; action_id: string; confirmed: boolean },
  ): Promise<{
    result: { action_id: string; action_kind: string; summary: string; data?: Record<string, unknown> };
    ticket: SupportTicketDetail;
  }> {
    const res = await api.post<{
      data: {
        result: { action_id: string; action_kind: string; summary: string; data?: Record<string, unknown> };
        ticket: SupportTicketDetail;
      };
    }>(`/api/v1/support/conversations/${encodeURIComponent(ticketId)}/actions/execute`, payload);
    return res.data;
  }

  // ── 封禁账号单用途令牌申诉通道 ────────────────────────────────

  async function getBanAppeal(appealToken: string): Promise<BanAppealStateView> {
    const res = await api.get<{ data: BanAppealStateView }>('/api/v1/support/appeal/current', {
      headers: { 'X-Support-Appeal-Token': appealToken },
      redirectOnUnauthorized: false,
      silent: true,
    });
    return res.data;
  }

  async function sendBanAppealMessage(appealToken: string, content: string): Promise<BanAppealStateView> {
    const res = await api.post<{ data: BanAppealStateView }>(
      '/api/v1/support/appeal/messages',
      { content },
      {
        headers: { 'X-Support-Appeal-Token': appealToken },
        redirectOnUnauthorized: false,
      },
    );
    return res.data;
  }

  async function submitBanAppeal(appealToken: string, reason?: string): Promise<BanAppealStateView> {
    const res = await api.post<{ data: BanAppealStateView }>(
      '/api/v1/support/appeal/submit',
      { reason },
      {
        headers: { 'X-Support-Appeal-Token': appealToken },
        redirectOnUnauthorized: false,
      },
    );
    return res.data;
  }

  async function listMyTickets(params: {
    status?: SupportTicketStatus;
    page?: number;
    per_page?: number;
  } = {}): Promise<{ items: SupportTicketSummary[]; pagination: SupportPagination }> {
    const res = await api.get<{ data: SupportTicketSummary[]; pagination: SupportPagination }>(
      '/api/v1/support/tickets',
      { params, silent: true },
    );
    return { items: res.data, pagination: res.pagination };
  }

  async function getMyTicket(ticketId: string): Promise<SupportTicketDetail> {
    const res = await api.get<{ data: SupportTicketDetail }>(
      `/api/v1/support/tickets/${encodeURIComponent(ticketId)}`,
    );
    return res.data;
  }

  async function closeMyTicket(ticketId: string): Promise<SupportTicketSummary> {
    const res = await api.post<{ data: SupportTicketSummary }>(
      `/api/v1/support/tickets/${encodeURIComponent(ticketId)}/close`,
    );
    return res.data;
  }

  async function submitFeedback(
    messageId: string,
    rating: 'helpful' | 'unhelpful',
    reason?: string,
  ): Promise<{ id: string; rating: 'helpful' | 'unhelpful'; offer_escalation: boolean }> {
    const res = await api.post<{
      data: { id: string; rating: 'helpful' | 'unhelpful'; offer_escalation: boolean };
    }>(`/api/v1/support/messages/${encodeURIComponent(messageId)}/feedback`, { rating, reason });
    return res.data;
  }

  // ── 管理端收件箱 & 知识库接口（全站或指定域）──────────────────

  function adminBase(domainSlug?: string): string {
    return domainSlug ? `/api/v1/domains/${encodeURIComponent(domainSlug)}/support` : '/api/v1/admin/support';
  }

  async function listAdminTickets(
    params: {
      status?: string;
      category?: string;
      priority?: string;
      assigned_admin_id?: string;
      include_ai?: boolean;
      q?: string;
      page?: number;
      per_page?: number;
    } = {},
    domainSlug?: string,
  ): Promise<{ items: SupportTicketSummary[]; pagination: SupportPagination }> {
    const query: Record<string, string | number> = {};
    if (params.status) query.status = params.status;
    if (params.category) query.category = params.category;
    if (params.priority) query.priority = params.priority;
    if (params.assigned_admin_id) query.assigned_admin_id = params.assigned_admin_id;
    if (params.include_ai) query.include_ai = 'true';
    if (params.q?.trim()) query.q = params.q.trim();
    if (params.page) query.page = params.page;
    if (params.per_page) query.per_page = params.per_page;
    const res = await api.get<{ data: SupportTicketSummary[]; pagination: SupportPagination }>(
      `${adminBase(domainSlug)}/tickets`,
      { params: query },
    );
    return { items: res.data, pagination: res.pagination };
  }

  async function getAdminTicket(ticketId: string, domainSlug?: string): Promise<SupportTicketDetail> {
    const res = await api.get<{ data: SupportTicketDetail }>(
      `${adminBase(domainSlug)}/tickets/${encodeURIComponent(ticketId)}`,
    );
    return res.data;
  }

  async function replyAdminTicket(
    ticketId: string,
    payload: { content: string; visibility: 'public' | 'internal_note'; status?: SupportTicketStatus },
    domainSlug?: string,
  ): Promise<{ ticket: SupportTicketSummary; message: SupportMessageView }> {
    const res = await api.post<{
      data: { ticket: SupportTicketSummary; message: SupportMessageView };
    }>(`${adminBase(domainSlug)}/tickets/${encodeURIComponent(ticketId)}/replies`, payload);
    return res.data;
  }

  async function updateAdminTicket(
    ticketId: string,
    payload: {
      status?: SupportTicketStatus;
      priority?: SupportPriority;
      category?: SupportCategory;
      assigned_admin_id?: string | null;
    },
    domainSlug?: string,
  ): Promise<SupportTicketSummary> {
    const res = await api.patch<{ data: SupportTicketSummary }>(
      `${adminBase(domainSlug)}/tickets/${encodeURIComponent(ticketId)}`,
      payload,
    );
    return res.data;
  }

  async function getAdminUsage(): Promise<SupportAiUsageView> {
    const res = await api.get<{ data: SupportAiUsageView }>('/api/v1/admin/support/usage', {
      silent: true,
    });
    return res.data;
  }

  async function listKbArticles(
    params: { source?: string; q?: string; page?: number; per_page?: number } = {},
    domainSlug?: string,
  ): Promise<{ items: SupportKbArticleView[]; pagination: SupportPagination }> {
    const res = await api.get<{ data: SupportKbArticleView[]; pagination: SupportPagination }>(
      `${adminBase(domainSlug)}/kb`,
      { params },
    );
    return { items: res.data, pagination: res.pagination };
  }

  async function createKbArticle(
    payload: {
      title: string;
      content: string;
      doc_url?: string | null;
      audience?: SupportKbAudience;
      tags?: string[];
      enabled?: boolean;
    },
    domainSlug?: string,
  ): Promise<SupportKbArticleView> {
    const res = await api.post<{ data: SupportKbArticleView }>(`${adminBase(domainSlug)}/kb`, payload);
    return res.data;
  }

  async function updateKbArticle(
    id: string,
    payload: {
      title?: string;
      content?: string;
      doc_url?: string | null;
      audience?: SupportKbAudience;
      tags?: string[];
      enabled?: boolean;
    },
    domainSlug?: string,
  ): Promise<SupportKbArticleView> {
    const res = await api.patch<{ data: SupportKbArticleView }>(
      `${adminBase(domainSlug)}/kb/${encodeURIComponent(id)}`,
      payload,
    );
    return res.data;
  }

  async function deleteKbArticle(id: string, domainSlug?: string): Promise<void> {
    await api.delete(`${adminBase(domainSlug)}/kb/${encodeURIComponent(id)}`);
  }

  async function syncDocsKb(): Promise<{ upserted: number; disabled: number; total_bundle: number }> {
    const res = await api.post<{ data: { upserted: number; disabled: number; total_bundle: number } }>(
      '/api/v1/admin/support/kb/sync-docs',
    );
    return res.data;
  }

  return {
    drawerOpen,
    config,
    disabled,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    fetchConfig,
    searchKb,
    createConversation,
    sendMessage,
    escalateConversation,
    listMyTeams,
    executeAction,
    getBanAppeal,
    sendBanAppealMessage,
    submitBanAppeal,
    listMyTickets,
    getMyTicket,
    closeMyTicket,
    submitFeedback,
    listAdminTickets,
    getAdminTicket,
    replyAdminTicket,
    updateAdminTicket,
    getAdminUsage,
    listKbArticles,
    createKbArticle,
    updateKbArticle,
    deleteKbArticle,
    syncDocsKb,
  };
}
