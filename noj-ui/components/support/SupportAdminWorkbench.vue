<script setup lang="ts">
import MarkdownRenderer from '~/components/shared/MarkdownRenderer.vue';
import { useToast } from '~/composables/useToast';
import { extractApiError } from '~/utils/server/apiError';
import {
  isSafeSupportDocUrl,
  SUPPORT_AUDIENCE_LABELS,
  SUPPORT_CATEGORY_LABELS,
  SUPPORT_PRIORITY_LABELS,
  SUPPORT_STATUS_LABELS,
  type SupportAiUsageView,
  type SupportCategory,
  supportCategoryColor,
  type SupportKbArticleView,
  type SupportKbAudience,
  type SupportPriority,
  supportPriorityColor,
  supportStatusColor,
  type SupportTicketDetail,
  type SupportTicketStatus,
  type SupportTicketSummary,
} from '~/utils/support';

const props = defineProps<{
  /** 缺省为全站管理员收件箱；传入域 slug 则限定为域级工单与本域 FAQ。 */
  domainSlug?: string;
}>();

const isPlatformScope = computed(() => !props.domainSlug);
const { user } = useAuth();
const { toast } = useToast();
const support = useSupport();

type WorkbenchTab = 'inbox' | 'kb';
const activeTab = ref<WorkbenchTab>('inbox');

// ── 平台 AI 用量概览 ─────────────────────────────────────────
const usage = ref<SupportAiUsageView | null>(null);

async function loadUsage() {
  if (!isPlatformScope.value) return;
  try {
    usage.value = await support.getAdminUsage();
  } catch {
    // 静默忽略网关未连时的展示探测
  }
}

// ── 工单收件箱状态 ───────────────────────────────────────────
const filterStatus = ref<string>('all');
const filterCategory = ref<string>('all');
const filterQuery = ref('');
const includeAi = ref(false);

const tickets = ref<SupportTicketSummary[]>([]);
const ticketsTotal = ref(0);
const ticketsPage = ref(1);
const ticketsPerPage = 30;
const ticketsTotalPages = computed(() => Math.max(1, Math.ceil(ticketsTotal.value / ticketsPerPage)));
const ticketsLoading = ref(false);

const selectedTicket = ref<SupportTicketDetail | null>(null);
const detailLoading = ref(false);

const replyContent = ref('');
const replyVisibility = ref<'public' | 'internal_note'>('public');
const replyNextStatus = ref<string>('auto');
const replying = ref(false);
const updatingTicket = ref(false);

const statusFilterOptions = [
  { label: '全部工单', value: 'all' },
  { label: '待处理', value: 'open' },
  { label: '处理中', value: 'in_progress' },
  { label: '等待用户回复', value: 'waiting_user' },
  { label: '已解决', value: 'resolved' },
  { label: '已关闭', value: 'closed' },
  { label: 'AI 接待中', value: 'ai_handling' },
];

const categoryFilterOptions = computed(() => {
  const keys = (Object.keys(SUPPORT_CATEGORY_LABELS) as SupportCategory[]).filter(
    (k) => isPlatformScope.value || k !== 'ban_appeal',
  );
  return [
    { label: '全部分类', value: 'all' },
    ...keys.map((k) => ({ label: SUPPORT_CATEGORY_LABELS[k], value: k })),
  ];
});

const statusEditOptions = (Object.keys(SUPPORT_STATUS_LABELS) as SupportTicketStatus[]).map((k) => ({
  label: SUPPORT_STATUS_LABELS[k],
  value: k,
}));

const priorityEditOptions = (Object.keys(SUPPORT_PRIORITY_LABELS) as SupportPriority[]).map((k) => ({
  label: SUPPORT_PRIORITY_LABELS[k],
  value: k,
}));

const replyStatusOptions = [
  { label: '自动流转（默认）', value: 'auto' },
  { label: '等待用户回复', value: 'waiting_user' },
  { label: '处理中', value: 'in_progress' },
  { label: '标记已解决', value: 'resolved' },
  { label: '直接关闭', value: 'closed' },
];

