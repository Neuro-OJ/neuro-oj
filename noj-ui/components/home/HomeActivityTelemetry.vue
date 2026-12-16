<script setup lang="ts">
interface Snapshot {
  total: number;
  full_score: number;
  not_full_score: number;
}

interface RecentSubmission {
  id: string;
  public_id: string | null;
  status: string;
  created_at: string;
  problem: { title: string };
  result: { status: string; score: number; time_ms: number | null; memory_kb: number | null } | null;
}

const props = defineProps<{
  today?: Snapshot | null;
  total?: Snapshot | null;
  recent?: RecentSubmission[];
}>();

function passRate(snap: Snapshot | null | undefined): number | null {
  if (!snap || snap.total <= 0) return null;
  return (snap.full_score * 100) / snap.total;
}

const todayRate = computed(() => passRate(props.today));
const totalRate = computed(() => passRate(props.total));

/** 从真实最近提交（时间升序）提取最多 12 条有分数的记录绘制趋势折线。 */
const scoreSeries = computed(() => {
  const items = (props.recent ?? [])
    .filter((item) => item.result?.score != null)
    .slice(0, 12)
    .reverse();
  return items.map((item, index) => ({
    id: item.id,
    title: item.problem.title,
    score: Math.max(0, Math.min(100, item.result!.score / 100)),
    index,
  }));
});

const chartPoints = computed(() => {
  const list = scoreSeries.value;
  if (list.length < 2) return [];
  const w = 180;
  const h = 44;
  const padX = 4;
  const padY = 5;
  const plotW = w - padX * 2;
  const plotH = h - padY * 2;
  return list.map((pt, i) => ({
    ...pt,
    x: padX + (i / (list.length - 1)) * plotW,
    y: padY + plotH - (pt.score / 100) * plotH,
  }));
});

const linePath = computed(() => {
  const pts = chartPoints.value;
  if (pts.length < 2) return '';
  let d = `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = Math.max(2, Math.min(42, p1.y + (p2.y - p0.y) / 6));
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = Math.max(2, Math.min(42, p2.y - (p3.y - p1.y) / 6));
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${
      p2.y.toFixed(1)
    }`;
  }
  return d;
});

const areaPath = computed(() => {
  const pts = chartPoints.value;
  if (pts.length < 2 || !linePath.value) return '';
  return `${linePath.value} L ${pts[pts.length - 1]!.x.toFixed(1)} 44 L ${pts[0]!.x.toFixed(1)} 44 Z`;
});

const hoveredIdx = ref<number | null>(null);
const activePoint = computed(() => {
  const pts = chartPoints.value;
  if (!pts.length) return null;
  if (hoveredIdx.value != null && pts[hoveredIdx.value]) return pts[hoveredIdx.value];
  return pts[pts.length - 1];
});
</script>

