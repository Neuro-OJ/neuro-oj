<script setup lang="ts">
import { extractApiError } from '~/utils/server/apiError';
import { useToast } from '~/composables/useToast';
import type {
  CreateNodeResult,
  DomainJudgeNodesPayload,
  DomainJudgeRoutingMode,
  JudgeNodeStatus,
  JudgeNodeView,
  OfficialJudgeImagePool,
} from '~/types/judge-nodes';

definePageMeta({ layout: 'workspace', middleware: ['auth', 'workspace-context'] });

const context = useWorkspace();
const { api } = useApi();
const { toast } = useToast();

const permitted = computed(() => context.can('domain:judges'));
const slug = computed(() => context.slug.value ?? '');
const domainId = computed(() => context.domain.value?.id ?? '');

const loading = ref(true);
const loadError = ref('');
const nodes = ref<JudgeNodeView[]>([]);
const pendingInvitations = ref<DomainJudgeNodesPayload['pending_invitations']>([]);

// 域路由策略草稿
const routingMode = ref<DomainJudgeRoutingMode>('prefer_dedicated');
const fallbackWaitSec = ref(30);
const allowGlobalExternal = ref(false);
const savingPolicy = ref(false);

async function loadAll() {
  if (!permitted.value || !slug.value) {
    loading.value = false;
    return;
  }
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.get<{ data: DomainJudgeNodesPayload }>(
      `/api/v1/domains/${slug.value}/judge-nodes`,
      { silent: true },
    );
    nodes.value = res.data.nodes;
    pendingInvitations.value = res.data.pending_invitations ?? [];
    routingMode.value = res.data.policy.routing_mode;
    fallbackWaitSec.value = res.data.policy.fallback_wait_timeout_sec;
    allowGlobalExternal.value = res.data.policy.allow_global_external_nodes;
  } catch (err: unknown) {
    loadError.value = extractApiError(err).message;
  } finally {
    loading.value = false;
  }
}

watch([permitted, slug], () => {
  loadAll();
}, { immediate: true });

async function savePolicy() {
  if (!slug.value || savingPolicy.value) return;
  savingPolicy.value = true;
  try {
    await api.put(`/api/v1/domains/${slug.value}/judge-policy`, {
      routing_mode: routingMode.value,
      fallback_wait_timeout_sec: Number(fallbackWaitSec.value) || 0,
      allow_global_external_nodes: allowGlobalExternal.value,
    });
    toast.success('域评测机路由策略已保存');
    await loadAll();
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  } finally {
    savingPolicy.value = false;
  }
}

// 新建域专属节点
const JUDGE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/;
const showCreateModal = ref(false);
const createName = ref('');
const createSlug = ref('');
const createDesc = ref('');
const createPools = ref<OfficialJudgeImagePool[]>(['oi-native', 'ai']);
const creating = ref(false);
const createError = ref('');
const createdTokenResult = ref<CreateNodeResult | null>(null);

function openCreateModal() {
  createName.value = '';
  createSlug.value = '';
  createDesc.value = '';
  createPools.value = ['oi-native', 'ai'];
  createError.value = '';
  createdTokenResult.value = null;
  showCreateModal.value = true;
}

function togglePool(list: OfficialJudgeImagePool[], pool: OfficialJudgeImagePool): OfficialJudgeImagePool[] {
  return list.includes(pool) ? list.filter((p) => p !== pool) : [...list, pool];
}