async function loadTickets(page = ticketsPage.value) {
  ticketsLoading.value = true;
  ticketsPage.value = Math.max(1, page);
  try {
    const res = await support.listAdminTickets(
      {
        status: filterStatus.value === 'all' ? undefined : filterStatus.value,
        category: filterCategory.value === 'all' ? undefined : filterCategory.value,
        include_ai: includeAi.value,
        q: filterQuery.value.trim() || undefined,
        page: ticketsPage.value,
        per_page: ticketsPerPage,
      },
      props.domainSlug,
    );
    tickets.value = res.items;
    ticketsTotal.value = res.pagination.total;
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    ticketsLoading.value = false;
  }
}

async function selectTicket(ticketId: string) {
  detailLoading.value = true;
  try {
    selectedTicket.value = await support.getAdminTicket(ticketId, props.domainSlug);
    const idx = tickets.value.findIndex((t) => t.id === ticketId);
    if (idx >= 0) {
      tickets.value[idx] = { ...tickets.value[idx]!, admin_unread_count: 0 };
    }
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    detailLoading.value = false;
  }
}

async function handleReply() {
  if (!selectedTicket.value || !replyContent.value.trim() || replying.value) return;
  replying.value = true;
  try {
    const res = await support.replyAdminTicket(
      selectedTicket.value.id,
      {
        content: replyContent.value.trim(),
        visibility: replyVisibility.value,
        ...(replyNextStatus.value !== 'auto' ? { status: replyNextStatus.value as SupportTicketStatus } : {}),
      },
      props.domainSlug,
    );
    selectedTicket.value = {
      ...selectedTicket.value,
      ...res.ticket,
      messages: [...selectedTicket.value.messages, res.message],
    };
    replyContent.value = '';
    replyNextStatus.value = 'auto';
    toast.success(replyVisibility.value === 'internal_note' ? '已添加内部备注' : '已发送公开回复并通知用户');
    void loadTickets();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    replying.value = false;
  }
}

async function patchSelectedTicket(patch: {
  status?: SupportTicketStatus;
  priority?: SupportPriority;
  assigned_admin_id?: string | null;
}) {
  if (!selectedTicket.value || updatingTicket.value) return;
  updatingTicket.value = true;
  try {
    const updated = await support.updateAdminTicket(selectedTicket.value.id, patch, props.domainSlug);
    selectedTicket.value = { ...selectedTicket.value, ...updated };
    toast.success('工单已更新');
    void loadTickets();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    updatingTicket.value = false;
  }
}

// ── 知识库 / FAQ 管理状态 ────────────────────────────────────
const kbSourceFilter = ref<string>('custom_faq');
const kbQuery = ref('');
const kbArticles = ref<SupportKbArticleView[]>([]);
const kbTotal = ref(0);
const kbPage = ref(1);
const kbPerPage = 30;
const kbTotalPages = computed(() => Math.max(1, Math.ceil(kbTotal.value / kbPerPage)));
const kbLoading = ref(false);
const syncingDocs = ref(false);

const kbModalOpen = ref(false);
const kbSaving = ref(false);
const kbEditingId = ref<string | null>(null);
const kbFormTitle = ref('');
const kbFormContent = ref('');
const kbFormDocUrl = ref('');
const kbFormAudience = ref<SupportKbAudience>('all');
const kbFormTagsText = ref('');
const kbFormEnabled = ref(true);

const audienceOptions = (Object.keys(SUPPORT_AUDIENCE_LABELS) as SupportKbAudience[]).map((k) => ({
  label: SUPPORT_AUDIENCE_LABELS[k],
  value: k,
}));

const kbSourceOptions = [
  { label: '自定义 FAQ', value: 'custom_faq' },
  { label: '官方文档 (noj-docs)', value: 'noj_docs' },
  { label: '全部来源', value: 'all' },
];

async function loadKb(page = kbPage.value) {
  kbLoading.value = true;
  kbPage.value = Math.max(1, page);
  try {
    const res = await support.listKbArticles(
      {
        source: isPlatformScope.value && kbSourceFilter.value !== 'all' ? kbSourceFilter.value : undefined,
        q: kbQuery.value.trim() || undefined,
        page: kbPage.value,
        per_page: kbPerPage,
      },
      props.domainSlug,
    );
    kbArticles.value = res.items;
    kbTotal.value = res.pagination.total;
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    kbLoading.value = false;
  }
}

