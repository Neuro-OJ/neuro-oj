<script setup lang="ts">
import { onUnmounted, watch } from 'vue';
import { workspaceCacheKey, workspacePath } from '~/utils/domain/workspace/workspace';
import { extractApiError } from '~/utils/server/apiError';
import type { DomainActivityData as ActivityData } from '~/utils/domain/submission/submissionFormat';
const { api } = useApi(), { user } = useAuth();
const props = defineProps<{ domainSlug: string; initialData?: ActivityData }>();
const emit = defineEmits<{ 'update:activity': [value: ActivityData] }>();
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
watch(data, (value) => {
  if (value) emit('update:activity', value);
});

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
  url: computed(() => `/api/v1/domains/${encodeURIComponent(props.domainSlug)}/submissions/stats/events`),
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
  <section class="card-elevated flex h-full min-h-64 flex-col overflow-hidden">
    <div class="flex min-h-[42px] flex-wrap items-center gap-2 border-b border-border bg-bg-sunken/50 px-4 py-2">
      <h2 class="text-sm font-semibold text-text">最新评测动态</h2>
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
      class="border-t border-border px-4 py-2.5 text-xs font-medium text-primary no-underline transition-colors hover:bg-bg-sunken/60">查看全部提交 →</NuxtLink>
  </section>
</template>
