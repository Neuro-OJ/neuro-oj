<script setup lang="ts">
import { onUnmounted } from 'vue';
import { workspaceCacheKey, workspacePath } from '~/utils/domain/workspace/workspace';
import { extractApiError } from '~/utils/server/apiError';
const { api } = useApi(), { user } = useAuth();
interface Snapshot {
  total: number;
  full_score: number;
  not_full_score: number;
}
interface RecentSubmission {
  id: string;
  public_id: string | null;
  problem_id: string;
  status: string;
  created_at: string;
  problem: { title: string };
  result: { status: string; score: number; time_ms: number | null; memory_kb: number | null } | null;
}
type ActivityData = { data: { recent: RecentSubmission[]; total: Snapshot; today: Snapshot } };
const props = defineProps<{ domainSlug: string; initialData?: ActivityData }>();
const scope = computed(() => workspaceCacheKey(props.domainSlug, user.value?.id ?? null, 'latest-submissions'));
const { data, status, error, refresh } = await useAsyncData(
  scope,
  () =>
    api.get<ActivityData>(
      `/api/v1/domains/${props.domainSlug}/activity`,
      { silent: true },
    ),
  { immediate: !props.initialData },
);
// 首屏数据只做初值：实时事件触发 refresh() 后必须以最新结果为准，否则列表停在首屏。
const activity = computed(() => data.value ?? props.initialData);

// 前缘立即刷新 + 1s 冷却期与在途去重合并，防止高并发提交时 stats:updated 引发全量重拉风暴。
const STATS_COALESCE_MS = 1000;
let refreshInFlight = false;
let refreshPending = false;
let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
let lastRefreshAt = 0;

function scheduleStatsRefresh() {
  if (refreshInFlight) {
    refreshPending = true;
    return;
  }
  const elapsed = Date.now() - lastRefreshAt;
  if (elapsed >= STATS_COALESCE_MS) {
    void runStatsRefresh();
    return;
  }
  if (!coalesceTimer) {
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null;
      void runStatsRefresh();
    }, STATS_COALESCE_MS - elapsed);
  }
}

async function runStatsRefresh() {
  if (refreshInFlight) {
    refreshPending = true;
    return;
  }
  refreshInFlight = true;
  refreshPending = false;
  lastRefreshAt = Date.now();
  try {
    await refresh();
  } finally {
    refreshInFlight = false;
    if (refreshPending) {
      refreshPending = false;
      scheduleStatsRefresh();
    }
  }
}

onUnmounted(() => {
  if (coalesceTimer) {
    clearTimeout(coalesceTimer);
    coalesceTimer = null;
  }
  refreshPending = false;
});

const events = useEventSource({
  url: `/api/v1/domains/${props.domainSlug}/submissions/stats/events`,
  scopeKey: scope,
  onEvent: {
    'stats:updated': () => {
      scheduleStatsRefresh();
    },
  },
  fetchFn: () => refresh(),
  fallbackIntervalMs: 10000,
});
</script>
<template>
  <section class="flex h-full min-h-64 flex-col rounded-lg border border-border bg-bg-panel">
    <div class="flex flex-wrap items-center gap-2 border-b border-border bg-bg-sunken/50 px-3 py-1.5">
      <h2 class="text-xs font-semibold text-text-secondary">最新评测</h2>
      <span class="size-1.5 rounded-full" :class="events.state.value === 'connected' ? 'bg-signal' : 'bg-text-muted'"
        :title="events.state.value === 'connected' ? '实时更新' : '定时刷新'" />
      <HomeStatsToggle :today-stats="activity?.data.today ?? null" :total-stats="activity?.data.total ?? null" />
    </div>
    <div class="flex-1">
      <AsyncContent
        :status="error ? 'error' : activity?.data.recent.length ? 'data' : status === 'pending' ? 'loading' : 'empty'"
        :error="error ? extractApiError(error).message : undefined"
        :empty-text="user ? '你在此域还没有评测记录' : '暂无公开评测记录'" @retry="refresh()">
        <div class="divide-y divide-border-subtle">
          <SubmissionCard v-for="submission in activity?.data.recent" :key="submission.id" :domain-slug="domainSlug"
            :submission="{...submission,public_id:submission.public_id ?? undefined}" />
        </div>
      </AsyncContent>
    </div>
    <NuxtLink :to="workspacePath(domainSlug,'submissions')"
      class="border-t border-border px-3 py-1.5 text-xs text-primary no-underline hover:bg-bg-sunken/60">全部提交 →</NuxtLink>
  </section>
</template>