function openCreateKbModal() {
  kbEditingId.value = null;
  kbFormTitle.value = '';
  kbFormContent.value = '';
  kbFormDocUrl.value = '';
  kbFormAudience.value = 'all';
  kbFormTagsText.value = '';
  kbFormEnabled.value = true;
  kbModalOpen.value = true;
}

function openEditKbModal(item: SupportKbArticleView) {
  kbEditingId.value = item.id;
  kbFormTitle.value = item.title;
  kbFormContent.value = item.content;
  kbFormDocUrl.value = item.doc_url ?? '';
  kbFormAudience.value = item.audience;
  kbFormTagsText.value = item.tags.join(', ');
  kbFormEnabled.value = item.enabled;
  kbModalOpen.value = true;
}

async function saveKbArticle() {
  if (kbSaving.value) return;
  const tags = kbFormTagsText.value
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  kbSaving.value = true;
  try {
    const payload = {
      title: kbFormTitle.value.trim(),
      content: kbFormContent.value.trim(),
      doc_url: kbFormDocUrl.value.trim() || null,
      audience: kbFormAudience.value,
      tags,
      enabled: kbFormEnabled.value,
    };
    if (kbEditingId.value) {
      await support.updateKbArticle(kbEditingId.value, payload, props.domainSlug);
      toast.success('知识库条目已更新');
    } else {
      await support.createKbArticle(payload, props.domainSlug);
      toast.success('自定义 FAQ 已创建');
    }
    kbModalOpen.value = false;
    void loadKb();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    kbSaving.value = false;
  }
}

async function toggleKbEnabled(item: SupportKbArticleView) {
  try {
    await support.updateKbArticle(item.id, { enabled: !item.enabled }, props.domainSlug);
    void loadKb();
  } catch (err) {
    toast.error(extractApiError(err).message);
  }
}

async function removeKbArticle(item: SupportKbArticleView) {
  try {
    await support.deleteKbArticle(item.id, props.domainSlug);
    toast.success('已删除知识库条目');
    void loadKb();
  } catch (err) {
    toast.error(extractApiError(err).message);
  }
}

