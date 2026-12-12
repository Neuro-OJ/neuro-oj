<script setup lang="ts">
import { extractApiError } from '~/utils/server/apiError';
import { useToast } from '~/composables/useToast';
import type { CreateNodeResult, JudgeNodeStatus, JudgeNodeView, OfficialJudgeImagePool } from '~/types/judge-nodes';

definePageMeta({
  layout: 'admin',
  middleware: 'admin',
});

const { isLoggedIn } = useAuth();
useRequireLogin();

const { api } = useApi();
const { toast } = useToast();

const nodes = ref<JudgeNodeView[]>([]);
const loading = ref(true);
const loadError = ref('');

async function loadNodes() {
  if (!isLoggedIn.value) return;
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.get<{ data: JudgeNodeView[] }>('/api/v1/admin/judge-nodes', { silent: true });
    nodes.value = res.data;
  } catch (err: unknown) {
    loadError.value = extractApiError(err).message;
  } finally {
    loading.value = false;
  }
}

watch(isLoggedIn, (val) => {
  if (val) loadNodes();
}, { immediate: true });

// 新建平台节点
const JUDGE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/;
const showCreateModal = ref(false);
const createName = ref('');
const createSlug = ref('');
const createDesc = ref('');
const createScope = ref<'global' | 'domains'>('global');
const creating = ref(false);
const createError = ref('');
const createdResult = ref<CreateNodeResult | null>(null);

function openCreate() {
  createName.value = '';
  createSlug.value = '';
  createDesc.value = '';
  createScope.value = 'global';
  createError.value = '';
  createdResult.value = null;
  showCreateModal.value = true;
}

async function handleCreate() {
  if (!createName.value.trim()) {
    createError.value = '请输入节点名称';
    return;
  }
  const trimmedSlug = createSlug.value.trim();
  if (trimmedSlug && !JUDGE_SLUG_RE.test(trimmedSlug)) {
    createError.value = '节点 slug 仅限 2–40 位 ASCII 字母、数字、.、_、-，且须以字母或数字开头';
    return;
  }
  creating.value = true;
  createError.value = '';
  try {
    const res = await api.post<{ data: CreateNodeResult }>('/api/v1/admin/judge-nodes', {
      name: createName.value.trim(),
      ...(trimmedSlug ? { slug: trimmedSlug } : {}),
      description: createDesc.value.trim(),
      scope: createScope.value,
    });
    createdResult.value = res.data;
    toast.success('平台评测机节点已创建');
    await loadNodes();
  } catch (err: unknown) {
    createError.value = extractApiError(err).message;
  } finally {
    creating.value = false;
  }
}

async function toggleGlobal(node: JudgeNodeView) {
  try {
    await api.put(`/api/v1/admin/judge-nodes/${node.id}/global`, {
      enabled: node.scope !== 'global',
    });
    toast.success(node.scope === 'global' ? '已取消全平台通用权限' : '已设为全平台通用节点');
    await loadNodes();
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  }
}

// 管理抽屉
const activeNode = ref<JudgeNodeView | null>(null);
const showDrawer = ref(false);
const editSlug = ref('');
const editStatus = ref<Exclude<JudgeNodeStatus, 'pending'>>('active');
const editStatusTouched = ref(false);
const editMaxConcurrent = ref('');
const editDraining = ref(false);
const editPools = ref<OfficialJudgeImagePool[]>(['oi-native', 'ai']);
const saving = ref(false);

function openDrawer(node: JudgeNodeView) {
  activeNode.value = node;
  editSlug.value = node.slug;
  editStatus.value = node.status === 'pending' ? 'active' : node.status;
  editStatusTouched.value = false;
  editMaxConcurrent.value = node.runtime_overrides.max_concurrent != null
    ? String(node.runtime_overrides.max_concurrent)
    : '';
  editDraining.value = Boolean(node.runtime_overrides.draining);
  editPools.value = node.runtime_overrides.enabled_pools?.length
    ? [...node.runtime_overrides.enabled_pools]
    : ['oi-native', 'ai'];
  showDrawer.value = true;
}

async function saveDrawer() {
  if (!activeNode.value || saving.value) return;
  const trimmedSlug = editSlug.value.trim();
  if (!JUDGE_SLUG_RE.test(trimmedSlug)) {
    toast.error('节点 slug 仅限 2–40 位 ASCII 字母、数字、.、_、-，且须以字母或数字开头');
    return;
  }
  saving.value = true;
  try {
    const maxRaw = String(editMaxConcurrent.value ?? '').trim();
    const maxC = maxRaw ? Number(maxRaw) : null;
    if (maxC !== null && (!Number.isInteger(maxC) || maxC < 1)) {
      toast.error('远程并发上限须为大于等于 1 的整数');
      return;
    }
    const statusChanged = editStatusTouched.value && editStatus.value !== activeNode.value.status;
    await api.patch(`/api/v1/admin/judge-nodes/${activeNode.value.id}`, {
      slug: trimmedSlug,
      ...(statusChanged ? { status: editStatus.value } : {}),
      runtime_overrides: {
        max_concurrent: maxC,
        enabled_pools: editPools.value,
        draining: editDraining.value,
      },
    });
    toast.success('节点运营配置已保存');
    showDrawer.value = false;
    await loadNodes();
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  } finally {
    saving.value = false;
  }
}