async function handleCreateNode() {
  if (!slug.value || creating.value) return;
  if (!createName.value.trim()) {
    createError.value = '请输入评测机名称';
    return;
  }
  const trimmedSlug = createSlug.value.trim();
  if (trimmedSlug && !JUDGE_SLUG_RE.test(trimmedSlug)) {
    createError.value = '节点 slug 仅限 2–40 位 ASCII 字母、数字、.、_、-，且须以字母或数字开头';
    return;
  }
  if (createPools.value.length === 0) {
    createError.value = '至少启用一个评测资源池';
    return;
  }
  creating.value = true;
  createError.value = '';
  try {
    const res = await api.post<{ data: CreateNodeResult }>(
      `/api/v1/domains/${slug.value}/judge-nodes`,
      {
        name: createName.value.trim(),
        ...(trimmedSlug ? { slug: trimmedSlug } : {}),
        description: createDesc.value.trim(),
        allowed_pools: createPools.value,
      },
    );
    createdTokenResult.value = res.data;
    toast.success('域专属评测机已创建，立即可用（免平台审批）');
    await loadAll();
  } catch (err: unknown) {
    createError.value = extractApiError(err).message;
  } finally {
    creating.value = false;
  }
}

// 节点管理抽屉
const activeNode = ref<JudgeNodeView | null>(null);
const showManageDrawer = ref(false);
const editName = ref('');
const editSlug = ref('');
const editDesc = ref('');
const editStatus = ref<Exclude<JudgeNodeStatus, 'pending'>>('active');
const editStatusTouched = ref(false);
const editMaxConcurrent = ref<string>('');
const editDraining = ref(false);
const editPools = ref<OfficialJudgeImagePool[]>(['oi-native', 'ai']);
const savingNode = ref(false);

const shareTargetSlug = ref('');
const sharePools = ref<OfficialJudgeImagePool[]>(['oi-native', 'ai']);
const sharing = ref(false);

function openManageDrawer(node: JudgeNodeView) {
  activeNode.value = node;
  editName.value = node.name;
  editSlug.value = node.slug;
  editDesc.value = node.description;
  editStatus.value = node.status === 'pending' ? 'active' : node.status;
  editStatusTouched.value = false;
  editMaxConcurrent.value = node.runtime_overrides.max_concurrent != null
    ? String(node.runtime_overrides.max_concurrent)
    : '';
  editDraining.value = Boolean(node.runtime_overrides.draining);
  editPools.value = node.runtime_overrides.enabled_pools?.length
    ? [...node.runtime_overrides.enabled_pools]
    : ['oi-native', 'ai'];
  shareTargetSlug.value = '';
  sharePools.value = ['oi-native', 'ai'];
  showManageDrawer.value = true;
}

async function handleSaveNode() {
  if (!activeNode.value || !slug.value || savingNode.value) return;
  const trimmedEditSlug = editSlug.value.trim();
  if (!JUDGE_SLUG_RE.test(trimmedEditSlug)) {
    toast.error('节点 slug 仅限 2–40 位 ASCII 字母、数字、.、_、-，且须以字母或数字开头');
    return;
  }
  savingNode.value = true;
  try {
    const maxRaw = String(editMaxConcurrent.value ?? '').trim();
    const parsedMax = maxRaw ? Number(maxRaw) : null;
    if (parsedMax !== null && (!Number.isInteger(parsedMax) || parsedMax < 1)) {
      toast.error('远程并发上限须为大于等于 1 的整数');
      return;
    }
    const statusChanged = editStatusTouched.value && editStatus.value !== activeNode.value.status;
    await api.patch(`/api/v1/domains/${slug.value}/judge-nodes/${activeNode.value.id}`, {
      name: editName.value.trim(),
      slug: trimmedEditSlug,
      description: editDesc.value.trim(),
      ...(statusChanged ? { status: editStatus.value } : {}),
      runtime_overrides: {
        max_concurrent: parsedMax,
        enabled_pools: editPools.value,
        draining: editDraining.value,
      },
    });
    toast.success('评测机配置已更新');
    showManageDrawer.value = false;
    await loadAll();
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  } finally {
    savingNode.value = false;
  }
}

async function handleRotateToken(node: JudgeNodeView) {
  if (!slug.value) return;
  try {
    const res = await api.post<{ data: CreateNodeResult }>(
      `/api/v1/domains/${slug.value}/judge-nodes/${node.id}/rotate-token`,
      {},
    );
    createdTokenResult.value = res.data;
    showManageDrawer.value = false;
    showCreateModal.value = true;
    toast.success('令牌已轮换，请立即更新评测机配置');
    await loadAll();
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  }
}

