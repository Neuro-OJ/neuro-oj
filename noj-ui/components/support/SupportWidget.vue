<script setup lang="ts">
import MarkdownRenderer from '~/components/shared/MarkdownRenderer.vue';
import { useToast } from '~/composables/useToast';
import { extractApiError } from '~/utils/server/apiError';
import {
  extractDomainSlugFromPath,
  isSafeSupportDocUrl,
  SUPPORT_CATEGORY_LABELS,
  SUPPORT_STATUS_LABELS,
  type SupportCategory,
  type SupportKbSearchItem,
  supportStatusColor,
  type SupportSuggestedAction,
  type SupportTeamOption,
  type SupportTicketDetail,
  type SupportTicketSummary,
} from '~/utils/support';

const route = useRoute();
const { isLoggedIn } = useAuth();
const { toast } = useToast();
const support = useSupport();

type WidgetTab = 'home' | 'chat' | 'tickets';
const activeTab = ref<WidgetTab>('home');

const kbQuery = ref('');
const kbHits = ref<SupportKbSearchItem[]>([]);
const kbSearching = ref(false);

const tickets = ref<SupportTicketSummary[]>([]);
const ticketsLoading = ref(false);
const activeTicket = ref<SupportTicketDetail | null>(null);
const chatInput = ref('');
const sending = ref(false);
const escalating = ref(false);
const closing = ref(false);

const escalateModalOpen = ref(false);
const escalateCategory = ref<SupportCategory>('general');
const escalateReason = ref('');
const escalateTargetTeam = ref<string>('__platform__');

const teams = ref<SupportTeamOption[]>([]);
const newTicketModalOpen = ref(false);
const newTicketTargetTeam = ref<string>('__platform__');
const newTicketCategory = ref<SupportCategory>('general');
const newTicketSubject = ref('');
const newTicketContent = ref('');
const creatingTicket = ref(false);

const pendingAction = ref<{ messageId: string; action: SupportSuggestedAction } | null>(null);
const actionConfirmOpen = ref(false);
const executingActionId = ref<string | null>(null);

const feedbackState = ref<Record<string, 'helpful' | 'unhelpful'>>({});
const showEscalationBanner = ref(false);
const chatScrollEl = ref<HTMLElement | null>(null);

const currentDomainSlug = computed(() => extractDomainSlugFromPath(route.path));
const visible = computed(() => !support.disabled.value);
const unreadCount = computed(() => support.config.value?.unread_count ?? 0);

const quickStarters: { label: string; desc: string; icon: string; category: SupportCategory; prompt: string }[] = [
  {
    label: '评测与提交排障',
    desc: '双容器评测、状态异常或产物清理说明',
    icon: 'i-lucide-terminal',
    category: 'judge_issue',
    prompt: '我的代码提交评测遇到了异常，想了解评测机制和排查方法',
  },
  {
    label: 'BYOK 与 LLM 额度',
    desc: '自带模型配置、鉴权错误与配额规则',
    icon: 'i-lucide-cpu',
    category: 'byok_llm',
    prompt: '如何配置个人 BYOK 模型以及排查上游鉴权失败？',
  },
  {
    label: '竞赛与社区规则',
    desc: '保密赛静默期、反作弊与澄清流程',
    icon: 'i-lucide-trophy',
    category: 'general',
    prompt: '保密竞赛期间有哪些限制？遇到题面疑问该如何处理？',
  },
];

const categoryItems = (Object.keys(SUPPORT_CATEGORY_LABELS) as SupportCategory[]).map((key) => ({
  label: SUPPORT_CATEGORY_LABELS[key],
  value: key,
}));

const teamTargetItems = computed(() => [
  { label: '平台官方客服', value: '__platform__' },
  ...teams.value.map((team) => ({
    label: `团队 · ${team.name}`,
    value: team.slug,
  })),
]);

async function refreshTeams() {
  if (!isLoggedIn.value) return;
  try {
    teams.value = await support.listMyTeams();
  } catch {
    teams.value = [];
  }
}

function openNewTicketModal() {
  newTicketTargetTeam.value = currentDomainSlug.value && teams.value.some((t) => t.slug === currentDomainSlug.value)
    ? currentDomainSlug.value
    : '__platform__';
  newTicketCategory.value = 'general';
  newTicketSubject.value = '';
  newTicketContent.value = '';
  newTicketModalOpen.value = true;
}

