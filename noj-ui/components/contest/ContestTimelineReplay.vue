<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { computed, onUnmounted, ref, watch } from 'vue';
import type { ContestTimelineEvent, ContestTimelineResponse } from '~/utils/generated/api-contracts';
import { contestPenaltyText } from '~/utils/domain/contest/domain-contests';
import {
  computeRankDelta,
  computeReplayStandings,
  formatElapsedClock,
  type ReplayStandingRow,
} from '~/utils/domain/contest/timelineReplay';

const props = defineProps<{
  timeline: ContestTimelineResponse;
}>();

const total = computed(() => props.timeline.events.length);
const cursor = ref(props.timeline.events.length);
const playing = ref(false);
const speed = ref<number>(2);
const problemFilter = ref('');
const onlyImprovements = ref(false);

let timer: ReturnType<typeof setInterval> | null = null;

function stopPlayback() {
  playing.value = false;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function startPlayback() {
  if (total.value === 0) return;
  if (cursor.value >= total.value) {
    cursor.value = 0;
  }
  stopPlayback();
  playing.value = true;
  const intervalMs = Math.max(80, Math.round(1000 / speed.value));
  timer = setInterval(() => {
    if (cursor.value >= total.value) {
      stopPlayback();
      return;
    }
    cursor.value += 1;
  }, intervalMs);
}

function togglePlayback() {
  if (playing.value) stopPlayback();
  else startPlayback();
}

watch(speed, () => {
  if (playing.value) startPlayback();
});

watch(
  () => props.timeline.contest_id,
  () => {
    stopPlayback();
    cursor.value = props.timeline.events.length;
    problemFilter.value = '';
  },
);

onUnmounted(stopPlayback);

const currentEvent = computed<ContestTimelineEvent | null>(() =>
  cursor.value > 0 ? props.timeline.events[cursor.value - 1] ?? null : null
);

const currentStandings = computed(() => computeReplayStandings(props.timeline, cursor.value));
const previousStandings = computed(() =>
  cursor.value > 0 ? computeReplayStandings(props.timeline, cursor.value - 1) : []
);
const rankDelta = computed(() =>
  cursor.value > 0 ? computeRankDelta(currentStandings.value, previousStandings.value) : new Map<string, number>()
);

const standingsColumns = computed<TableColumn<ReplayStandingRow>[]>(() => [
  {
    accessorKey: 'rank',
    header: '名次',
    meta: {
      class: {
        th: 'px-3 py-2 text-left',
        td: 'whitespace-nowrap px-3 py-2 font-mono tabular-nums',
      },
    },
  },
  {
    accessorKey: 'username',
    header: '选手',
    meta: {
      class: {
        th: 'px-3 py-2 text-left',
        td: 'px-3 py-2 font-medium text-text',
      },
    },
  },
  {
    id: 'score',
    accessorKey: 'total_score',
    header: props.timeline.type === 'acm' ? '解题' : '总分',
    meta: {
      class: {
        th: 'px-3 py-2 text-right',
        td: 'px-3 py-2 text-right font-mono tabular-nums',
      },
    },
  },
  ...(props.timeline.type === 'acm'
    ? [{
      accessorKey: 'penalty_ms',
      header: '罚时',
      meta: {
        class: {
          th: 'px-3 py-2 text-right',
          td: 'px-3 py-2 text-right font-mono tabular-nums text-text-secondary',
        },
      },
    } satisfies TableColumn<ReplayStandingRow>]
    : []),
  {
    accessorKey: 'cells',
    header: '各题',
    meta: {
      class: {
        th: 'px-3 py-2 text-left',
        td: 'px-3 py-2',
      },
    },
  },
]);

const standingsTableMeta = computed(() => ({
  class: {
    tr: (row: { original: ReplayStandingRow }) =>
      currentEvent.value?.user_id === row.original.user_id ? 'bg-primary-bg/40' : '',
  },
}));

const problemFilterItems = computed(() => [
  { label: '全部赛题', value: '' },
  ...props.timeline.problems.map((p) => ({ label: `${p.label} · ${p.title}`, value: p.label })),
]);

const speedItems = [
  { label: '1x', value: 1 },
  { label: '2x', value: 2 },
  { label: '5x', value: 5 },
  { label: '10x', value: 10 },
];

/** 带原始 1-based 索引的筛选后事件列表，点击任意条可精确定位。 */
const indexedEvents = computed(() =>
  props.timeline.events
    .map((event, idx) => ({ event, step: idx + 1 }))
    .filter(({ event }) => {
      if (problemFilter.value && event.problem_label !== problemFilter.value) return false;
      if (onlyImprovements.value && !event.is_improvement) return false;
      return true;
    })
);

function seekTo(step: number) {
  stopPlayback();
  cursor.value = Math.max(0, Math.min(step, total.value));
}

function handleSliderUpdate(value: number | number[] | undefined) {
  const next = Array.isArray(value) ? value[0] : value;
  if (typeof next === 'number' && Number.isFinite(next)) {
    seekTo(next);
  }
}

function eventResultText(event: ContestTimelineEvent): string {
  if (event.state === 'pending') return '待评测';
  if (event.state === 'platform_error') return '平台异常';
  if (props.timeline.type === 'acm') {
    return event.accepted ? 'AC' : event.verdict || '未通过';
  }
  return event.score === null ? event.verdict || '已评测' : `${(event.score / 100).toFixed(2)} 分`;
}
</script>

<template>
  <div class="space-y-4">
    <UAlert
      v-if="timeline.truncated"
      color="warning"
      :title="`事件数超过单次上限，当前仅加载前 ${timeline.events.length} / ${timeline.total_events} 条受理记录`"
    />

    <!-- ── 回放控制栏 ──────────────────────────────────────────── -->
    <section class="rounded-lg border border-border bg-bg-panel p-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            size="sm"
            :icon="playing ? 'i-lucide-pause' : 'i-lucide-play'"
            :disabled="total === 0"
            @click="togglePlayback"
          >
            {{ playing ? '暂停' : '播放' }}
          </UButton>
          <UButton
            size="sm"
            color="neutral"
            variant="outline"
            icon="i-lucide-skip-back"
            aria-label="回到开赛"
            :disabled="cursor === 0"
            @click="seekTo(0)"
          />
          <UButton
            size="sm"
            color="neutral"
            variant="outline"
            icon="i-lucide-chevron-left"
            aria-label="上一步"
            :disabled="cursor === 0"
            @click="seekTo(cursor - 1)"
          />
          <UButton
            size="sm"
            color="neutral"
            variant="outline"
            icon="i-lucide-chevron-right"
            aria-label="下一步"
            :disabled="cursor >= total"
            @click="seekTo(cursor + 1)"
          />
          <UButton
            size="sm"
            color="neutral"
            variant="outline"
            icon="i-lucide-skip-forward"
            aria-label="跳至终盘"
            :disabled="cursor >= total"
            @click="seekTo(total)"
          />
          <USelect v-model="speed" :items="speedItems" size="sm" aria-label="播放倍速" class="w-20" />
        </div>

        <div class="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums text-text-secondary">
          <span>
            时刻：{{ currentEvent ? formatElapsedClock(currentEvent.elapsed_ms) : '+00:00:00' }}
          </span>
          <span>进度：#{{ cursor }} / {{ total }}</span>
          <span v-if="currentEvent" class="text-text">
            seq {{ currentEvent.receipt_sequence }} · {{ currentEvent.username }} · {{ currentEvent.problem_label }}
          </span>
        </div>
      </div>

      <div class="mt-3">
        <USlider
          :model-value="cursor"
          :min="0"
          :max="total"
          :step="1"
          :disabled="total === 0"
          size="sm"
          aria-label="提交时间轴进度"
          @update:model-value="handleSliderUpdate"
        />
      </div>
    </section>

    <div v-if="total === 0"
      class="rounded-lg border border-border bg-bg-panel px-5 py-10 text-center text-sm text-text-muted">
      本场比赛暂无窗内受理提交记录。
    </div>

    <div v-else class="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-12">
      <!-- ── 左侧：当前时刻回放榜单 ──────────────────────────────── -->
      <section class="min-w-0 overflow-hidden rounded-lg border border-border bg-bg-panel lg:col-span-8">
        <div class="flex items-center justify-between border-b border-border px-4 py-2.5">
          <h3 class="text-sm font-semibold text-text">回放榜单快照</h3>
          <span class="font-mono text-xs tabular-nums text-text-muted">
            共 {{ currentStandings.length }} 名选手
          </span>
        </div>
        <UTable
          :data="currentStandings"
          :columns="standingsColumns"
          :meta="standingsTableMeta"
          :ui="{
            root: 'overflow-x-auto',
            base: 'w-full min-w-[600px] text-xs sm:text-sm',
            thead: 'bg-bg-sunken text-text-muted',
            tbody: 'divide-y divide-border',
          }"
        >
          <template #rank-cell="{ row }">
            <span>{{ row.original.rank }}</span>
            <span
              v-if="(rankDelta.get(row.original.user_id) ?? 0) > 0"
              class="ml-1 text-[11px] font-semibold text-signal-deep"
            >
              ▲{{ rankDelta.get(row.original.user_id) }}
            </span>
            <span
              v-else-if="(rankDelta.get(row.original.user_id) ?? 0) < 0"
              class="ml-1 text-[11px] font-semibold text-warning-text"
            >
              ▼{{ Math.abs(rankDelta.get(row.original.user_id) ?? 0) }}
            </span>
          </template>
          <template #score-cell="{ row }">
            {{ timeline.type === 'acm' ? row.original.solved : (row.original.total_score / 100).toFixed(2) }}
          </template>
          <template #penalty_ms-cell="{ row }">
            {{ contestPenaltyText(row.original.penalty_ms) }}
          </template>
          <template #cells-cell="{ row }">
            <span
              v-for="cell in row.original.cells"
              :key="cell.problem_id"
              class="mr-2.5 inline-block rounded px-1.5 py-0.5 font-mono text-xs tabular-nums"
              :class="currentEvent?.user_id === row.original.user_id && currentEvent?.problem_id === cell.problem_id
                ? 'border border-primary/40 bg-primary-bg text-primary'
                : cell.accepted
                  ? 'text-signal-deep'
                  : 'text-text-secondary'"
            >
              {{ cell.label }}:
              <template v-if="timeline.type === 'acm'">
                {{ cell.accepted ? 'AC' : cell.attempts ? `-${cell.attempts}` : '—' }}
              </template>
              <template v-else>
                {{ cell.score === null ? (cell.attempts ? '…' : '—') : (cell.score / 100).toFixed(2) }}
              </template>
            </span>
          </template>
        </UTable>
      </section>

      <!-- ── 右侧：按 receipt_sequence 排序的事件流 ──────────────── -->
      <section class="min-w-0 overflow-hidden rounded-lg border border-border bg-bg-panel lg:col-span-4">
        <div class="space-y-2 border-b border-border px-4 py-2.5">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-sm font-semibold text-text">受理时间轴</h3>
            <span class="font-mono text-xs tabular-nums text-text-muted">
              {{ indexedEvents.length }} 条
            </span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <USelect
              v-model="problemFilter"
              :items="problemFilterItems"
              size="xs"
              aria-label="按赛题筛选"
              class="min-w-[120px] flex-1"
            />
            <UButton
              size="xs"
              :color="onlyImprovements ? 'primary' : 'neutral'"
              :variant="onlyImprovements ? 'solid' : 'outline'"
              @click="onlyImprovements = !onlyImprovements"
            >
              仅看刷新
            </UButton>
          </div>
        </div>

        <ul class="max-h-[480px] divide-y divide-border overflow-y-auto">
          <li v-for="item in indexedEvents" :key="item.event.submission_id">
            <button
              type="button"
              class="flex w-full items-start justify-between gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-bg-sunken/70"
              :class="item.step === cursor
                ? 'bg-primary-bg/50'
                : item.step > cursor
                  ? 'opacity-55'
                  : ''"
              @click="seekTo(item.step)"
            >
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="font-mono tabular-nums text-text-muted">
                    {{ formatElapsedClock(item.event.elapsed_ms) }}
                  </span>
                  <span class="rounded border border-border px-1 font-mono text-[11px] text-text">
                    {{ item.event.problem_label }}
                  </span>
                  <span class="truncate font-medium text-text">{{ item.event.username }}</span>
                </div>
                <p class="mt-0.5 font-mono text-[11px] text-text-muted">
                  #{{ item.step }} · seq {{ item.event.receipt_sequence }}
                </p>
              </div>
              <div class="shrink-0 text-right font-mono tabular-nums">
                <span
                  :class="item.event.accepted
                    ? 'font-semibold text-signal-deep'
                    : item.event.is_improvement
                      ? 'font-semibold text-primary'
                      : 'text-text-secondary'"
                >
                  {{ eventResultText(item.event) }}
                </span>
                <span v-if="item.event.is_improvement" class="block text-[10px] text-primary">
                  刷新
                </span>
              </div>
            </button>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>