async function handleShareGrant() {
  if (!activeNode.value || !slug.value || !shareTargetSlug.value.trim() || sharing.value) return;
  sharing.value = true;
  try {
    await api.post(`/api/v1/domains/${slug.value}/judge-nodes/${activeNode.value.id}/grants`, {
      target_domain: shareTargetSlug.value.trim(),
      allowed_pools: sharePools.value,
    });
    shareTargetSlug.value = '';
    toast.success('已发起共享授权');
    await loadAll();
    activeNode.value = nodes.value.find((n) => n.id === activeNode.value?.id) ?? null;
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  } finally {
    sharing.value = false;
  }
}

async function handleAcceptInvitation(grantId: string) {
  if (!slug.value) return;
  try {
    await api.post(`/api/v1/domains/${slug.value}/judge-nodes/grants/${grantId}/accept`, {});
    toast.success('已接受共享评测机授权');
    await loadAll();
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  }
}

async function handleRevokeGrant(nodeId: string, targetDomainId: string) {
  if (!slug.value) return;
  try {
    await api.delete(`/api/v1/domains/${slug.value}/judge-nodes/${nodeId}/grants/${targetDomainId}`);
    toast.success('已撤销域授权');
    await loadAll();
    if (activeNode.value?.id === nodeId) {
      activeNode.value = nodes.value.find((n) => n.id === nodeId) ?? null;
    }
  } catch (err: unknown) {
    toast.error(extractApiError(err).message);
  }
}

async function copyText(text: string, label = '命令') {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`已复制${label}`);
  } catch {
    toast.error('复制失败，请手动复制');
  }
}

function sourceBadge(node: JudgeNodeView): { label: string; color: 'primary' | 'info' | 'neutral' } {
  if (node.scope === 'global') return { label: '平台通用', color: 'info' };
  if (node.owner_domain_id === domainId.value) return { label: '本域专属', color: 'primary' };
  return { label: '跨域共用', color: 'neutral' };
}

function isOwnedByCurrentDomain(node: JudgeNodeView): boolean {
  return node.owner_type === 'domain' && node.owner_domain_id === domainId.value;
}

function statusBadge(status: JudgeNodeStatus): { label: string; color: 'success' | 'warning' | 'neutral' | 'error' } {
  switch (status) {
    case 'active':
      return { label: '运行中', color: 'success' };
    case 'pending':
      return { label: '待首次连接', color: 'neutral' };
    case 'draining':
      return { label: '排空中', color: 'warning' };
    case 'disabled':
      return { label: '已停用', color: 'neutral' };
    case 'revoked':
      return { label: '已吊销', color: 'error' };
  }
}

useSeoMeta({ title: '评测机管理 - 域设置' });
</script>

