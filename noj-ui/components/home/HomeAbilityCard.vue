<script setup lang="ts">
/**
 * 主页个人 AI 能力卡片（仅登录后展示）：
 * - 展示基于知识图谱 Elo 能力分计算的综合 Rating、段位徽章与掌握进度；
 * - 展示 6 维 AI 能力雷达图与同步交互的分项进度条，点击直达知识图谱。
 * - 当知识图谱总开关关闭（`KNOWLEDGE_DISABLED`）时自动整块隐藏，零报错。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { workspacePath } from '~/utils/domain/workspace/workspace';
import type { KnowledgeGraph, MyMasteryView } from '~/utils/domain/education/knowledge';
import { buildKnowledgeAbilityProfile, computeAbilityRadarGeometry } from '~/utils/domain/education/knowledgeProfile';

const props = defineProps<{
  domainSlug: string;
}>();

const { user, isLoggedIn } = useAuth();
const knowledge = useKnowledge();

const loading = ref(false);
const loaded = ref(false);
const graph = ref<KnowledgeGraph | null>(null);
const mastery = ref<MyMasteryView | null>(null);
const hoveredKey = ref<string | null>(null);

let loadSeq = 0;

async function fetchAbilityProfile() {
  const seq = ++loadSeq;
  if (!isLoggedIn.value || !props.domainSlug || knowledge.disabled.value) {
    graph.value = null;
    mastery.value = null;
    loaded.value = false;
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const [g, m] = await Promise.all([
      knowledge.loadGraph(false, props.domainSlug),
      knowledge.loadMyMastery(props.domainSlug),
    ]);
    if (seq !== loadSeq) return;
    graph.value = g;
    mastery.value = m;
    loaded.value = true;
  } catch {
    if (seq !== loadSeq) return;
    // 主页能力卡为增强面板，静默降级不阻塞首页主体
    loaded.value = false;
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
}

onMounted(() => {
  void fetchAbilityProfile();
});

watch(
  () => [isLoggedIn.value, user.value?.id ?? null, props.domainSlug],
  () => {
    void fetchAbilityProfile();
  },
);

const visible = computed(() =>
  isLoggedIn.value && !knowledge.disabled.value && (loading.value || (loaded.value && !!graph.value))
);

const profile = computed(() => buildKnowledgeAbilityProfile(graph.value, mastery.value));
const geometry = computed(() => computeAbilityRadarGeometry(profile.value.axes, 320, 228));
const hasRadar = computed(() => geometry.value.axes.length >= 3);
const activeAxis = computed(() =>
  hoveredKey.value ? geometry.value.axes.find((a) => a.key === hoveredKey.value) ?? null : null
);
const knowledgeUrl = computed(() => workspacePath(props.domainSlug, 'knowledge'));
</script>

<template>
  <section
    v-if="visible"
    class="overflow-hidden rounded-lg border border-border bg-bg-panel"
    aria-label="我的 AI 能力"
    data-testid="home-ability-card"
  >
    <!-- 顶部栏 -->
    <div class="flex items-center justify-between gap-2 border-b border-border bg-bg-sunken/50 px-3 py-1.5">
      <div class="flex items-center gap-1.5">
        <UIcon name="i-lucide-radar" class="size-3.5 text-primary" />
        <h2 class="text-xs font-semibold text-text-secondary">AI 能力画像</h2>
      </div>
      <NuxtLink
        :to="knowledgeUrl"
        class="text-xs text-primary no-underline hover:underline"
        data-testid="home-ability-knowledge-link"
      >
        知识图谱 →
      </NuxtLink>
    </div>

    <!-- 骨架态 -->
    <div v-if="loading && !loaded" class="space-y-3 p-3.5" data-testid="home-ability-loading">
      <div class="flex items-center justify-between">
        <div class="h-7 w-28 animate-pulse rounded bg-bg-sunken" />
        <div class="h-5 w-20 animate-pulse rounded bg-bg-sunken" />
      </div>
      <div class="mx-auto h-44 w-44 animate-pulse rounded-full bg-bg-sunken/70" />
    </div>

    <!-- 主体内容 -->
    <div v-else class="p-3.5">
      <!-- Rating 与核心遥测 -->
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="flex items-baseline gap-2">
            <span
              class="font-mono text-2xl font-bold leading-none tracking-tight tabular-nums"
              :class="profile.tier.textClass"
              data-testid="home-ability-rating"
            >
              {{ profile.rating ?? '—' }}
            </span>
            <span
              class="rounded-[4px] px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums"
              :class="profile.tier.badgeClass"
              :title="profile.percentileSource === 'site' && profile.rank !== null
                ? `站内真实排名：第 ${profile.rank} / ${profile.ratedUsers} 名`
                : profile.tier.topPercent !== null
                ? '基于 Elo 能力分布估算的前百分位'
                : '完成题库作答后自动定级'"
              data-testid="home-ability-tier"
            >
              {{ profile.tier.label }}
            </span>
          </div>
          <p class="mt-1 whitespace-nowrap text-[11px] text-text-muted tabular-nums">
            <template v-if="profile.rating !== null">
              <template v-if="profile.percentileSource === 'site' && profile.rank !== null && profile.ratedUsers > 0">
                站内 #{{ profile.rank }}/{{ profile.ratedUsers }} · 能力 {{ profile.abilityIndex }}/100
              </template>
              <template v-else>
                能力指数 {{ profile.abilityIndex }}/100 · 已评 {{ profile.assessedCount }} 节点
              </template>
            </template>
            <template v-else>
              完成题库作答即可自动定级
            </template>
          </p>
        </div>

        <div class="flex shrink-0 items-center gap-2.5 text-right text-[11px] tabular-nums">
          <div>
            <div class="font-mono text-xs font-semibold text-signal">{{ profile.masteredCount }}</div>
            <div class="text-[10px] text-text-muted">已掌握</div>
          </div>
          <div v-if="profile.placedCount > 0">
            <div class="font-mono text-xs font-semibold text-primary">{{ profile.placedCount }}</div>
            <div class="text-[10px] text-text-muted">已标熟</div>
          </div>
          <div v-if="profile.reviewCount > 0">
            <div class="font-mono text-xs font-semibold text-verdict-partial">{{ profile.reviewCount }}</div>
            <div class="text-[10px] text-text-muted">待复习</div>
          </div>
          <div v-else>
            <div class="font-mono text-xs font-semibold text-text-secondary">{{ profile.learningCount }}</div>
            <div class="text-[10px] text-text-muted">学习中</div>
          </div>
        </div>
      </div>

      <!-- 6 维能力雷达图 -->
      <div v-if="hasRadar" class="mt-2.5" data-testid="home-ability-radar">
        <svg
          :viewBox="`0 0 ${geometry.width} ${geometry.height}`"
          class="mx-auto block h-auto w-full max-w-[320px] select-none"
          role="img"
          aria-label="多维 AI 能力雷达图"
        >
          <!-- 同心蛛网 -->
          <polygon
            v-for="(ring, idx) in geometry.rings"
            :key="`ring-${idx}`"
            :points="ring"
            fill="none"
            stroke="var(--c-border)"
            stroke-width="1"
            :stroke-dasharray="idx < geometry.rings.length - 1 ? '3 3' : undefined"
          />

          <!-- 维度辐射轴 -->
          <line
            v-for="axis in geometry.axes"
            :key="`axis-${axis.key}`"
            :x1="axis.x1"
            :y1="axis.y1"
            :x2="axis.x2"
            :y2="axis.y2"
            stroke="var(--c-border)"
            stroke-width="1"
          />

          <!-- 能力覆盖多边形 -->
          <polygon
            v-if="profile.assessedCount > 0 || profile.placedCount > 0"
            :points="geometry.polygonPoints"
            fill="var(--c-primary)"
            fill-opacity="0.18"
            stroke="var(--c-primary)"
            stroke-width="2"
            stroke-linejoin="round"
            data-testid="home-ability-radar-polygon"
          />

          <!-- 顶点与中文轴标签 -->
          <g v-for="axis in geometry.axes" :key="`vertex-${axis.key}`">
            <text
              :x="axis.labelX"
              :y="axis.labelY"
              :text-anchor="axis.textAnchor"
              dominant-baseline="central"
              class="text-[11px] font-medium transition-colors"
              :class="hoveredKey === axis.key ? 'fill-primary' : 'fill-text-secondary'"
            >
              {{ axis.label }}
            </text>
            <circle
              :cx="axis.pointX"
              :cy="axis.pointY"
              :r="hoveredKey === axis.key ? 5 : 3.5"
              :fill="axis.score > 0 ? 'var(--c-primary)' : 'var(--c-border-strong)'"
              stroke="var(--c-bg-panel)"
              stroke-width="1.5"
            />
            <circle
              :cx="axis.pointX"
              :cy="axis.pointY"
              r="14"
              fill="transparent"
              tabindex="0"
              class="cursor-pointer outline-none"
              :aria-label="`${axis.label}: ${axis.score}分`"
              @mouseenter="hoveredKey = axis.key"
              @mouseleave="hoveredKey = null"
              @focus="hoveredKey = axis.key"
              @blur="hoveredKey = null"
            />
          </g>
        </svg>

        <!-- 悬停维度明细提示条 -->
        <div
          class="mt-1 flex min-h-[24px] items-center justify-between gap-2 rounded-[4px] bg-bg-sunken/60 px-2.5 py-1 text-[11px] tabular-nums"
          data-testid="home-ability-axis-summary"
        >
          <template v-if="activeAxis">
            <span class="font-medium text-text">{{ activeAxis.label }}</span>
            <span class="text-text-secondary">
              <strong class="text-primary">{{ activeAxis.score }}</strong>/100
              · 掌握 {{ activeAxis.masteredCount + activeAxis.placedCount }}/{{ activeAxis.totalNodes }}
              <template v-if="activeAxis.avgAbility !== null">
                · 均分 {{ activeAxis.avgAbility }}
              </template>
            </span>
          </template>
          <template v-else-if="profile.strongestAxis">
            <span class="text-text-muted">优势维度</span>
            <span class="text-text-secondary">
              <strong class="text-text">{{ profile.strongestAxis.label }}</strong> ({{ profile.strongestAxis.score }})
              <template v-if="profile.weakestAxis && profile.weakestAxis.key !== profile.strongestAxis.key">
                · 待补 <strong class="text-primary">{{ profile.weakestAxis.label }}</strong>
              </template>
            </span>
          </template>
          <template v-else>
            <span class="text-text-muted">悬停雷达顶点查看各领域能力明细</span>
          </template>
        </div>

        <!-- 紧凑 2 列分项条 -->
        <div class="mt-2.5 grid grid-cols-2 gap-1.5">
          <div
            v-for="axis in profile.axes"
            :key="`bar-${axis.key}`"
            class="rounded-[4px] border px-2 py-1 transition-colors"
            :class="hoveredKey === axis.key ? 'border-primary bg-primary-bg/40' : 'border-border/80 bg-bg-sunken/30'"
            @mouseenter="hoveredKey = axis.key"
            @mouseleave="hoveredKey = null"
          >
            <div class="flex items-center justify-between gap-1 text-[11px] tabular-nums">
              <span class="truncate text-text-secondary">{{ axis.label }}</span>
              <span class="font-mono font-medium text-text">{{ axis.score }}</span>
            </div>
            <div class="mt-1 h-1 w-full overflow-hidden rounded-full bg-bg-sunken">
              <div
                class="h-full rounded-full bg-primary transition-all"
                :style="{ width: `${axis.score}%` }"
              />
            </div>
          </div>
        </div>
      </div>

      <!-- 未定级或待复习引导 -->
      <div
        v-if="profile.rating === null"
        class="mt-3 flex items-center justify-between gap-2 border-t border-border/80 pt-2.5 text-xs"
      >
        <span class="text-text-muted">从基础题或摸底开始点亮能力图</span>
        <UButton :to="knowledgeUrl" color="primary" variant="soft" size="xs">
          去定级 →
        </UButton>
      </div>
      <div
        v-else-if="profile.reviewCount > 0"
        class="mt-3 flex items-center justify-between gap-2 border-t border-border/80 pt-2.5 text-xs"
      >
        <span class="text-verdict-partial tabular-nums">有 {{ profile.reviewCount }} 个知识点待复习保鲜</span>
        <UButton :to="knowledgeUrl" color="neutral" variant="ghost" size="xs">
          去复习 →
        </UButton>
      </div>
    </div>
  </section>
</template>