async function submitDirectTicket() {
  if (!newTicketContent.value.trim() || creatingTicket.value) return;
  creatingTicket.value = true;
  try {
    const targetSlug = newTicketTargetTeam.value === '__platform__' ? undefined : newTicketTargetTeam.value;
    const detail = await support.createConversation({
      message: newTicketContent.value.trim(),
      subject: newTicketSubject.value.trim() || undefined,
      category: newTicketCategory.value,
      page_path: route.fullPath,
      domain_slug: targetSlug,
      direct_to_human: true,
    });
    newTicketModalOpen.value = false;
    activeTicket.value = detail;
    activeTab.value = 'chat';
    toast.success(`工单已发送（编号 ${detail.ticket_no}）`);
    scrollToBottom();
    void refreshTickets();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    creatingTicket.value = false;
  }
}

async function runActionExecution(messageId: string, action: SupportSuggestedAction, confirmed: boolean) {
  if (!activeTicket.value || !action.id || executingActionId.value) return;
  executingActionId.value = action.id;
  try {
    const res = await support.executeAction(activeTicket.value.id, {
      message_id: messageId,
      action_id: action.id,
      confirmed,
    });
    activeTicket.value = res.ticket;
    actionConfirmOpen.value = false;
    pendingAction.value = null;
    toast.success(res.result.summary);
    scrollToBottom();
    void refreshTickets();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    executingActionId.value = null;
  }
}

function triggerProposedAction(messageId: string, action: SupportSuggestedAction) {
  if (action.executed_at) return;
  if (action.requires_confirmation) {
    pendingAction.value = { messageId, action };
    actionConfirmOpen.value = true;
    return;
  }
  void runActionExecution(messageId, action, false);
}

function scrollToBottom() {
  nextTick(() => {
    if (chatScrollEl.value) {
      chatScrollEl.value.scrollTop = chatScrollEl.value.scrollHeight;
    }
  });
}

async function refreshConfig() {
  await support.fetchConfig(currentDomainSlug.value);
}

async function refreshTickets() {
  if (!isLoggedIn.value) return;
  ticketsLoading.value = true;
  try {
    const res = await support.listMyTickets({ page: 1, per_page: 20 });
    tickets.value = res.items;
  } catch {
    // 静默处理列表刷新失败，避免打断主流程
  } finally {
    ticketsLoading.value = false;
  }
}

async function runKbSearch() {
  if (!isLoggedIn.value) return;
  const q = kbQuery.value.trim();
  if (!q) {
    kbHits.value = [];
    return;
  }
  kbSearching.value = true;
  try {
    kbHits.value = await support.searchKb(q, currentDomainSlug.value, 5);
  } catch {
    kbHits.value = [];
  } finally {
    kbSearching.value = false;
  }
}

async function openTicket(ticketId: string) {
  try {
    const detail = await support.getMyTicket(ticketId);
    activeTicket.value = detail;
    showEscalationBanner.value = false;
    activeTab.value = 'chat';
    scrollToBottom();
    void refreshConfig();
    void refreshTickets();
  } catch (err) {
    toast.error(extractApiError(err).message);
  }
}

function startNewConversation() {
  activeTicket.value = null;
  showEscalationBanner.value = false;
  activeTab.value = 'chat';
}

async function startWithPrompt(prompt: string, category: SupportCategory = 'general', directToHuman = false) {
  if (!isLoggedIn.value) return;
  activeTicket.value = null;
  activeTab.value = 'chat';
  sending.value = true;
  try {
    const detail = await support.createConversation({
      message: prompt,
      page_path: route.fullPath,
      domain_slug: currentDomainSlug.value,
      category,
      direct_to_human: directToHuman,
    });
    activeTicket.value = detail;
    showEscalationBanner.value = false;
    scrollToBottom();
    void refreshTickets();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    sending.value = false;
  }
}

async function handleSend() {
  const text = chatInput.value.trim();
  if (!text || sending.value || !isLoggedIn.value) return;
  chatInput.value = '';
  sending.value = true;
  try {
    if (!activeTicket.value) {
      const detail = await support.createConversation({
        message: text,
        page_path: route.fullPath,
        domain_slug: currentDomainSlug.value,
      });
      activeTicket.value = detail;
      void refreshTickets();
    } else {
      const res = await support.sendMessage(activeTicket.value.id, text);
      activeTicket.value = {
        ...activeTicket.value,
        ...res.ticket,
        messages: [
          ...activeTicket.value.messages,
          res.user_message,
          ...(res.ai_message ? [res.ai_message] : []),
        ],
      };
      void refreshTickets();
    }
    scrollToBottom();
  } catch (err) {
    chatInput.value = text;
    toast.error(extractApiError(err).message);
  } finally {
    sending.value = false;
  }
}

