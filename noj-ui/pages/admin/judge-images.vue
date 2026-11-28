<script setup lang="ts">
import { useToast } from '~/composables/useToast';
import { extractApiError } from '~/utils/server/apiError';
import type { AdminColumn } from '~/components/admin/AdminTable.vue';

definePageMeta({
  layout: 'admin',
  middleware: 'admin',
});

const { isLoggedIn } = useAuth();
useRequireLogin();

interface JudgeImage {
  id: string;
  image: string;
  mode: string;
  kind?: string;
  description: string;
  created_at: string;
  updated_at: string;
}

const { api } = useApi();

const items = ref<JudgeImage[]>([]);
const tableLoading = ref(true);
const tableError = ref('');
let requestVersion = 0;

const columns: AdminColumn[] = [
  { key: 'image', label: '官方标准镜像' },
  { key: 'kind', label: '容器角色' },
  { key: 'description', label: '用途与版本要求' },
  { key: 'pull', label: '手动拉取命令' },
];

async function loadItems() {
  if (!isLoggedIn.value) return;
  const currentRequest = ++requestVersion;
  tableLoading.value = true;
  tableError.value = '';
  try {
    const res = await api.get<{ data: JudgeImage[] }>('/api/v1/admin/system/judge-images', { silent: true });
    if (currentRequest !== requestVersion) return;
    items.value = res.data;
  } catch (err: unknown) {
    if (currentRequest !== requestVersion) return;
    tableError.value = extractApiError(err).message;
  } finally {
    if (currentRequest === requestVersion) tableLoading.value = false;
  }
}

watch(isLoggedIn, (val) => {
  if (val) loadItems();
}, { immediate: true });

const { toast } = useToast();
async function copyPull(image: string) {
  try {
    await navigator.clipboard.writeText(`docker pull ${image}`);
    toast.success('已复制拉取命令');
  } catch {
    toast.error('复制失败，请手动复制');
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <AdminPageHeader
      title="官方评测镜像目录"
      description="平台仅允许使用 NOJ 官方发布的最新正式版评测镜像（禁止非官方镜像与 -rc 预发布版本），由评测机运维手动拉取更新。"
    >
      <template #actions>
        <UButton color="neutral" variant="outline" size="sm" to="/admin/judges">
          <UIcon name="i-lucide-cpu" class="size-4" />
          前往评测机管理
        </UButton>
      </template>
    </AdminPageHeader>

    <UAlert
      color="info"
      variant="subtle"
      icon="i-lucide-shield-check"
      title="统一评测标准（只读目录）"
      description="官方镜像包括 OI 评测镜像 noj-oi-cpp 以及下方双容器标准镜像。节点不会自动拉取或升级镜像，请在各评测机宿主机手工执行 docker pull 后再承接对应题型。"
    />

    <AdminTable
      :columns="columns"
      :items="items as unknown as Record<string, unknown>[]"
      :loading="tableLoading"
      :error="tableError || undefined"
      :total-pages="1"
      :current-page="1"
    >
      <template #cell="{ row, column }">
        <template v-if="column.key === 'image'">
          <code class="font-mono text-13px font-semibold text-text">{{ (row as unknown as JudgeImage).image }}</code>
        </template>
        <template v-else-if="column.key === 'kind'">
          <UBadge :color="(row as unknown as JudgeImage).kind === 'evaluator' ? 'primary' : 'neutral'" variant="subtle"
            size="sm">
            {{ (row as unknown as JudgeImage).kind === 'evaluator' ? 'Evaluator' : 'Solution' }}
          </UBadge>
        </template>
        <template v-else-if="column.key === 'description'">
          {{ (row as unknown as JudgeImage).description || '-' }}
        </template>
        <template v-else-if="column.key === 'pull'">
          <UButton color="neutral" variant="outline" size="xs" @click="copyPull((row as unknown as JudgeImage).image)">
            <UIcon name="i-lucide-copy" class="size-3.5" />
            复制 docker pull
          </UButton>
        </template>
      </template>
    </AdminTable>
  </div>
</template>
