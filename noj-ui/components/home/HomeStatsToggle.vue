<template>
  <div v-if="stats" class="ml-auto flex items-center gap-2.5 font-mono text-xs tabular-nums whitespace-nowrap">
    <span class="inline-flex items-center gap-1 font-medium text-text">
      <UIcon name="i-lucide-bar-chart-3" class="size-3.5 shrink-0 text-text-muted" />
      <span class="inline-flex items-center">
        <span class="grid grid-cols-1 grid-rows-1 overflow-hidden">
          <span class="col-span-full row-span-full transition-transform duration-300"
            :class="mode === 'today' ? 'opacity-100 translate-y-0' : 'opacity-0 -translate-y-full'">今日</span>
          <span class="col-span-full row-span-full transition-transform duration-300"
            :class="mode === 'total' ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-full'">累计</span>
        </span>
      </span>
      <AnimatedCounter :value="stats.total" class="font-semibold text-text" />
    </span>
    <span class="text-border-strong">·</span>
    <span class="inline-flex items-center gap-1 font-medium text-verdict-accepted">
      <UIcon name="i-lucide-check-circle-2" class="size-3.5 shrink-0" />
      <AnimatedCounter :value="stats.full_score" class="font-semibold" />
    </span>
    <span class="inline-flex items-center gap-1 font-medium text-verdict-wrong">
      <UIcon name="i-lucide-x-circle" class="size-3.5 shrink-0" />
      <AnimatedCounter :value="stats.not_full_score" class="font-semibold" />
    </span>
  </div>
</template>

<script setup lang="ts">
import type { TodayStats } from '~/utils/generated/core-domain-contracts';

const props = defineProps<{
  todayStats: TodayStats | null;
  totalStats: TodayStats | null;
}>();

const mode = ref<'today' | 'total'>('today');

const stats = computed(() => mode.value === 'today' ? props.todayStats : props.totalStats);

let modeTimer: ReturnType<typeof setInterval> | null = null;

function startTimer() {
  if (modeTimer) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  modeTimer = setInterval(() => {
    mode.value = mode.value === 'today' ? 'total' : 'today';
  }, 5000);
}

function stopTimer() {
  if (modeTimer) {
    clearInterval(modeTimer);
    modeTimer = null;
  }
}

function onVisibilityChange() {
  if (typeof document === 'undefined') return;
  if (document.hidden) stopTimer();
  else startTimer();
}

onMounted(() => {
  startTimer();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
});

onUnmounted(() => {
  stopTimer();
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }
});
</script>