function openEscalateDialog() {
  if (!activeTicket.value) {
    activeTab.value = 'chat';
    return;
  }
  escalateCategory.value = activeTicket.value.category;
  escalateReason.value = '';
  escalateTargetTeam.value = currentDomainSlug.value && teams.value.some((t) => t.slug === currentDomainSlug.value)
    ? currentDomainSlug.value
    : '__platform__';
  escalateModalOpen.value = true;
}

async function confirmEscalate() {
  if (!activeTicket.value || escalating.value) return;
  escalating.value = true;
  try {
    const isPlatformTarget = escalateTargetTeam.value === '__platform__';
    const detail = await support.escalateConversation(activeTicket.value.id, {
      category: escalateCategory.value,
      reason: escalateReason.value.trim() || undefined,
      target_scope: isPlatformTarget ? 'platform' : 'team',
      target_domain_slug: isPlatformTarget ? undefined : escalateTargetTeam.value,
    });
    activeTicket.value = detail;
    escalateModalOpen.value = false;
    showEscalationBanner.value = false;
    toast.success(`已转交人工客服，工单号 ${detail.ticket_no}`);
    scrollToBottom();
    void refreshTickets();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    escalating.value = false;
  }
}

async function handleCloseTicket() {
  if (!activeTicket.value || closing.value) return;
  closing.value = true;
  try {
    const updated = await support.closeMyTicket(activeTicket.value.id);
    activeTicket.value = { ...activeTicket.value, ...updated };
    toast.success('工单已关闭');
    void refreshTickets();
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    closing.value = false;
  }
}

async function handleFeedback(messageId: string, rating: 'helpful' | 'unhelpful') {
  try {
    const res = await support.submitFeedback(messageId, rating);
    feedbackState.value = { ...feedbackState.value, [messageId]: res.rating };
    if (res.offer_escalation) {
      showEscalationBanner.value = true;
    } else if (rating === 'helpful') {
      toast.success('感谢反馈！');
    }
  } catch (err) {
    toast.error(extractApiError(err).message);
  }
}

function handleActionChip(action: { type: string; target?: string }) {
  if (action.type === 'escalate' || action.type === 'appeal') {
    openEscalateDialog();
  } else if (action.type === 'open_doc' && isSafeSupportDocUrl(action.target)) {
    window.open(action.target, '_blank', 'noopener,noreferrer');
  } else if (action.type === 'new_ticket') {
    startNewConversation();
  }
}