async function rotateToken(node: JudgeNodeView) {
  try {
    const res = await api.post<{ data: CreateNodeResult }>(
      `/api/v1/admin/judge-nodes/${node.id}/rotate-token`,
      {},
    );
    createdResult.value = res.data;
    showDrawer.value = false;
    showCreateModal.value = true;
    toast.success('节点令牌已轮换');
    await loadNodes();
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  }
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success('已复制到剪贴板');
  } catch {
    toast.error('复制失败，请手动复制');
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <AdminPageHeader
      title="全局评测机节点管理"
      description="查看全站官方内置节点与各域自建外部节点，控制全平台通用范围、远程排空、并发限流与应急吊销。"
    >
      <template #actions>
        <UButton color="neutral" variant="outline" size="sm" :loading="loading" @click="loadNodes">
          <UIcon name="i-lucide-refresh-cw" class="size-4" />
          刷新
        </UButton>
        <UButton color="primary" size="sm" @click="openCreate">
          <UIcon name="i-lucide-plus" class="size-4" />
          新增平台节点
        </UButton>
      </template>
    </AdminPageHeader>

    <UAlert v-if="loadError" color="error" variant="subtle" :title="loadError" />

    <div v-if="loading" class="rounded-xl border border-border bg-bg-panel p-8 text-center text-sm text-text-muted">
      正在加载全站评测机...
    </div>

    <div v-else-if="nodes.length === 0"
      class="rounded-xl border border-dashed border-border bg-bg-panel p-8 text-center text-sm text-text-muted">
      暂无已注册评测机节点。
    </div>

    <div v-else class="grid gap-3">
      <div
        v-for="node in nodes"
        :key="node.id"
        class="rounded-xl border border-border bg-bg-panel p-4 space-y-3"
      >
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="inline-block size-2.5 rounded-full"
                :class="node.online ? 'bg-signal' : 'bg-text-muted'" />
              <span class="text-sm font-semibold text-text">{{ node.name }}</span>
              <code class="rounded bg-bg-sunken px-1.5 py-0.5 text-11px font-mono text-text-secondary">
                {{ node.slug }} @ {{ node.owner_type === 'platform' ? 'platform' : (node.owner_domain_slug || 'domain') }}
              </code>
              <UBadge :color="node.owner_type === 'platform' ? 'info' : 'neutral'" variant="subtle" size="xs">
                {{ node.owner_type === 'platform' ? '平台官方' : `归属域：${node.owner_domain_slug || node.owner_domain_id}` }}
              </UBadge>
              <UBadge :color="node.scope === 'global' ? 'primary' : 'neutral'" variant="outline" size="xs">
                {{ node.scope === 'global' ? '全平台通用' : `定向域授权 (${node.grants.filter((g) => g.grant_status === 'active').length})` }}
              </UBadge>
              <UBadge
                :color="node.status === 'active' ? 'success' : node.status === 'draining' ? 'warning' : 'error'"
                variant="subtle"
                size="xs"
              >
                {{ node.status }}
              </UBadge>
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
              <span>版本：{{ node.judge_version || '未连接' }}</span>
              <span>IP：{{ node.last_ip || '-' }}</span>
              <span>
                负载：{{ node.reported_capabilities.active_tasks ?? 0 }} /
                {{ node.runtime_overrides.max_concurrent ?? node.reported_capabilities.max_concurrent ?? '-' }}
              </span>
              <span>就绪池：{{ node.image_compliance.readyPools.join('、') || '镜像未就绪' }}</span>
              <span v-if="node.last_seen_at">心跳：{{ new Date(node.last_seen_at).toLocaleString('zh-CN') }}</span>
            </div>
          </div>

          <div class="flex items-center gap-2">
            <UButton size="xs" color="neutral" variant="outline" @click="toggleGlobal(node)">
              {{ node.scope === 'global' ? '取消全平台通用' : '设为全平台通用' }}
            </UButton>
            <UButton size="xs" color="primary" variant="outline" @click="openDrawer(node)">
              运营控制
            </UButton>
          </div>
        </div>
      </div>
    </div>

    <UModal
      v-model:open="showCreateModal"
      :title="createdResult ? '平台评测机部署凭据（仅展示一次）' : '新增平台评测机节点'"
      :unmount-on-hide="true"
    >
      <template #body>
        <div v-if="!createdResult" class="space-y-4">
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">节点名称 *</label>
            <UInput v-model="createName" placeholder="例如：官方兜底评测机 #2" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">节点标识（slug）</label>
            <UInput v-model="createSlug" placeholder="留空自动生成，如 official-node-2" />
            <span class="text-11px text-text-muted">仅限 2–40 位 ASCII 字母、数字、.、_、-</span>
          </div>
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">备注</label>
            <UInput v-model="createDesc" placeholder="可选" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">服务范围</label>
            <USelect
              v-model="createScope"
              :items="[
                { label: '全平台通用（global）', value: 'global' },
                { label: '仅指定授权域（domains）', value: 'domains' },
              ]"
            />
          </div>
          <p v-if="createError" class="text-xs text-error-text">{{ createError }}</p>
        </div>

        <div v-else class="space-y-3 text-xs">
          <UAlert color="warning" variant="subtle" title="请妥善保存令牌，关闭后不再展示明文。" />
          <div class="space-y-1">
            <div class="flex justify-between font-medium">
              <span>官方镜像拉取命令</span>
              <UButton size="xs" variant="ghost"
                @click="copyText(createdResult.deploy_commands.pull_images.join('\n'))">复制</UButton>
            </div>
            <pre
              class="overflow-x-auto rounded-md bg-bg-dark text-text-on-dark p-3 font-mono text-11px">{{ createdResult.deploy_commands.pull_images.join('\n') }}</pre>
          </div>
          <div class="space-y-1">
            <div class="flex justify-between font-medium">
              <span>Docker 启动命令</span>
              <UButton size="xs" variant="ghost"
                @click="copyText(createdResult.deploy_commands.docker_run)">复制</UButton>
            </div>
            <pre
              class="overflow-x-auto rounded-md bg-bg-dark text-text-on-dark p-3 font-mono text-11px whitespace-pre-wrap">{{ createdResult.deploy_commands.docker_run }}</pre>
          </div>
        </div>
      </template>
      <template #footer>
        <template v-if="!createdResult">
          <UButton color="neutral" variant="ghost" @click="showCreateModal = false">取消</UButton>
          <UButton color="primary" :loading="creating" @click="handleCreate">创建节点</UButton>
        </template>
        <UButton v-else color="primary" @click="showCreateModal = false">完成</UButton>
      </template>
    </UModal>

    <AdminEditPanel
      :open="showDrawer"
      :title="`节点运营控制：${activeNode?.name ?? ''}`"
      :loading="saving"
      save-text="保存"
      @close="showDrawer = false"
      @save="saveDrawer"
    >
      <div v-if="activeNode" class="space-y-4">
        <div class="flex flex-col gap-1">
          <label class="text-xs font-medium text-text">节点标识（slug）</label>
          <UInput v-model="editSlug" placeholder="如 official-builtin" />
          <span class="text-11px text-text-muted">仅限 2–40 位 ASCII 字母、数字、.、_、-</span>
        </div>
        <div class="flex flex-col gap-1">
          <label class="text-xs font-medium text-text">状态</label>
          <USelect
            v-model="editStatus"
            :items="[
              { label: 'active', value: 'active' },
              { label: 'draining', value: 'draining' },
              { label: 'disabled', value: 'disabled' },
              { label: 'revoked', value: 'revoked' },
            ]"
            @update:model-value="editStatusTouched = true"
          />
        </div>
        <div class="flex flex-col gap-1">
          <label class="text-xs font-medium text-text">远程并发上限</label>
          <UInput v-model="editMaxConcurrent" type="number" min="1" placeholder="留空按本地上限" />
        </div>
        <div class="flex items-center justify-between rounded-lg border border-border px-3 py-2">
          <span class="text-xs text-text">排空模式</span>
          <USwitch v-model="editDraining" />
        </div>
        <div class="flex flex-col gap-1.5">
          <label class="text-xs font-medium text-text">远程启用资源池</label>
          <div class="flex gap-2">
            <UButton
              size="xs"
              :color="editPools.includes('oi-native') ? 'primary' : 'neutral'"
              :variant="editPools.includes('oi-native') ? 'solid' : 'outline'"
              @click="editPools = editPools.includes('oi-native') ? editPools.filter((p) => p !== 'oi-native') : [...editPools, 'oi-native']"
            >
              oi-native
            </UButton>
            <UButton
              size="xs"
              :color="editPools.includes('ai') ? 'primary' : 'neutral'"
              :variant="editPools.includes('ai') ? 'solid' : 'outline'"
              @click="editPools = editPools.includes('ai') ? editPools.filter((p) => p !== 'ai') : [...editPools, 'ai']"
            >
              ai
            </UButton>
          </div>
        </div>
        <UButton size="xs" color="warning" variant="outline" @click="rotateToken(activeNode)">
          轮换节点令牌
        </UButton>
      </div>
    </AdminEditPanel>
  </div>
</template>