async function handleSyncDocs() {
  if (!isPlatformScope.value || syncingDocs.value) return;
  syncingDocs.value = true;
  try {
    const summary = await support.syncDocsKb();
    toast.success(`同步完成：更新 ${summary.upserted} 条，下线过期 ${summary.disabled} 条`);
    void loadKb();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    syncingDocs.value = false;
  }
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

watch([filterStatus, filterCategory, includeAi], () => {
  void loadTickets(1);
});

watch(kbSourceFilter, () => {
  void loadKb(1);
});

watch(activeTab, (tab) => {
  if (tab === 'kb' && kbArticles.value.length === 0) void loadKb();
});

onMounted(() => {
  void loadTickets();
  void loadUsage();
});
</script>

<template>
  <div class="space-y-4">
    <!-- 顶部标题与模式切换 -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-lg font-bold text-text flex items-center gap-2">
          <UIcon name="i-lucide-headset" class="size-5 text-primary" />
          <span>{{ isPlatformScope ? '客服工单与知识库' : '本域客服工单与 FAQ' }}</span>
        </h1>
        <p class="text-xs text-text-secondary mt-0.5">
          {{ isPlatformScope
            ? '统一处理全站 AI 转人工工单、封禁申诉并维护官方文档与站内 FAQ。'
            : '处理本域成员转交的人工工单，并维护仅在本域优先命中的自定义 FAQ。' }}
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <!-- AI 预算状态胶囊（仅全站） -->
        <div
          v-if="isPlatformScope && usage"
          class="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-border bg-bg-panel text-xs"
        >
          <UBadge :color="usage.ai_enabled ? (usage.budget_exhausted ? 'error' : 'success') : 'neutral'"
            variant="subtle" size="xs">
            {{ usage.ai_enabled ? (usage.budget_exhausted ? '本月预算耗尽' : 'AI 接待已开启') : 'AI 接待未开启' }}
          </UBadge>
          <span class="text-text-secondary">
            本月已用 {{ usage.used_tokens.toLocaleString() }} / {{ usage.monthly_token_budget.toLocaleString() }} tokens
          </span>
        </div>

        <UButton
          v-if="isPlatformScope"
          to="/admin/settings?category=support"
          color="neutral"
          variant="outline"
          size="sm"
          icon="i-lucide-sliders-horizontal"
        >
          客服设置
        </UButton>

        <div class="inline-flex rounded-lg border border-border bg-bg-panel p-0.5">
          <UButton
            size="xs"
            :color="activeTab === 'inbox' ? 'primary' : 'neutral'"
            :variant="activeTab === 'inbox' ? 'solid' : 'ghost'"
            icon="i-lucide-inbox"
            @click="activeTab = 'inbox'"
          >
            工单收件箱 ({{ ticketsTotal }})
          </UButton>
          <UButton
            size="xs"
            :color="activeTab === 'kb' ? 'primary' : 'neutral'"
            :variant="activeTab === 'kb' ? 'solid' : 'ghost'"
            icon="i-lucide-book-open"
            @click="activeTab = 'kb'"
          >
            知识库 / FAQ
          </UButton>
        </div>
      </div>
    </div>

    <!-- Tab 1: 三栏工单收件箱 -->
    <div v-if="activeTab === 'inbox'" class="space-y-3">
      <!-- 筛选栏 -->
      <div class="flex flex-wrap items-center gap-2 p-3 rounded-lg border border-border bg-bg-panel">
        <USelect v-model="filterStatus" :items="statusFilterOptions" size="sm" class="w-36" />
        <USelect v-model="filterCategory" :items="categoryFilterOptions" size="sm" class="w-36" />
        <UInput
          v-model="filterQuery"
          placeholder="搜索工单号、标题或摘要..."
          icon="i-lucide-search"
          size="sm"
          class="flex-1 min-w-48"
          @keyup.enter="loadTickets(1)"
        />
        <label class="flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer select-none px-1">
          <input v-model="includeAi" type="checkbox" class="rounded border-border" />
          <span>含 AI 接待中</span>
        </label>
        <UButton size="sm" color="neutral" variant="outline" icon="i-lucide-refresh-cw" :loading="ticketsLoading"
          @click="loadTickets()">
          刷新
        </UButton>
      </div>

      <!-- 三栏工作区 -->
      <div class="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)_280px] items-start">
        <!-- 左栏：工单队列 -->
        <aside class="rounded-lg border border-border bg-bg-panel overflow-hidden">
          <div class="px-3 py-2 border-b border-border text-xs font-semibold text-text-muted flex justify-between">
            <span>工单队列</span>
            <span>共 {{ ticketsTotal }} 条</span>
          </div>
          <div class="max-h-[640px] overflow-y-auto divide-y divide-border/70">
            <div v-if="ticketsLoading" class="py-12 text-center text-xs text-text-muted">加载工单中...</div>
            <div v-else-if="tickets.length === 0" class="py-12 text-center text-xs text-text-muted">
              当前筛选条件下暂无工单
            </div>
            <button
              v-for="item in tickets"
              :key="item.id"
              type="button"
              class="w-full text-left p-3 hover:bg-bg-sunken/70 transition-colors space-y-1.5 cursor-pointer"
              :class="selectedTicket?.id === item.id ? 'bg-primary-bg/70' : ''"
              @click="selectTicket(item.id)"
            >
              <div class="flex items-start justify-between gap-2">
                <span class="text-xs font-semibold text-text line-clamp-1">{{ item.subject }}</span>
                <span
                  v-if="item.admin_unread_count > 0"
                  class="inline-flex items-center justify-center min-w-4 h-4 px-1 rounded-full bg-error-text text-white text-[10px] font-bold shrink-0"
                >
                  {{ item.admin_unread_count }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-1">
                <UBadge :color="supportStatusColor(item.status)" variant="subtle" size="xs">
                  {{ SUPPORT_STATUS_LABELS[item.status] }}
                </UBadge>
                <UBadge :color="supportCategoryColor(item.category)" variant="soft" size="xs">
                  {{ SUPPORT_CATEGORY_LABELS[item.category] }}
                </UBadge>
                <UBadge
                  v-if="item.priority === 'high' || item.priority === 'urgent'"
                  :color="supportPriorityColor(item.priority)"
                  variant="solid"
                  size="xs"
                >
                  {{ SUPPORT_PRIORITY_LABELS[item.priority] }}
                </UBadge>
              </div>
              <div class="flex items-center justify-between text-[11px] text-text-muted">
                <span class="truncate">{{ item.username || '匿名/已注销' }} · {{ item.ticket_no }}</span>
                <span class="shrink-0">{{ formatDateTime(item.updated_at) }}</span>
              </div>
            </button>
          </div>
          <div
            v-if="ticketsTotalPages > 1"
            class="flex items-center justify-between gap-2 px-3 py-2 border-t border-border bg-bg-sunken/30 text-xs"
          >
            <UButton
              size="xs"
              color="neutral"
              variant="outline"
              :disabled="ticketsPage <= 1 || ticketsLoading"
              @click="loadTickets(ticketsPage - 1)"
            >
              上一页
            </UButton>
            <span class="text-[11px] text-text-muted">第 {{ ticketsPage }} / {{ ticketsTotalPages }} 页</span>
            <UButton
              size="xs"
              color="neutral"
              variant="outline"
              :disabled="ticketsPage >= ticketsTotalPages || ticketsLoading"
              @click="loadTickets(ticketsPage + 1)"
            >
              下一页
            </UButton>
          </div>
        </aside>

        <!-- 中栏：消息时间线与回复编辑器 -->
        <section
          class="rounded-lg border border-border bg-bg-panel flex flex-col min-h-[540px] max-h-[680px] overflow-hidden">
          <div v-if="detailLoading" class="flex-1 flex items-center justify-center text-xs text-text-muted">
            加载工单详情中...
          </div>
          <div v-else-if="!selectedTicket"
            class="flex-1 flex flex-col items-center justify-center gap-2 text-text-muted px-6 text-center">
            <UIcon name="i-lucide-inbox" class="size-8 opacity-60" />
            <p class="text-sm font-medium text-text">从左侧选择一条工单开始处理</p>
            <p class="text-xs">支持查看 AI 接待完整记录、发送公开回复或记录仅管理员可见的内部备注。</p>
          </div>
          <template v-else>
            <header class="px-4 py-3 border-b border-border flex items-center justify-between gap-2 shrink-0">
              <div class="min-w-0">
                <div class="text-sm font-semibold text-text truncate">{{ selectedTicket.subject }}</div>
                <div class="text-[11px] text-text-muted mt-0.5 flex items-center gap-2">
                  <span class="font-mono">{{ selectedTicket.ticket_no }}</span>
                  <span>发起人：{{ selectedTicket.username || '未知用户' }}</span>
                  <span>创建于 {{ formatDateTime(selectedTicket.created_at) }}</span>
                </div>
              </div>
              <UBadge :color="supportStatusColor(selectedTicket.status)" variant="subtle">
                {{ SUPPORT_STATUS_LABELS[selectedTicket.status] }}
              </UBadge>
            </header>

            <div class="flex-1 overflow-y-auto p-4 space-y-3">
              <div
                v-for="msg in selectedTicket.messages"
                :key="msg.id"
                class="rounded-lg p-3 text-xs space-y-1.5 border"
                :class="msg.visibility === 'internal_note'
                  ? 'bg-amber-500/10 border-amber-500/30'
                  : msg.sender_type === 'admin'
                  ? 'bg-emerald-500/10 border-emerald-500/25'
                  : msg.sender_type === 'system'
                  ? 'bg-bg-sunken/70 border-border/60 text-text-muted'
                  : 'bg-bg-panel border-border'"
              >
                <div class="flex items-center justify-between gap-2 text-[11px] text-text-muted">
                  <div class="flex items-center gap-1.5 font-medium">
                    <UBadge v-if="msg.visibility === 'internal_note'" color="warning" variant="solid" size="xs">
                      内部备注
                    </UBadge>
                    <UBadge
                      v-else
                      :color="msg.sender_type === 'admin' ? 'success' : msg.sender_type === 'ai' ? 'info' : 'neutral'"
                      variant="subtle"
                      size="xs"
                    >
                      {{ msg.sender_type === 'admin' ? '管理员' : msg.sender_type === 'ai' ? 'AI 客服' : msg.sender_type === 'system' ? '系统' : '用户' }}
                    </UBadge>
                    <span v-if="msg.sender_username" class="text-text">{{ msg.sender_username }}</span>
                  </div>
                  <span>{{ formatDateTime(msg.created_at) }}</span>
                </div>

                <MarkdownRenderer :content="msg.content" class="text-xs prose-sm" />

                <div v-if="msg.citations?.length" class="flex flex-wrap gap-1 pt-1">
                  <span
                    v-for="cite in msg.citations"
                    :key="cite.id"
                    class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-bg-sunken text-[11px] text-text-secondary"
                  >
                    <UIcon name="i-lucide-book-open" class="size-3" />
                    {{ cite.title }}
                  </span>
                </div>
              </div>
            </div>

            <!-- 回复编辑器 -->
            <div class="p-3 border-t border-border bg-bg-sunken/30 space-y-2 shrink-0">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="inline-flex rounded-md border border-border bg-bg-panel p-0.5">
                  <UButton
                    size="xs"
                    :color="replyVisibility === 'public' ? 'primary' : 'neutral'"
                    :variant="replyVisibility === 'public' ? 'solid' : 'ghost'"
                    @click="replyVisibility = 'public'"
                  >
                    公开回复（通知用户）
                  </UButton>
                  <UButton
                    size="xs"
                    :color="replyVisibility === 'internal_note' ? 'warning' : 'neutral'"
                    :variant="replyVisibility === 'internal_note' ? 'solid' : 'ghost'"
                    @click="replyVisibility = 'internal_note'"
                  >
                    内部备注（仅管理员可见）
                  </UButton>
                </div>
                <USelect
                  v-if="replyVisibility === 'public'"
                  v-model="replyNextStatus"
                  :items="replyStatusOptions"
                  size="xs"
                  class="w-40"
                />
              </div>

              <div class="flex items-end gap-2">
                <UTextarea
                  v-model="replyContent"
                  :rows="3"
                  :placeholder="replyVisibility === 'internal_note' ? '记录交接备注或核查线索（不会展示给用户）...' : '输入面向用户的回复内容（支持 Markdown）...'"
                  class="flex-1"
                />
                <UButton
                  :color="replyVisibility === 'internal_note' ? 'warning' : 'primary'"
                  size="sm"
                  icon="i-lucide-send"
                  :loading="replying"
                  :disabled="!replyContent.trim()"
                  @click="handleReply"
                >
                  发送
                </UButton>
              </div>
            </div>
          </template>
        </section>

        <!-- 右栏：摘要、上下文与操作面板 -->
        <aside class="rounded-lg border border-border bg-bg-panel p-3.5 space-y-4">
          <div v-if="!selectedTicket" class="py-10 text-center text-xs text-text-muted">
            选择工单后在此查看上下文与快捷操作
          </div>
          <template v-else>
            <div class="space-y-2">
              <div class="text-xs font-semibold text-text">工单属性</div>
              <div class="space-y-2">
                <div class="space-y-1">
                  <label class="text-[11px] text-text-muted">状态</label>
                  <USelect
                    :model-value="selectedTicket.status"
                    :items="statusEditOptions"
                    size="xs"
                    class="w-full"
                    :disabled="updatingTicket"
                    @update:model-value="(val) => patchSelectedTicket({ status: val as SupportTicketStatus })"
                  />
                </div>
                <div class="space-y-1">
                  <label class="text-[11px] text-text-muted">优先级</label>
                  <USelect
                    :model-value="selectedTicket.priority"
                    :items="priorityEditOptions"
                    size="xs"
                    class="w-full"
                    :disabled="updatingTicket"
                    @update:model-value="(val) => patchSelectedTicket({ priority: val as SupportPriority })"
                  />
                </div>
                <div class="flex items-center justify-between gap-2 pt-1">
                  <span class="text-[11px] text-text-muted">
                    负责人：{{ selectedTicket.assigned_admin_username || '未认领' }}
                  </span>
                  <UButton
                    v-if="user && selectedTicket.assigned_admin_id !== user.id"
                    size="xs"
                    color="primary"
                    variant="soft"
                    :loading="updatingTicket"
                    @click="patchSelectedTicket({ assigned_admin_id: user.id })"
                  >
                    认领给我
                  </UButton>
                </div>
              </div>
            </div>

            <div v-if="selectedTicket.ai_summary" class="space-y-1.5 pt-3 border-t border-border">
              <div class="text-xs font-semibold text-text flex items-center gap-1.5">
                <UIcon name="i-lucide-sparkles" class="size-3.5 text-primary" />
                <span>转人工摘要</span>
              </div>
              <p class="text-xs text-text-secondary whitespace-pre-wrap bg-bg-sunken/60 rounded-md p-2.5">
                {{ selectedTicket.ai_summary }}
              </p>
            </div>

            <div class="space-y-1.5 pt-3 border-t border-border">
              <div class="text-xs font-semibold text-text">用户上下文快照</div>
              <dl class="text-[11px] space-y-1 text-text-secondary">
                <div class="flex justify-between gap-2">
                  <dt class="text-text-muted">来源页面</dt>
                  <dd class="font-mono truncate max-w-40">
                    {{ String(selectedTicket.context_snapshot?.page_path || '—') }}
                  </dd>
                </div>
                <div class="flex justify-between gap-2">
                  <dt class="text-text-muted">用户角色</dt>
                  <dd>{{ String(selectedTicket.context_snapshot?.user_role || '—') }}</dd>
                </div>
                <div class="flex justify-between gap-2">
                  <dt class="text-text-muted">竞赛静默态</dt>
                  <dd>{{ selectedTicket.context_snapshot?.contest_restricted ? '是（受限）' : '否' }}</dd>
                </div>
                <div class="flex justify-between gap-2">
                  <dt class="text-text-muted">AI 已接待轮数</dt>
                  <dd>{{ selectedTicket.ai_turn_count }}</dd>
                </div>
              </dl>
              <UButton
                v-if="isPlatformScope && (selectedTicket.linked_ban_id || selectedTicket.category === 'ban_appeal')"
                to="/admin/blacklist"
                size="xs"
                color="error"
                variant="soft"
                icon="i-lucide-ban"
                class="w-full justify-center mt-2"
              >
                前往黑名单管理复核
              </UButton>
            </div>
          </template>
        </aside>
      </div>
    </div>

    <!-- Tab 2: 知识库与 FAQ 管理 -->
    <div v-else class="space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg border border-border bg-bg-panel">
        <div class="flex flex-wrap items-center gap-2 flex-1">
          <USelect
            v-if="isPlatformScope"
            v-model="kbSourceFilter"
            :items="kbSourceOptions"
            size="sm"
            class="w-44"
          />
          <UInput
            v-model="kbQuery"
            placeholder="搜索知识库标题或正文..."
            icon="i-lucide-search"
            size="sm"
            class="flex-1 min-w-48"
            @keyup.enter="loadKb(1)"
          />
          <UButton size="sm" color="neutral" variant="outline" :loading="kbLoading" @click="loadKb(1)">查询</UButton>
        </div>
        <div class="flex items-center gap-2">
          <UButton
            v-if="isPlatformScope"
            size="sm"
            color="neutral"
            variant="soft"
            icon="i-lucide-refresh-cw"
            :loading="syncingDocs"
            @click="handleSyncDocs"
          >
            同步官方文档 (noj-docs)
          </UButton>
          <UButton size="sm" color="primary" icon="i-lucide-plus" @click="openCreateKbModal">
            新增自定义 FAQ
          </UButton>
        </div>
      </div>

      <div class="rounded-lg border border-border bg-bg-panel divide-y divide-border/70">
        <div v-if="kbLoading" class="py-12 text-center text-xs text-text-muted">加载知识库中...</div>
        <div v-else-if="kbArticles.length === 0" class="py-12 text-center text-xs text-text-muted">
          暂无知识库条目（未同步时 AI 会自动回退检索随包打包的官方文档索引）。
        </div>
        <div
          v-for="item in kbArticles"
          :key="item.id"
          class="p-3.5 flex flex-wrap items-start justify-between gap-3"
        >
          <div class="min-w-0 flex-1 space-y-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-sm font-semibold text-text">{{ item.title }}</span>
              <UBadge :color="item.source === 'custom_faq' ? 'primary' : 'neutral'" variant="subtle" size="xs">
                {{ item.source === 'custom_faq' ? '自定义 FAQ' : 'noj-docs' }}
              </UBadge>
              <UBadge :color="item.enabled ? 'success' : 'neutral'" variant="soft" size="xs">
                {{ item.enabled ? '已启用' : '已停用' }}
              </UBadge>
              <span class="text-[11px] text-text-muted">{{ SUPPORT_AUDIENCE_LABELS[item.audience] }}</span>
            </div>
            <p class="text-xs text-text-secondary line-clamp-2">{{ item.content }}</p>
            <div class="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
              <a
                v-if="isSafeSupportDocUrl(item.doc_url)"
                :href="item.doc_url"
                target="_blank"
                rel="noopener noreferrer"
                class="text-primary hover:underline"
              >
                {{ item.doc_url }}
              </a>
              <span v-if="item.tags.length">标签：{{ item.tags.join(', ') }}</span>
              <span>更新于 {{ formatDateTime(item.updated_at) }}</span>
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <UButton size="xs" color="neutral" variant="outline" @click="toggleKbEnabled(item)">
              {{ item.enabled ? '停用' : '启用' }}
            </UButton>
            <UButton size="xs" color="neutral" variant="outline" @click="openEditKbModal(item)">编辑</UButton>
            <UButton
              v-if="item.source === 'custom_faq'"
              size="xs"
              color="error"
              variant="ghost"
              icon="i-lucide-trash-2"
              aria-label="删除"
              @click="removeKbArticle(item)"
            />
          </div>
        </div>
        <div
          v-if="kbTotalPages > 1"
          class="flex items-center justify-between gap-2 px-3.5 py-2.5 bg-bg-sunken/30 text-xs"
        >
          <span class="text-[11px] text-text-muted">共 {{ kbTotal }} 条 · 第 {{ kbPage }} / {{ kbTotalPages }} 页</span>
          <div class="flex items-center gap-2">
            <UButton
              size="xs"
              color="neutral"
              variant="outline"
              :disabled="kbPage <= 1 || kbLoading"
              @click="loadKb(kbPage - 1)"
            >
              上一页
            </UButton>
            <UButton
              size="xs"
              color="neutral"
              variant="outline"
              :disabled="kbPage >= kbTotalPages || kbLoading"
              @click="loadKb(kbPage + 1)"
            >
              下一页
            </UButton>
          </div>
        </div>
      </div>
    </div>

    <!-- 新建 / 编辑 FAQ 弹窗 -->
    <UModal
      v-model:open="kbModalOpen"
      :title="kbEditingId ? '编辑知识库条目' : '新增自定义 FAQ'"
      description="自定义 FAQ 在检索时权重高于通用文档，适合补充常见答疑与本域规则。"
    >
      <template #body>
        <div class="space-y-3">
          <div class="space-y-1">
            <label class="text-xs font-medium text-text">标题 *</label>
            <UInput v-model="kbFormTitle" placeholder="如：如何申请本域评测加额？" class="w-full" />
          </div>
          <div class="grid gap-3 sm:grid-cols-2">
            <div class="space-y-1">
              <label class="text-xs font-medium text-text">受众范围</label>
              <USelect v-model="kbFormAudience" :items="audienceOptions" class="w-full" />
            </div>
            <div class="space-y-1">
              <label class="text-xs font-medium text-text">关联链接（可选）</label>
              <UInput v-model="kbFormDocUrl" placeholder="/docs/intro/faq 或 https://..." class="w-full" />
            </div>
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-text">检索标签（逗号分隔，可选）</label>
            <UInput v-model="kbFormTagsText" placeholder="byok, 评测, 竞赛" class="w-full" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-text">正文内容（支持 Markdown）*</label>
            <UTextarea v-model="kbFormContent" :rows="6" placeholder="输入清晰、准确的解答正文..." class="w-full" />
          </div>
          <label class="flex items-center gap-2 text-xs text-text-secondary cursor-pointer">
            <input v-model="kbFormEnabled" type="checkbox" class="rounded border-border" />
            <span>启用该条目参与客服检索</span>
          </label>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton color="neutral" variant="outline" @click="kbModalOpen = false">取消</UButton>
          <UButton
            color="primary"
            :loading="kbSaving"
            :disabled="kbFormTitle.trim().length < 2 || kbFormContent.trim().length < 10"
            @click="saveKbArticle"
          >
            保存
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