function formatTime(iso: string): string {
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

watch(
  () => support.drawerOpen.value,
  (open) => {
    if (open) {
      void refreshConfig();
      if (isLoggedIn.value) {
        void refreshTickets();
        void refreshTeams();
      }
    }
  },
);

watch(
  () => route.path,
  () => {
    if (support.drawerOpen.value) void refreshConfig();
  },
);

onMounted(() => {
  // 匿名首屏不主动发起探测请求（减少首屏请求数，展开抽屉或登录后再按需加载）。
  if (isLoggedIn.value) {
    void refreshConfig();
  }
});
</script>

<template>
  <div v-if="visible" class="fixed right-5 bottom-5 z-[120] flex flex-col items-end gap-3">
    <!-- 展开的 Intercom 风格客服面板 -->
    <Transition
      enter-active-class="transition duration-200 ease-out"
      enter-from-class="opacity-0 translate-y-3 scale-95"
      enter-to-class="opacity-100 translate-y-0 scale-100"
      leave-active-class="transition duration-150 ease-in"
      leave-from-class="opacity-100 translate-y-0 scale-100"
      leave-to-class="opacity-0 translate-y-3 scale-95"
    >
      <section
        v-if="support.drawerOpen.value"
        aria-label="Neuro OJ 智能客服"
        class="flex flex-col w-[calc(100vw-2rem)] sm:w-[400px] h-[min(620px,calc(100vh-6.5rem))] rounded-xl border border-border bg-bg-panel shadow-modal overflow-hidden"
      >
        <!-- 顶部栏 -->
        <header class="flex items-center justify-between gap-2 px-4 py-3 bg-primary text-white shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="flex items-center justify-center size-8 rounded-lg bg-white/15 shrink-0">
              <UIcon name="i-lucide-headset" class="size-4.5" />
            </span>
            <div class="min-w-0">
              <div class="text-sm font-semibold truncate">Neuro OJ 智能客服</div>
              <div class="text-[11px] text-white/80 truncate">
                {{ support.config.value?.ai_enabled ? 'AI 一线接待 · 随时可转人工' : '文档检索与人工工单中心' }}
              </div>
            </div>
          </div>
          <UButton
            color="neutral"
            variant="ghost"
            size="xs"
            icon="i-lucide-x"
            class="text-white hover:bg-white/15"
            aria-label="关闭客服窗口"
            @click="support.closeDrawer()"
          />
        </header>

        <!-- 保密竞赛静默期提示 -->
        <div
          v-if="support.config.value?.contest_restricted"
          class="flex items-center gap-2 px-3.5 py-2 bg-amber-500/10 border-b border-amber-500/20 text-xs text-amber-700 dark:text-amber-300 shrink-0"
        >
          <UIcon name="i-lucide-shield-alert" class="size-4 shrink-0" />
          <span>
            {{ support.config.value.contest_ai_policy === 'disable'
              ? '保密竞赛期间 AI 自动回复已暂停，请使用文档检索或人工工单。'
              : '保密竞赛受限模式：仅答平台规则与系统故障，不提供解题或代码调试。' }}
          </span>
        </div>

        <!-- 主体内容区 -->
        <div class="flex-1 min-h-0 flex flex-col overflow-hidden">
          <!-- 未登录态 -->
          <div
            v-if="!isLoggedIn"
            class="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center"
          >
            <span class="flex items-center justify-center size-12 rounded-full bg-primary-bg text-primary">
              <UIcon name="i-lucide-message-circle-question" class="size-6" />
            </span>
            <p class="text-sm font-semibold text-text">登录后开启智能客服与工单</p>
            <p class="text-xs text-text-secondary">
              支持站内文档检索、评测与 BYOK 排障以及一键转人工工单跟进。
            </p>
            <UButton
              :to="`/login?redirect=${encodeURIComponent(route.fullPath)}`"
              color="primary"
              size="sm"
              @click="support.closeDrawer()"
            >
              前往登录
            </UButton>
          </div>

          <!-- Tab 1: 首页 -->
          <div v-else-if="activeTab === 'home'" class="flex-1 overflow-y-auto p-4 space-y-4">
            <div class="space-y-2">
              <div class="flex gap-1.5">
                <UInput
                  v-model="kbQuery"
                  placeholder="搜索帮助文档或 FAQ（如 BYOK、评测机）"
                  icon="i-lucide-search"
                  size="sm"
                  class="flex-1"
                  @keyup.enter="runKbSearch"
                />
                <UButton size="sm" color="neutral" variant="outline" :loading="kbSearching" @click="runKbSearch">
                  搜索
                </UButton>
              </div>
              <div v-if="kbHits.length > 0" class="space-y-1.5 rounded-lg border border-border bg-bg-sunken/50 p-2.5">
                <div class="text-[11px] font-medium text-text-muted">文档检索结果</div>
                <div
                  v-for="hit in kbHits"
                  :key="hit.id"
                  class="rounded-md bg-bg-panel p-2 border border-border/60 space-y-1"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-medium text-text truncate">{{ hit.title }}</span>
                    <a
                      v-if="isSafeSupportDocUrl(hit.doc_url)"
                      :href="hit.doc_url"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-[11px] text-primary hover:underline shrink-0"
                    >
                      查看
                    </a>
                  </div>
                  <p class="text-[11px] text-text-secondary line-clamp-2">{{ hit.excerpt }}</p>
                </div>
              </div>
            </div>

            <div class="space-y-2">
              <div class="text-xs font-semibold text-text-muted">快捷咨询</div>
              <div class="space-y-2">
                <button
                  v-for="item in quickStarters"
                  :key="item.label"
                  type="button"
                  class="w-full flex items-start gap-3 p-3 rounded-lg border border-border bg-bg-panel hover:bg-bg-sunken/70 text-left transition-colors cursor-pointer"
                  @click="startWithPrompt(item.prompt, item.category)"
                >
                  <span class="flex items-center justify-center size-8 rounded-md bg-primary-bg text-primary shrink-0">
                    <UIcon :name="item.icon" class="size-4" />
                  </span>
                  <div class="min-w-0">
                    <div class="text-xs font-semibold text-text">{{ item.label }}</div>
                    <div class="text-[11px] text-text-secondary mt-0.5">{{ item.desc }}</div>
                  </div>
                </button>
              </div>
            </div>

            <div class="flex gap-2 pt-1">
              <UButton
                color="primary"
                size="sm"
                icon="i-lucide-sparkles"
                class="flex-1 justify-center"
                @click="startNewConversation"
              >
                向 AI 提问
              </UButton>
              <UButton
                color="neutral"
                variant="outline"
                size="sm"
                icon="i-lucide-ticket"
                class="flex-1 justify-center"
                @click="openNewTicketModal"
              >
                给平台/团队发工单
              </UButton>
            </div>
          </div>

          <!-- Tab 2: 对话 -->
          <div v-else-if="activeTab === 'chat'" class="flex-1 min-h-0 flex flex-col">
            <!-- 当前会话信息条 -->
            <div
              v-if="activeTicket"
              class="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-border bg-bg-sunken/40 shrink-0"
            >
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-[11px] font-mono text-text-muted shrink-0">{{ activeTicket.ticket_no }}</span>
                <UBadge :color="supportStatusColor(activeTicket.status)" variant="subtle" size="xs">
                  {{ SUPPORT_STATUS_LABELS[activeTicket.status] }}
                </UBadge>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <UButton
                  v-if="activeTicket.status === 'ai_handling'"
                  size="xs"
                  color="warning"
                  variant="soft"
                  icon="i-lucide-user-round-check"
                  @click="openEscalateDialog"
                >
                  转人工
                </UButton>
                <UButton
                  v-if="activeTicket.status !== 'closed'"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  :loading="closing"
                  @click="handleCloseTicket"
                >
                  结束
                </UButton>
              </div>
            </div>

            <!-- 消息流 -->
            <div ref="chatScrollEl" class="flex-1 overflow-y-auto px-3.5 py-3 space-y-3">
              <div v-if="!activeTicket" class="py-8 text-center space-y-2">
                <p class="text-sm font-medium text-text">有什么可以帮你的？</p>
                <p class="text-xs text-text-secondary">
                  直接描述你的问题，AI 会结合站内文档解答；随时可一键转交人工处理。
                </p>
              </div>

              <template v-else>
                <div
                  v-for="msg in activeTicket.messages"
                  :key="msg.id"
                  class="flex flex-col gap-1"
                  :class="msg.sender_type === 'user' ? 'items-end' : 'items-start'"
                >
                  <div
                    v-if="msg.sender_type === 'system'"
                    class="w-full text-center text-[11px] text-text-muted bg-bg-sunken/60 rounded-md px-2.5 py-1.5"
                  >
                    {{ msg.content }}
                  </div>
                  <div
                    v-else
                    class="max-w-[88%] rounded-xl px-3 py-2 text-xs leading-relaxed"
                    :class="msg.sender_type === 'user'
                      ? 'bg-primary text-white rounded-br-sm'
                      : msg.sender_type === 'admin'
                      ? 'bg-emerald-500/10 border border-emerald-500/25 text-text rounded-bl-sm'
                      : 'bg-bg-sunken border border-border/70 text-text rounded-bl-sm'"
                  >
                    <div
                      v-if="msg.sender_type === 'admin' || msg.sender_type === 'ai'"
                      class="flex items-center gap-1.5 mb-1 text-[10px] font-medium text-text-muted"
                    >
                      <UIcon
                        :name="msg.sender_type === 'admin' ? 'i-lucide-shield-check' : 'i-lucide-sparkles'"
                        class="size-3"
                      />
                      <span>{{ msg.sender_type === 'admin' ? (msg.sender_username || '人工客服') : 'AI 客服' }}</span>
                    </div>

                    <div v-if="msg.sender_type === 'user'" class="whitespace-pre-wrap break-words">
                      {{ msg.content }}
                    </div>
                    <MarkdownRenderer v-else :content="msg.content" class="text-xs prose-sm" />

                    <!-- 白名单引用来源 -->
                    <div v-if="msg.citations?.length" class="mt-2 pt-2 border-t border-border/60 space-y-1">
                      <div class="text-[10px] font-medium text-text-muted">参考文档</div>
                      <div class="flex flex-wrap gap-1">
                        <a
                          v-for="cite in msg.citations"
                          :key="cite.id"
                          :href="isSafeSupportDocUrl(cite.doc_url) ? cite.doc_url : undefined"
                          target="_blank"
                          rel="noopener noreferrer"
                          class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-bg-panel border border-border text-[11px] text-primary hover:underline max-w-full truncate"
                        >
                          <UIcon name="i-lucide-book-open" class="size-3 shrink-0" />
                          <span class="truncate">{{ cite.title }}</span>
                        </a>
                      </div>
                    </div>

                    <!-- AI 提议的代理操作卡片（敏感操作强制二次确认） -->
                    <div
                      v-if="msg.suggested_actions?.some((a) => a.type === 'execute_action')"
                      class="mt-2 space-y-2"
                    >
                      <div
                        v-for="act in msg.suggested_actions.filter((a) => a.type === 'execute_action')"
                        :key="act.id || act.label"
                        class="rounded-lg border p-2.5 space-y-1.5 bg-bg-panel"
                        :class="act.risk_level === 'danger'
                          ? 'border-error-text/40'
                          : act.requires_confirmation
                          ? 'border-amber-500/40'
                          : 'border-primary/30'"
                      >
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-xs font-semibold text-text flex items-center gap-1.5">
                            <UIcon
                              :name="act.risk_level === 'danger' ? 'i-lucide-alert-triangle' : 'i-lucide-wand-sparkles'"
                              class="size-3.5"
                              :class="act.risk_level === 'danger' ? 'text-error-text' : 'text-primary'"
                            />
                            <span>{{ act.label }}</span>
                          </span>
                          <UBadge
                            v-if="act.executed_at"
                            color="success"
                            variant="subtle"
                            size="xs"
                          >
                            已执行
                          </UBadge>
                          <UBadge
                            v-else-if="act.requires_confirmation"
                            :color="act.risk_level === 'danger' ? 'error' : 'warning'"
                            variant="subtle"
                            size="xs"
                          >
                            {{ act.risk_level === 'danger' ? '高危 · 需确认' : '需确认' }}
                          </UBadge>
                        </div>
                        <p v-if="act.description" class="text-[11px] text-text-secondary">
                          {{ act.description }}
                        </p>
                        <p v-if="act.execution_summary" class="text-[11px] text-emerald-600 dark:text-emerald-400">
                          {{ act.execution_summary }}
                        </p>
                        <div v-else class="pt-0.5">
                          <UButton
                            size="xs"
                            :color="act.risk_level === 'danger' ? 'error' : act.requires_confirmation ? 'warning' : 'primary'"
                            :loading="executingActionId === act.id"
                            @click="triggerProposedAction(msg.id, act)"
                          >
                            {{ act.requires_confirmation ? '核对并确认执行' : '立即执行' }}
                          </UButton>
                        </div>
                      </div>
                    </div>

                    <!-- 快捷动作芯片 -->
                    <div
                      v-if="msg.suggested_actions?.some((a) => a.type !== 'execute_action')"
                      class="mt-2 flex flex-wrap gap-1.5"
                    >
                      <UButton
                        v-for="(act, idx) in msg.suggested_actions.filter((a) => a.type !== 'execute_action')"
                        :key="idx"
                        size="xs"
                        :color="act.type === 'escalate' || act.type === 'appeal' ? 'warning' : 'neutral'"
                        variant="soft"
                        @click="handleActionChip(act)"
                      >
                        {{ act.label }}
                      </UButton>
                    </div>

                    <!-- AI 回答反馈 -->
                    <div
                      v-if="msg.sender_type === 'ai'"
                      class="mt-2 flex items-center justify-between gap-2 text-[10px] text-text-muted"
                    >
                      <span>{{ formatTime(msg.created_at) }}</span>
                      <div class="flex items-center gap-1">
                        <UButton
                          size="xs"
                          :color="feedbackState[msg.id] === 'helpful' ? 'success' : 'neutral'"
                          variant="ghost"
                          icon="i-lucide-thumbs-up"
                          aria-label="有帮助"
                          @click="handleFeedback(msg.id, 'helpful')"
                        />
                        <UButton
                          size="xs"
                          :color="feedbackState[msg.id] === 'unhelpful' ? 'error' : 'neutral'"
                          variant="ghost"
                          icon="i-lucide-thumbs-down"
                          aria-label="没解决"
                          @click="handleFeedback(msg.id, 'unhelpful')"
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </template>

              <div v-if="sending" class="flex items-center gap-2 text-xs text-text-muted px-2">
                <UIcon name="i-lucide-loader-circle" class="size-3.5 animate-spin" />
                <span>正在处理你的消息...</span>
              </div>
            </div>

            <!-- 点踩后引导转人工条 -->
            <div
              v-if="showEscalationBanner && activeTicket?.status === 'ai_handling'"
              class="flex items-center justify-between gap-2 px-3.5 py-2 bg-amber-500/10 border-t border-amber-500/20 text-xs shrink-0"
            >
              <span class="text-amber-800 dark:text-amber-200">AI 未解决你的问题？</span>
              <UButton size="xs" color="warning" @click="openEscalateDialog">一键转人工</UButton>
            </div>

            <!-- 输入框 -->
            <div class="p-3 border-t border-border bg-bg-panel shrink-0">
              <div v-if="activeTicket?.status === 'closed'" class="flex items-center justify-between gap-2 text-xs">
                <span class="text-text-muted">该工单已关闭</span>
                <UButton size="xs" color="primary" @click="startNewConversation">新建咨询</UButton>
              </div>
              <div v-else class="flex items-end gap-2">
                <UTextarea
                  v-model="chatInput"
                  :rows="2"
                  autoresize
                  :maxrows="4"
                  placeholder="输入你的问题（Enter 发送，Shift+Enter 换行）"
                  class="flex-1"
                  @keydown.enter.exact.prevent="handleSend"
                />
                <UButton
                  color="primary"
                  size="sm"
                  icon="i-lucide-send"
                  :loading="sending"
                  :disabled="!chatInput.trim()"
                  aria-label="发送消息"
                  @click="handleSend"
                />
              </div>
            </div>
          </div>

          <!-- Tab 3: 我的工单 -->
          <div v-else class="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold text-text-muted">我的会话与工单</span>
              <UButton size="xs" color="primary" variant="soft" icon="i-lucide-plus" @click="startNewConversation">
                新建
              </UButton>
            </div>
            <div v-if="ticketsLoading" class="py-10 text-center text-xs text-text-muted">加载中...</div>
            <div v-else-if="tickets.length === 0" class="py-10 text-center text-xs text-text-muted">
              暂无历史会话或工单
            </div>
            <button
              v-for="item in tickets"
              :key="item.id"
              type="button"
              class="w-full text-left p-3 rounded-lg border border-border bg-bg-panel hover:bg-bg-sunken/70 transition-colors space-y-1.5 cursor-pointer"
              @click="openTicket(item.id)"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold text-text truncate">{{ item.subject }}</span>
                <span
                  v-if="item.user_unread_count > 0"
                  class="inline-flex items-center justify-center min-w-4 h-4 px-1 rounded-full bg-error-text text-white text-[10px] font-bold shrink-0"
                >
                  {{ item.user_unread_count }}
                </span>
              </div>
              <div class="flex items-center justify-between gap-2 text-[11px] text-text-muted">
                <div class="flex items-center gap-1.5">
                  <span class="font-mono">{{ item.ticket_no }}</span>
                  <UBadge :color="supportStatusColor(item.status)" variant="subtle" size="xs">
                    {{ SUPPORT_STATUS_LABELS[item.status] }}
                  </UBadge>
                </div>
                <span>{{ formatTime(item.updated_at) }}</span>
              </div>
            </button>
          </div>
        </div>

        <!-- 底部导航栏 -->
        <nav
          v-if="isLoggedIn"
          aria-label="客服面板切换"
          class="grid grid-cols-3 border-t border-border bg-bg-panel shrink-0"
        >
          <button
            type="button"
            class="flex flex-col items-center justify-center gap-0.5 py-2 text-[11px] transition-colors cursor-pointer"
            :class="activeTab === 'home' ? 'text-primary font-semibold' : 'text-text-secondary hover:text-text'"
            @click="activeTab = 'home'"
          >
            <UIcon name="i-lucide-home" class="size-4" />
            <span>首页</span>
          </button>
          <button
            type="button"
            class="flex flex-col items-center justify-center gap-0.5 py-2 text-[11px] transition-colors cursor-pointer"
            :class="activeTab === 'chat' ? 'text-primary font-semibold' : 'text-text-secondary hover:text-text'"
            @click="activeTab = 'chat'"
          >
            <UIcon name="i-lucide-message-square" class="size-4" />
            <span>对话</span>
          </button>
          <button
            type="button"
            class="relative flex flex-col items-center justify-center gap-0.5 py-2 text-[11px] transition-colors cursor-pointer"
            :class="activeTab === 'tickets' ? 'text-primary font-semibold' : 'text-text-secondary hover:text-text'"
            @click="activeTab = 'tickets'; refreshTickets()"
          >
            <UIcon name="i-lucide-inbox" class="size-4" />
            <span>工单</span>
            <span
              v-if="unreadCount > 0"
              class="absolute top-1.5 right-7 size-2 rounded-full bg-error-text"
            />
          </button>
        </nav>
      </section>
    </Transition>

    <!-- 悬浮启动按钮 -->
    <button
      type="button"
      class="relative flex items-center justify-center size-12 rounded-full bg-primary text-white shadow-modal hover:brightness-110 transition-all cursor-pointer"
      :aria-label="support.drawerOpen.value ? '收起智能客服' : '打开智能客服'"
      @click="support.toggleDrawer()"
    >
      <UIcon :name="support.drawerOpen.value ? 'i-lucide-chevron-down' : 'i-lucide-headset'" class="size-5.5" />
      <span
        v-if="!support.drawerOpen.value && unreadCount > 0"
        class="absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-error-text text-white text-[10px] font-bold flex items-center justify-center"
      >
        {{ unreadCount > 99 ? '99+' : unreadCount }}
      </span>
    </button>

    <!-- 转人工确认弹窗 -->
    <UModal v-model:open="escalateModalOpen" title="转交人工客服"
      description="将保留当前全部对话记录并自动生成工单摘要。">
      <template #body>
        <div class="space-y-4">
          <div v-if="teams.length > 0" class="space-y-1.5">
            <label class="text-xs font-medium text-text">发送对象（平台或你加入的团队）</label>
            <USelect v-model="escalateTargetTeam" :items="teamTargetItems" class="w-full" />
          </div>
          <div class="space-y-1.5">
            <label class="text-xs font-medium text-text">问题分类</label>
            <USelect v-model="escalateCategory" :items="categoryItems" class="w-full" />
          </div>
          <div class="space-y-1.5">
            <label class="text-xs font-medium text-text">补充说明（可选）</label>
            <UTextarea
              v-model="escalateReason"
              :rows="3"
              placeholder="可补充提交 ID、报错截图说明或希望管理员重点查看的内容"
              class="w-full"
            />
          </div>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton color="neutral" variant="outline" @click="escalateModalOpen = false">取消</UButton>
          <UButton color="primary" :loading="escalating" @click="confirmEscalate">确认提交工单</UButton>
        </div>
      </template>
    </UModal>

    <!-- 直接给平台 / 团队发工单弹窗 -->
    <UModal
      v-model:open="newTicketModalOpen"
      title="提交人工工单"
      description="可选择发送给平台官方客服，或直接发送给你已加入的团队管理员。"
    >
      <template #body>
        <div class="space-y-3">
          <div class="space-y-1.5">
            <label class="text-xs font-medium text-text">接收对象</label>
            <USelect v-model="newTicketTargetTeam" :items="teamTargetItems" class="w-full" />
          </div>
          <div class="space-y-1.5">
            <label class="text-xs font-medium text-text">工单分类</label>
            <USelect v-model="newTicketCategory" :items="categoryItems" class="w-full" />
          </div>
          <div class="space-y-1.5">
            <label class="text-xs font-medium text-text">标题（可选，留空自动提取）</label>
            <UInput v-model="newTicketSubject" placeholder="简明描述你的问题或诉求" class="w-full" />
          </div>
          <div class="space-y-1.5">
            <label class="text-xs font-medium text-text">详细内容 *</label>
            <UTextarea
              v-model="newTicketContent"
              :rows="4"
              placeholder="请描述遇到的问题、题目/作业编号或复现步骤..."
              class="w-full"
            />
          </div>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton color="neutral" variant="outline" @click="newTicketModalOpen = false">取消</UButton>
          <UButton
            color="primary"
            :loading="creatingTicket"
            :disabled="newTicketContent.trim().length < 2"
            @click="submitDirectTicket"
          >
            发送工单
          </UButton>
        </div>
      </template>
    </UModal>

    <!-- 敏感代理操作二次确认弹窗 -->
    <UModal
      v-model:open="actionConfirmOpen"
      :title="pendingAction?.action.risk_level === 'danger' ? '高危操作二次确认' : '确认由 AI 代你执行此操作'"
      description="以下操作将以你本人账号身份执行，请仔细核对影响范围后再确认。"
    >
      <template #body>
        <div v-if="pendingAction" class="space-y-3 text-xs">
          <div class="rounded-lg border border-border bg-bg-sunken/50 p-3 space-y-1.5">
            <div class="font-semibold text-text">{{ pendingAction.action.label }}</div>
            <p v-if="pendingAction.action.description" class="text-text-secondary">
              {{ pendingAction.action.description }}
            </p>
            <pre
              v-if="pendingAction.action.params && Object.keys(pendingAction.action.params).length > 0"
              class="mt-2 p-2 rounded bg-bg-panel border border-border text-[11px] overflow-x-auto whitespace-pre-wrap"
            >{{ JSON.stringify(pendingAction.action.params, null, 2) }}</pre>
          </div>
          <UAlert
            v-if="pendingAction.action.risk_level === 'danger'"
            color="error"
            variant="subtle"
            icon="i-lucide-alert-triangle"
            title="此操作不可撤销，请确认无误后再继续。"
          />
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton color="neutral" variant="outline" @click="actionConfirmOpen = false">取消</UButton>
          <UButton
            v-if="pendingAction"
            :color="pendingAction.action.risk_level === 'danger' ? 'error' : 'primary'"
            :loading="executingActionId === pendingAction.action.id"
            @click="runActionExecution(pendingAction.messageId, pendingAction.action, true)"
          >
            确认执行
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
