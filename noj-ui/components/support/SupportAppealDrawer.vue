<script setup lang="ts">
import MarkdownRenderer from '~/components/shared/MarkdownRenderer.vue';
import { useToast } from '~/composables/useToast';
import { extractApiError } from '~/utils/server/apiError';
import { type BanAppealStateView, SUPPORT_STATUS_LABELS, supportStatusColor } from '~/utils/support';

const props = defineProps<{
  open: boolean;
  appealToken: string;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
}>();

const { toast } = useToast();
const support = useSupport();

const state = ref<BanAppealStateView | null>(null);
const loading = ref(false);
const loadError = ref('');
const chatInput = ref('');
const sending = ref(false);
const submitReason = ref('');
const submitting = ref(false);
const submitConfirmOpen = ref(false);

const modalOpen = computed({
  get: () => props.open,
  set: (val: boolean) => emit('update:open', val),
});

const alreadySubmitted = computed(
  () => Boolean(state.value?.ticket && state.value.ticket.status !== 'ai_handling'),
);

const isClosed = computed(() => state.value?.ticket?.status === 'closed');

async function loadState() {
  if (!props.appealToken) return;
  loading.value = true;
  loadError.value = '';
  try {
    state.value = await support.getBanAppeal(props.appealToken);
  } catch (err) {
    loadError.value = extractApiError(err).message;
  } finally {
    loading.value = false;
  }
}

async function handleSend() {
  const text = chatInput.value.trim();
  if (!text || sending.value || !props.appealToken) return;
  chatInput.value = '';
  sending.value = true;
  try {
    state.value = await support.sendBanAppealMessage(props.appealToken, text);
  } catch (err) {
    chatInput.value = text;
    toast.error(extractApiError(err).message);
  } finally {
    sending.value = false;
  }
}

async function handleSubmitAppeal() {
  if (submitting.value || !props.appealToken) return;
  submitting.value = true;
  try {
    state.value = await support.submitBanAppeal(
      props.appealToken,
      submitReason.value.trim() || undefined,
    );
    submitConfirmOpen.value = false;
    submitReason.value = '';
    toast.success(`封禁申诉已提交，工单号 ${state.value.ticket?.ticket_no ?? ''}`);
  } catch (err) {
    toast.error(extractApiError(err).message);
  } finally {
    submitting.value = false;
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) void loadState();
  },
  { immediate: true },
);
</script>

<template>
  <UModal
    v-model:open="modalOpen"
    title="账号封禁 AI 客服与申诉通道"
    description="受限模式仅用于了解封禁规则与提交人工复核申诉，不会恢复站内常规访问权限。"
  >
    <template #body>
      <div class="space-y-4">
        <div v-if="loading" class="py-10 text-center text-xs text-text-muted">加载封禁与申诉状态中...</div>
        <UAlert v-else-if="loadError" color="error" variant="subtle" :title="loadError" />

        <template v-else-if="state">
          <!-- 封禁信息摘要 -->
          <div class="rounded-lg border border-error-text/30 bg-error-text/5 p-3 space-y-1 text-xs">
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold text-error-text flex items-center gap-1.5">
                <UIcon name="i-lucide-ban" class="size-4" />
                <span>账号 {{ state.username }} 当前处于封禁状态</span>
              </span>
              <UBadge v-if="state.ticket" :color="supportStatusColor(state.ticket.status)" variant="subtle" size="xs">
                {{ SUPPORT_STATUS_LABELS[state.ticket.status] }}
              </UBadge>
            </div>
            <div class="text-text-secondary">
              原因：{{ state.ban.reason || '未填写具体说明' }}
            </div>
            <div class="text-text-muted">
              解封时间：{{ state.ban.banned_until || '永久封禁（需人工复核解除）' }}
            </div>
          </div>

          <!-- 申诉对话流 -->
          <div class="max-h-72 overflow-y-auto space-y-2.5 rounded-lg border border-border bg-bg-sunken/30 p-3">
            <div v-if="!state.ticket || state.ticket.messages.length === 0"
              class="py-6 text-center text-xs text-text-muted">
              你可以先向 AI 客服咨询封禁与申诉要求，也可以直接点击下方按钮提交正式申诉单。
            </div>
            <div
              v-for="msg in state.ticket?.messages ?? []"
              :key="msg.id"
              class="rounded-lg p-2.5 text-xs"
              :class="msg.sender_type === 'user'
                ? 'bg-primary text-white ml-8'
                : msg.sender_type === 'system'
                ? 'bg-bg-panel border border-border text-text-muted text-center'
                : 'bg-bg-panel border border-border mr-6'"
            >
              <div v-if="msg.sender_type === 'user'" class="whitespace-pre-wrap">{{ msg.content }}</div>
              <MarkdownRenderer v-else :content="msg.content" class="text-xs prose-sm" />
            </div>
          </div>

          <!-- 对话输入区（已关闭裁决态隐藏输入框，保留上方管理员最终回复只读展示） -->
          <div v-if="!isClosed" class="flex items-end gap-2">
            <UTextarea
              v-model="chatInput"
              :rows="2"
              :placeholder="alreadySubmitted ? '补充更多申诉说明发给审核管理员...' : '向 AI 客服说明情况或询问申诉流程...'"
              class="flex-1"
              @keydown.enter.exact.prevent="handleSend"
            />
            <UButton
              color="primary"
              size="sm"
              icon="i-lucide-send"
              :loading="sending"
              :disabled="!chatInput.trim()"
              @click="handleSend"
            >
              发送
            </UButton>
          </div>

          <!-- 正式提交申诉表单（未正式提交前展示） -->
          <UAlert
            v-if="isClosed"
            color="neutral"
            variant="subtle"
            icon="i-lucide-info"
            :title="`该封禁申诉（${state.ticket?.ticket_no}）已审结关闭，上方已展示管理员最终回复。`"
          />
          <div v-else-if="!alreadySubmitted" class="pt-2 border-t border-border space-y-2">
            <div v-if="submitConfirmOpen" class="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3">
              <div class="text-xs font-semibold text-text">确认提交正式封禁申诉</div>
              <UTextarea
                v-model="submitReason"
                :rows="3"
                placeholder="请简述申诉理由与自证线索（至少 5 个字，如已有对话可补充总结）"
                class="w-full"
              />
              <div class="flex justify-end gap-2">
                <UButton size="xs" color="neutral" variant="outline" @click="submitConfirmOpen = false">取消</UButton>
                <UButton
                  size="xs"
                  color="warning"
                  :loading="submitting"
                  :disabled="!state.ticket && submitReason.trim().length < 5"
                  @click="handleSubmitAppeal"
                >
                  确认提交给平台管理员
                </UButton>
              </div>
            </div>
            <UButton
              v-else
              color="warning"
              variant="soft"
              block
              size="sm"
              icon="i-lucide-file-check-2"
              @click="submitConfirmOpen = true"
            >
              提交正式封禁申诉单（转交平台管理员复核）
            </UButton>
          </div>
          <UAlert
            v-else
            color="success"
            variant="subtle"
            icon="i-lucide-check-circle"
            :title="`已提交正式申诉单（${state.ticket?.ticket_no}），平台管理员将在后台收件箱处理。`"
          />
        </template>
      </div>
    </template>
  </UModal>
</template>