<template>
  <section
    v-if="today || total"
    aria-label="空间评测遥测"
    class="card-elevated grid grid-cols-1 divide-y divide-border overflow-hidden sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_319px] lg:divide-x lg:divide-y-0 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_359px]"
  >
    <!-- 1. 今日评测 -->
    <div class="flex min-h-[92px] flex-col justify-between px-4 py-3">
      <div class="flex items-center justify-between text-xs text-text-muted">
        <span>今日评测</span>
        <span v-if="todayRate != null" class="font-mono tabular-nums text-verdict-accepted">
          {{ todayRate.toFixed(1) }}% 满分
        </span>
      </div>
      <div class="mt-1.5 flex items-baseline gap-2">
        <span class="font-mono text-2xl font-semibold tracking-[-0.03em] tabular-nums text-text">
          {{ today?.total ?? 0 }}
        </span>
        <span class="font-mono text-xs tabular-nums text-text-muted">
          满分 {{ today?.full_score ?? 0 }} · 未满 {{ today?.not_full_score ?? 0 }}
        </span>
      </div>
      <div class="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-bg-sunken" aria-hidden="true">
        <div
          class="h-full rounded-full bg-verdict-accepted transition-[width] duration-300"
          :style="{ width: `${todayRate ?? 0}%` }"
        />
      </div>
    </div>

    <!-- 2. 累计评测 -->
    <div class="flex min-h-[92px] flex-col justify-between px-4 py-3">
      <div class="flex items-center justify-between text-xs text-text-muted">
        <span>累计评测</span>
        <span v-if="totalRate != null" class="font-mono tabular-nums text-primary">
          {{ totalRate.toFixed(1) }}% 满分
        </span>
      </div>
      <div class="mt-1.5 flex items-baseline gap-2">
        <span class="font-mono text-2xl font-semibold tracking-[-0.03em] tabular-nums text-text">
          {{ total?.total ?? 0 }}
        </span>
        <span class="font-mono text-xs tabular-nums text-text-muted">
          满分 {{ total?.full_score ?? 0 }}
        </span>
      </div>
      <div class="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-bg-sunken" aria-hidden="true">
        <div
          class="h-full rounded-full bg-primary transition-[width] duration-300"
          :style="{ width: `${totalRate ?? 0}%` }"
        />
      </div>
    </div>

    <!-- 3. 判定构成分布条 -->
    <div class="flex min-h-[92px] flex-col justify-between px-4 py-3">
      <div class="flex items-center justify-between text-xs text-text-muted">
        <span>累计判定分布</span>
        <span class="font-mono text-[11px] tabular-nums text-text-secondary">
          {{ total?.total ? `${total.full_score} / ${total.total}` : '—' }}
        </span>
      </div>
      <div class="mt-2 flex items-center gap-3 font-mono text-xs tabular-nums">
        <span class="inline-flex items-center gap-1.5 text-text">
          <span class="size-2 rounded-[2px] bg-verdict-accepted" />
          满分 {{ totalRate != null ? `${totalRate.toFixed(0)}%` : '—' }}
        </span>
        <span class="inline-flex items-center gap-1.5 text-text-secondary">
          <span class="size-2 rounded-[2px] bg-verdict-wrong/75" />
          非满分 {{ totalRate != null ? `${(100 - totalRate).toFixed(0)}%` : '—' }}
        </span>
      </div>
      <div class="mt-2 flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-bg-sunken" aria-hidden="true">
        <div
          v-if="totalRate != null"
          class="h-full bg-verdict-accepted"
          :style="{ width: `${totalRate}%` }"
        />
        <div
          v-if="totalRate != null && totalRate < 100"
          class="h-full bg-verdict-wrong/75"
          :style="{ width: `${100 - totalRate}%` }"
        />
      </div>
    </div>

    <!-- 4. 近期提交得分走势微图（100% 真实数据驱动） -->
    <div class="flex min-h-[92px] flex-col justify-between px-4 py-3">
      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="text-text-muted">近期得分走势</span>
        <span v-if="activePoint" class="truncate font-mono text-[11px] tabular-nums text-primary"
          :title="activePoint.title">
          {{ activePoint.score.toFixed(0) }} 分
        </span>
      </div>
      <div v-if="chartPoints.length >= 2" class="bg-chart-dots mt-1.5 rounded-[5px] px-1 py-0.5">
        <svg class="h-11 w-full overflow-visible" viewBox="0 0 180 44" preserveAspectRatio="none"
          aria-label="近期提交得分趋势图">
          <defs>
            <linearGradient id="noj-home-score-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--c-primary)" stop-opacity="0.22" />
              <stop offset="100%" stop-color="var(--c-primary)" stop-opacity="0" />
            </linearGradient>
          </defs>
          <path :d="areaPath" fill="url(#noj-home-score-grad)" />
          <path :d="linePath" fill="none" stroke="var(--c-primary)" stroke-width="1.8" stroke-linecap="round" />
          <circle
            v-for="(pt, idx) in chartPoints"
            :key="pt.id"
            :cx="pt.x"
            :cy="pt.y"
            :r="hoveredIdx === idx ? 3.5 : 2.2"
            :fill="pt.score >= 100 ? 'var(--c-signal)' : 'var(--c-primary)'"
            stroke="var(--c-bg-panel)"
            stroke-width="1.2"
            class="cursor-pointer"
            @mouseenter="hoveredIdx = idx"
            @mouseleave="hoveredIdx = null"
          />
        </svg>
      </div>
      <p v-else class="mt-2 font-mono text-[11px] text-text-muted">
        提交 ≥ 2 次有效评测后展示趋势
      </p>
    </div>
  </section>
</template>