<template>
  <WorkspaceSettingsShell>
    <div v-if="permitted && context.domain.value" class="space-y-6">
      <AdminPageHeader
        title="评测机与调度策略"
        description="接入域专属自建评测机（标准 Docker、纯 HTTPS 出站、免平台审批），支持多域共用与官方标准镜像合规检查。"
        icon="i-lucide-cpu"
      >
        <template #actions>
          <UButton color="neutral" variant="outline" size="sm" :loading="loading" @click="loadAll">
            <UIcon name="i-lucide-refresh-cw" class="size-4" />
            刷新状态
          </UButton>
          <UButton color="primary" size="sm" :disabled="!context.writable.value" @click="openCreateModal">
            <UIcon name="i-lucide-plus" class="size-4" />
            添加本域评测机
          </UButton>
        </template>
      </AdminPageHeader>

      <UAlert v-if="loadError" color="error" variant="subtle" :title="loadError" />

      <!-- 待确认的跨域共享邀请 -->
      <div
        v-if="pendingInvitations.length > 0"
        class="rounded-md border border-warning-border bg-warning-bg p-4 space-y-3"
      >
        <div class="flex items-center gap-2 text-sm font-semibold text-warning-text">
          <UIcon name="i-lucide-mail-open" class="size-4" />
          待确认的共享评测机授权（{{ pendingInvitations.length }}）
        </div>
        <div
          v-for="inv in pendingInvitations"
          :key="inv.id"
          class="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-bg-panel border border-border p-3 text-sm"
        >
          <div>
            <div class="font-medium text-text">
              {{ inv.node_name || inv.node_id }}
              <span v-if="inv.owner_domain_name || inv.owner_domain_slug" class="text-xs font-normal text-text-muted">
                （来自域：{{ inv.owner_domain_name || inv.owner_domain_slug }}）
              </span>
            </div>
            <div class="text-xs text-text-muted mt-0.5">可用资源池：{{ inv.allowed_pools.join('、') }}</div>
          </div>
          <div class="flex gap-2">
            <UButton size="xs" color="primary" :disabled="!context.writable.value"
              @click="handleAcceptInvitation(inv.id)">
              同意接入本域
            </UButton>
            <UButton
              size="xs"
              color="neutral"
              variant="outline"
              :disabled="!context.writable.value"
              @click="handleRevokeGrant(inv.node_id, inv.domain_id)"
            >
              拒绝
            </UButton>
          </div>
        </div>
      </div>

      <!-- 域路由策略卡片 -->
      <section class="rounded-xl border border-border bg-bg-panel p-5 space-y-4">
        <div class="flex items-center justify-between">
          <div>
            <h2 class="text-sm font-semibold text-text">本域评测路由策略</h2>
            <p
              class="text-xs text-text-muted mt-0.5">决定本域提交优先分配给本域专属/共用评测机，还是回退平台兜底评测机。</p>
          </div>
          <UButton size="sm" color="primary" :loading="savingPolicy" :disabled="!context.writable.value"
            @click="savePolicy">
            保存策略
          </UButton>
        </div>

        <div class="grid gap-4 md:grid-cols-3">
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text-secondary">路由模式</label>
            <USelect
              v-model="routingMode"
              :items="[
                { label: '优先专属，忙时回退平台兜底（推荐）', value: 'prefer_dedicated' },
                { label: '仅使用本域专属/共用节点', value: 'dedicated_only' },
                { label: '仅使用平台通用节点', value: 'platform_only' },
              ]"
            />
          </div>
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text-secondary">专属节点繁忙等待回退时间（秒）</label>
            <UInput v-model.number="fallbackWaitSec" type="number" min="0" max="600"
              :disabled="routingMode !== 'prefer_dedicated'" />
          </div>
          <div class="flex items-center justify-between rounded-lg border border-border px-3 py-2">
            <div>
              <div class="text-xs font-medium text-text">允许社区全平台共享节点</div>
              <div class="text-11px text-text-muted">允许被平台管理员设为全平台通用的外部机器承接本域任务</div>
            </div>
            <USwitch v-model="allowGlobalExternal" />
          </div>
        </div>
      </section>

      <!-- 评测机节点列表 -->
      <section class="space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-semibold text-text">可用评测机（{{ nodes.length }}）</h2>
          <span class="text-xs text-text-muted">仅允许运行 NOJ 官方最新正式版镜像（严禁 -rc 与自定义镜像）</span>
        </div>

        <div v-if="loading" class="rounded-xl border border-border bg-bg-panel p-8 text-center text-sm text-text-muted">
          正在加载评测机列表...
        </div>

        <div v-else-if="nodes.length === 0"
          class="rounded-xl border border-dashed border-border bg-bg-panel p-8 text-center space-y-2">
          <p class="text-sm font-medium text-text">暂无专属评测机</p>
          <p
            class="text-xs text-text-muted">您可以点击右上角「添加本域评测机」，在自有 Linux 机器上用标准 Docker 一键接入。</p>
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
                  <span
                    class="inline-block size-2.5 rounded-full"
                    :class="node.online ? 'bg-signal' : 'bg-text-muted'"
                  />
                  <span class="text-sm font-semibold text-text">{{ node.name }}</span>
                  <code class="rounded bg-bg-sunken px-1.5 py-0.5 text-11px font-mono text-text-secondary">
                    {{ node.slug }} @ {{ node.owner_type === 'platform' ? 'platform' : (node.owner_domain_slug || 'domain') }}
                  </code>
                  <UBadge :color="sourceBadge(node).color" variant="subtle" size="xs">
                    {{ sourceBadge(node).label }}
                  </UBadge>
                  <UBadge
                    :color="statusBadge(node.status).color"
                    variant="outline"
                    size="xs"
                  >
                    {{ statusBadge(node.status).label }}
                  </UBadge>
                  <code class="text-11px font-mono text-text-muted">{{ node.token_prefix }}...</code>
                </div>
                <p v-if="node.description" class="text-xs text-text-secondary">{{ node.description }}</p>
                <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
                  <span>版本：{{ node.judge_version || '尚未连接' }}</span>
                  <span>
                    负载：{{ node.reported_capabilities.active_tasks ?? 0 }} /
                    {{ node.runtime_overrides.max_concurrent ?? node.reported_capabilities.max_concurrent ?? '-' }}
                  </span>
                  <span>池：{{ (node.runtime_overrides.enabled_pools ?? node.reported_capabilities.pools ?? []).join('、') || '-' }}</span>
                  <span
                    v-if="node.last_seen_at">最近心跳：{{ new Date(node.last_seen_at).toLocaleString('zh-CN') }}</span>
                </div>
              </div>

              <div class="flex items-center gap-2">
                <UButton
                  v-if="isOwnedByCurrentDomain(node)"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  @click="openManageDrawer(node)"
                >
                  <UIcon name="i-lucide-sliders" class="size-3.5" />
                  管理与共享
                </UButton>
                <UButton
                  v-else-if="node.scope === 'domains'"
                  size="xs"
                  color="error"
                  variant="ghost"
                  @click="handleRevokeGrant(node.id, domainId)"
                >
                  退出共享
                </UButton>
              </div>
            </div>

            <!-- 官方镜像合规清单 -->
            <div class="rounded-lg bg-bg-page border border-border/70 p-3 space-y-2.5">
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium text-text-secondary">
                    官方镜像合规检查（要求版本：{{ node.image_compliance.requiredVersion || '开发模式不限' }}）
                  </span>
                  <UBadge
                    v-if="node.image_compliance.nextVersion && !node.image_compliance.combinedWarmupPullCommand"
                    color="success"
                    variant="subtle"
                    size="xs"
                  >
                    下一版本 {{ node.image_compliance.nextVersion }} 已预拉就绪 ✓
                  </UBadge>
                  <UBadge
                    v-else-if="node.image_compliance.nextVersion"
                    color="warning"
                    variant="subtle"
                    size="xs"
                  >
                    即将切换至 {{ node.image_compliance.nextVersion }}{{ node.image_compliance.nextDeadline ? `（截止 ${node.image_compliance.nextDeadline}）` : '' }}
                  </UBadge>
                  <UBadge
                    v-if="node.image_compliance.agentUpdateRequired"
                    color="warning"
                    variant="solid"
                    size="xs"
                  >
                    需升级 noj-judge ≥ {{ node.image_compliance.minAgentVersion }}
                  </UBadge>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-text-muted">就绪池：{{ node.image_compliance.readyPools.join('、') || '无' }}</span>
                  <UButton
                    v-if="node.image_compliance.combinedPullCommand"
                    size="xs"
                    color="primary"
                    variant="subtle"
                    @click="copyText(node.image_compliance.combinedPullCommand, '一键镜像拉取命令')"
                  >
                    一键复制全部 docker pull
                  </UButton>
                  <UButton
                    v-else-if="node.image_compliance.combinedWarmupPullCommand"
                    size="xs"
                    color="warning"
                    variant="subtle"
                    @click="copyText(node.image_compliance.combinedWarmupPullCommand, '新版预拉取命令')"
                  >
                    一键预拉 {{ node.image_compliance.nextVersion }}
                  </UButton>
                  <UButton
                    v-if="(node.image_compliance.obsoleteLocalRefs?.length ?? 0) > 0"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    @click="copyText(`docker rmi ${node.image_compliance.obsoleteLocalRefs!.join(' ')}`, '旧镜像清理命令')"
                  >
                    清理旧镜像 ({{ node.image_compliance.obsoleteLocalRefs!.length }})
                  </UButton>
                </div>
              </div>
              <div class="grid gap-1.5 sm:grid-cols-2">
                <div
                  v-for="img in node.image_compliance.items"
                  :key="img.name"
                  class="flex items-center justify-between gap-2 rounded border border-border/60 bg-bg-panel px-2.5 py-1.5 text-xs"
                >
                  <div class="flex items-center gap-1.5 min-w-0">
                    <UBadge
                      :color="img.status === 'ready' ? 'success' : img.status === 'outdated' ? 'warning' : 'error'"
                      variant="subtle"
                      size="xs"
                    >
                      {{ img.status === 'ready' ? '就绪' : img.status === 'outdated' ? '版本不符' : '缺失' }}
                    </UBadge>
                    <code class="font-mono truncate text-text">{{ img.name }}</code>
                    <UBadge
                      v-if="img.nextRef && img.nextReady"
                      color="success"
                      variant="outline"
                      size="xs"
                    >
                      {{ node.image_compliance.nextVersion }} ✓
                    </UBadge>
                  </div>
                  <UButton
                    v-if="img.pullCommand"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    @click="copyText(img.pullCommand, '镜像拉取命令')"
                  >
                    复制 pull
                  </UButton>
                  <UButton
                    v-else-if="img.nextPullCommand"
                    size="xs"
                    color="warning"
                    variant="ghost"
                    @click="copyText(img.nextPullCommand, '新版预拉取命令')"
                  >
                    预拉新版
                  </UButton>
                </div>
              </div>
              <p
                v-if="node.image_compliance.combinedPullCommand || node.image_compliance.combinedWarmupPullCommand || (node.image_compliance.obsoleteLocalRefs?.length ?? 0) > 0"
                class="text-11px text-text-muted"
              >
                提示：拉取完成后<strong>无需重启 noj-judge</strong>，约 10 秒内自动恢复就绪；旧版本镜像在切换完成后可通过 <code>docker rmi</code> 安全清理。
              </p>
              <p
                v-if="node.image_compliance.agentUpdateRequired"
                class="text-11px text-warning-text"
              >
                当前节点客户端版本（{{ node.judge_version || '未知' }}）低于安全要求（{{ node.image_compliance.minAgentVersion }}），请在宿主机执行 <code>docker compose pull &amp;&amp; docker compose up -d</code> 升级 <code>noj-judge</code>。
              </p>
            </div>
          </div>
        </div>
      </section>
    </div>

    <div v-else class="rounded-xl border border-border bg-bg-panel p-8 text-center text-sm text-text-muted">
      当前账号没有该域的评测机管理权限。
    </div>

    <!-- 创建节点 & 一次性部署命令弹窗 -->
    <UModal
      v-model:open="showCreateModal"
      :title="createdTokenResult ? '评测机部署凭据（仅展示一次）' : '添加本域专属评测机'"
      :unmount-on-hide="true"
    >
      <template #body>
        <div v-if="!createdTokenResult" class="space-y-4">
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">评测机名称 *</label>
            <UInput v-model="createName" placeholder="例如：机房 3 号 OI 评测机" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">评测机标识（slug）</label>
            <UInput v-model="createSlug" placeholder="留空自动生成，如 oi-runner-01" />
            <span
              class="text-11px text-text-muted">仅限 2–40 位 ASCII 字母、数字、.、_、-，队列将展示为 slug @ {{ slug }}</span>
          </div>
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">备注说明</label>
            <UInput v-model="createDesc" placeholder="可选：机房位置、CPU 核数等" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">允许承接的题型资源池</label>
            <div class="flex gap-3">
              <UButton
                size="xs"
                :color="createPools.includes('oi-native') ? 'primary' : 'neutral'"
                :variant="createPools.includes('oi-native') ? 'solid' : 'outline'"
                @click="createPools = togglePool(createPools, 'oi-native')"
              >
                OI 题（oi-native）
              </UButton>
              <UButton
                size="xs"
                :color="createPools.includes('ai') ? 'primary' : 'neutral'"
                :variant="createPools.includes('ai') ? 'solid' : 'outline'"
                @click="createPools = togglePool(createPools, 'ai')"
              >
                AI 题（ai）
              </UButton>
            </div>
          </div>
          <p v-if="createError" class="text-xs text-error-text">{{ createError }}</p>
        </div>

        <div v-else class="space-y-4 text-xs">
          <UAlert
            color="warning"
            variant="subtle"
            icon="i-lucide-key-round"
            title="请立即保存节点令牌"
            description="关闭此窗口后主站将不再展示明文令牌；如遗失请使用「轮换令牌」。"
          />

          <div class="space-y-1">
            <div class="flex items-center justify-between font-medium text-text">
              <span>1. 手动拉取最新正式版官方镜像（节点不会自动拉取）</span>
              <UButton size="xs" color="neutral" variant="ghost"
                @click="copyText(createdTokenResult.deploy_commands.pull_images.join('\n'), '镜像拉取命令')">
                复制全部
              </UButton>
            </div>
            <pre
              class="overflow-x-auto rounded-md bg-bg-dark text-text-on-dark p-3 font-mono text-11px">{{ createdTokenResult.deploy_commands.pull_images.join('\n') }}</pre>
          </div>

          <div class="space-y-1">
            <div class="flex items-center justify-between font-medium text-text">
              <span>2. 使用标准 Docker 启动评测机（纯 HTTPS 出站）</span>
              <UButton size="xs" color="neutral" variant="ghost"
                @click="copyText(createdTokenResult.deploy_commands.docker_run, '启动命令')">
                复制命令
              </UButton>
            </div>
            <pre
              class="overflow-x-auto rounded-md bg-bg-dark text-text-on-dark p-3 font-mono text-11px whitespace-pre-wrap">{{ createdTokenResult.deploy_commands.docker_run }}</pre>
          </div>
        </div>
      </template>

      <template #footer>
        <template v-if="!createdTokenResult">
          <UButton color="neutral" variant="ghost" @click="showCreateModal = false">取消</UButton>
          <UButton color="primary" :loading="creating" @click="handleCreateNode">创建并生成令牌</UButton>
        </template>
        <UButton v-else color="primary" @click="showCreateModal = false">我已保存，关闭</UButton>
      </template>
    </UModal>

    <!-- 节点管理与多域共享抽屉 -->
    <AdminEditPanel
      :open="showManageDrawer"
      :title="`管理评测机：${activeNode?.name ?? ''}`"
      :loading="savingNode"
      save-text="保存配置"
      @close="showManageDrawer = false"
      @save="handleSaveNode"
    >
      <div v-if="activeNode" class="space-y-5">
        <div class="space-y-3">
          <div class="flex flex-col gap-1">
            <label class="text-xs font-medium text-text">节点名称</label>
            <UInput v-model="editName" />
          </div>
          <div class="flex flex-col gap-1">
            <label class="text-xs font-medium text-text">节点标识（slug）</label>
            <UInput v-model="editSlug" placeholder="如 local-oi-1" />
            <span class="text-11px text-text-muted">仅限 2–40 位 ASCII 字母、数字、.、_、-</span>
          </div>
          <div class="flex flex-col gap-1">
            <label class="text-xs font-medium text-text">描述</label>
            <UInput v-model="editDesc" />
          </div>
          <div class="flex flex-col gap-1">
            <label class="text-xs font-medium text-text">节点状态</label>
            <USelect
              v-model="editStatus"
              :items="[
                { label: 'active（正常运行）', value: 'active' },
                { label: 'draining（排空，不接新任务）', value: 'draining' },
                { label: 'disabled（停用）', value: 'disabled' },
                { label: 'revoked（吊销凭据）', value: 'revoked' },
              ]"
              @update:model-value="editStatusTouched = true"
            />
          </div>
          <div class="flex flex-col gap-1">
            <label class="text-xs font-medium text-text">远程并发上限（不可超过机器本地硬上限）</label>
            <UInput v-model="editMaxConcurrent" type="number" min="1" placeholder="留空按本地配置" />
          </div>
          <div class="flex items-center justify-between rounded-lg border border-border px-3 py-2">
            <span class="text-xs text-text">远程排空模式（等待在途任务完成后停接新单）</span>
            <USwitch v-model="editDraining" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-text">远程启用资源池</label>
            <div class="flex gap-2">
              <UButton
                size="xs"
                :color="editPools.includes('oi-native') ? 'primary' : 'neutral'"
                :variant="editPools.includes('oi-native') ? 'solid' : 'outline'"
                @click="editPools = togglePool(editPools, 'oi-native')"
              >
                oi-native
              </UButton>
              <UButton
                size="xs"
                :color="editPools.includes('ai') ? 'primary' : 'neutral'"
                :variant="editPools.includes('ai') ? 'solid' : 'outline'"
                @click="editPools = togglePool(editPools, 'ai')"
              >
                ai
              </UButton>
            </div>
          </div>
          <div class="pt-1">
            <UButton size="xs" color="warning" variant="outline" @click="handleRotateToken(activeNode)">
              <UIcon name="i-lucide-refresh-cw" class="size-3.5" />
              轮换节点令牌
            </UButton>
          </div>
        </div>

        <hr class="border-border" />

        <!-- 多域共享授权 -->
        <div class="space-y-3">
          <div class="text-xs font-semibold text-text">多域共享授权</div>
          <div class="flex gap-2">
            <UInput v-model="shareTargetSlug" placeholder="目标域 slug（如 lab-2）" class="flex-1" />
            <UButton size="sm" color="primary" :loading="sharing" @click="handleShareGrant">共享给该域</UButton>
          </div>

          <div class="space-y-1.5">
            <div
              v-for="g in activeNode.grants"
              :key="g.id"
              class="flex items-center justify-between rounded border border-border px-3 py-2 text-xs"
            >
              <div>
                <span class="font-medium text-text">{{ g.domain_name || g.domain_slug || g.domain_id }}</span>
                <UBadge
                  class="ml-2"
                  :color="g.grant_status === 'active' ? 'success' : g.grant_status === 'pending_domain' ? 'warning' : 'neutral'"
                  variant="subtle"
                  size="xs"
                >
                  {{ g.grant_status === 'active' ? '生效中' : g.grant_status === 'pending_domain' ? '待对方同意' : '已撤销' }}
                </UBadge>
              </div>
              <UButton
                v-if="g.domain_id !== activeNode.owner_domain_id && g.grant_status !== 'revoked'"
                size="xs"
                color="error"
                variant="ghost"
                @click="handleRevokeGrant(activeNode.id, g.domain_id)"
              >
                撤销
              </UButton>
            </div>
          </div>
        </div>
      </div>
    </AdminEditPanel>
  </WorkspaceSettingsShell>
</template>
