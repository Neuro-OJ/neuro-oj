<script setup lang="ts">
/**
 * 知识图谱「宏观总览」画布（GitHub Actions Workflow Graph 视觉风格）：
 * - 全局只展示 14 个领域聚合卡片 + 圆角折线依赖管道与端口圆点，开箱即在 80–100% 清晰可读；
 * - 节点数 ≤ 4 的领域默认内联展示节点，其余大领域折叠为矩阵摘要卡，点击「展开知识点」可就地展开，
 *   或点击「进入图谱 →」切换至该领域的完整节点级 DAG；
 * - 极简右下角控件（全屏 / 适配 / 缩放），支持拖拽平移、触控板双指平移与捏合缩放；
 * - 悬停或选中领域高亮上下游前置/后继领域链路；点击任意知识点行打开快览与一键标熟，点「讲解」或双击直达讲解页。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { KnowledgeGraph, MasteryItem } from '~/utils/domain/education/knowledge';
import {
  buildMacroAreaGraphLayout,
  collectAreaDependencyChain,
  collectDependencyChain,
  MACRO_CARD_HEADER_HEIGHT,
  type MacroAreaCardLayout,
  type MacroAreaEdgeLayout,
  type SkillTreeNodeLayout,
  type SkillTreeNodeStatus,
} from '~/utils/domain/education/knowledgeTree';

const props = defineProps<{
  graph: KnowledgeGraph | null;
  slug: string;
  syllabus: string;
  onlyWithProblems: boolean;
  masteryByNode: ReadonlyMap<string, MasteryItem>;
  placedNodeIds: ReadonlySet<string>;
  recommendedIds: ReadonlySet<string>;
  focusedAreaId?: string | null;
  canMarkFamiliar?: boolean;
  markingNodeId?: string | null;
}>();

const emit = defineEmits<{
  (e: 'select-area', areaId: string): void;
  (e: 'focus-area-change', areaId: string | null): void;
  (e: 'mark-familiar', payload: { nodeId: string; includePrerequisites: boolean }): void;
  (e: 'unmark-familiar', nodeId: string): void;
}>();

const MIN_SCALE = 0.35;
const MAX_SCALE = 1.6;

const viewportRef = ref<HTMLElement | null>(null);
const viewportSize = ref({ width: 960, height: 620 });
const scale = ref(0.9);
const panX = ref(16);
const panY = ref(16);
const isDragging = ref(false);
const isFullscreen = ref(false);
const dragStart = ref({ x: 0, y: 0, panX: 0, panY: 0, moved: false });
let suppressNextClick = false;
let hasExplicitFocus = false;

const expandedAreaIds = ref<Set<string>>(new Set());
const hoveredAreaId = ref<string | null>(null);
const selectedNodeId = ref<string | null>(null);
const internalFocusedAreaId = ref<string | null>(props.focusedAreaId ?? null);

watch(
  () => props.focusedAreaId,
  (next) => {
    internalFocusedAreaId.value = next ?? null;
  },
);

const macroLayout = computed(() =>
  buildMacroAreaGraphLayout(props.graph, {
    syllabus: props.syllabus,
    onlyWithProblems: props.onlyWithProblems,
    masteryByNode: props.masteryByNode,
    placedNodeIds: props.placedNodeIds,
    recommendedIds: props.recommendedIds,
    expandedAreaIds: expandedAreaIds.value,
  })
);

const areaNameMap = computed(() => {
  const map = new Map<string, string>();
  for (const area of props.graph?.areas ?? []) {
    map.set(area.id, area.name);
  }
  return map;
});

const totalVisibleNodes = computed(() => macroLayout.value.cards.reduce((sum, c) => sum + c.totalNodes, 0));

const nodeLayoutById = computed(() => {
  const map = new Map<string, SkillTreeNodeLayout>();
  for (const card of macroLayout.value.cards) {
    for (const item of card.nodes) {
      map.set(item.node.id, item);
    }
  }
  return map;
});

const activeAreaId = computed(() => internalFocusedAreaId.value ?? hoveredAreaId.value);

const activeAreaChain = computed(() => {
  const id = activeAreaId.value;
  if (!id) return null;
  const { ancestors, descendants } = collectAreaDependencyChain(macroLayout.value.edges, id);
  return { center: id, ancestors, descendants };
});

const selectedNodeLayout = computed<SkillTreeNodeLayout | null>(() => {
  if (!selectedNodeId.value) return null;
  return nodeLayoutById.value.get(selectedNodeId.value) ?? null;
});

const selectedChainCounts = computed(() => {
  if (!selectedNodeId.value) return { ancestors: 0, descendants: 0, unmetAncestors: 0 };
  const { ancestors, descendants } = collectDependencyChain(props.graph, selectedNodeId.value);
  let unmetAncestors = 0;
  for (const id of ancestors) {
    if (props.masteryByNode.get(id)?.state !== 'mastered' && !props.placedNodeIds.has(id)) {
      unmetAncestors++;
    }
  }
  return { ancestors: ancestors.size, descendants: descendants.size, unmetAncestors };
});

const selectedIsPlaced = computed(() => selectedNodeId.value ? props.placedNodeIds.has(selectedNodeId.value) : false);

const scalePercent = computed(() => Math.round(scale.value * 100));

function measureViewport() {
  const el = viewportRef.value;
  if (!el) return;
  viewportSize.value = {
    width: el.clientWidth || 960,
    height: el.clientHeight || 620,
  };
}

function clampScale(next: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(next * 1000) / 1000));
}

function fitToViewport() {
  measureViewport();
  const { width, height } = macroLayout.value;
  if (!width || !height) return;
  const { width: vw, height: vh } = viewportSize.value;
  const padding = 20;
  const nextScale = clampScale(Math.min((vw - padding * 2) / width, (vh - padding * 2) / height, 1));
  scale.value = nextScale;
  panX.value = Math.round((vw - width * nextScale) / 2);
  panY.value = Math.round((vh - height * nextScale) / 2);
  internalFocusedAreaId.value = null;
  emit('focus-area-change', null);
}

function zoomAt(nextScaleRaw: number, clientX?: number, clientY?: number) {
  const el = viewportRef.value;
  const nextScale = clampScale(nextScaleRaw);
  if (Math.abs(nextScale - scale.value) < 0.001) return;
  if (el) {
    const rect = el.getBoundingClientRect();
    const cx = clientX !== undefined ? clientX - rect.left : rect.width / 2;
    const cy = clientY !== undefined ? clientY - rect.top : rect.height / 2;
    const worldX = (cx - panX.value) / scale.value;
    const worldY = (cy - panY.value) / scale.value;
    scale.value = nextScale;
    panX.value = Math.round(cx - worldX * nextScale);
    panY.value = Math.round(cy - worldY * nextScale);
  } else {
    scale.value = nextScale;
  }
}

function toggleAreaExpand(areaId: string) {
  const next = new Set(expandedAreaIds.value);
  if (next.has(areaId)) next.delete(areaId);
  else next.add(areaId);
  expandedAreaIds.value = next;
}

function centerOnAreaCard(areaId: string, preferredMinScale = 0.85) {
  const card = macroLayout.value.cards.find((c) => c.areaId === areaId);
  if (!card) return;
  measureViewport();
  const { width: vw, height: vh } = viewportSize.value;
  const targetScale = clampScale(Math.max(scale.value, preferredMinScale));
  scale.value = targetScale;
  const cx = card.x + card.width / 2;
  const cy = card.y + card.height / 2;
  panX.value = Math.round(vw / 2 - cx * targetScale);
  panY.value = Math.round(vh / 2 - cy * targetScale);
}

function focusArea(areaId: string) {
  hasExplicitFocus = true;
  hoveredAreaId.value = null;
  selectedNodeId.value = null;
  internalFocusedAreaId.value = areaId;
  emit('focus-area-change', areaId);
  centerOnAreaCard(areaId, 0.9);
}

function focusNodeById(nodeId: string) {
  const item = nodeLayoutById.value.get(nodeId);
  if (!item) return;
  hasExplicitFocus = true;
  hoveredAreaId.value = null;
  selectedNodeId.value = item.node.id;
  internalFocusedAreaId.value = item.node.area;
  emit('focus-area-change', item.node.area);
  // 定位到某节点时自动展开其所属领域卡片
  if (!expandedAreaIds.value.has(item.node.area)) {
    const next = new Set(expandedAreaIds.value);
    next.add(item.node.area);
    expandedAreaIds.value = next;
  }
  void nextTick(() => centerOnAreaCard(item.node.area, 0.95));
}

function toggleFullscreen() {
  isFullscreen.value = !isFullscreen.value;
  void nextTick(() => {
    measureViewport();
    if (!selectedNodeId.value && !internalFocusedAreaId.value) {
      fitToViewport();
    }
  });
}

function onWheel(event: WheelEvent) {
  if (event.ctrlKey || event.metaKey) {
    const zoomFactor = Math.exp(-event.deltaY * 0.008);
    zoomAt(scale.value * zoomFactor, event.clientX, event.clientY);
  } else {
    panX.value = Math.round(panX.value - event.deltaX);
    panY.value = Math.round(panY.value - event.deltaY);
  }
}

function onWindowPointerMove(event: PointerEvent) {
  if (!isDragging.value) return;
  const dx = event.clientX - dragStart.value.x;
  const dy = event.clientY - dragStart.value.y;
  if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
    dragStart.value.moved = true;
  }
  panX.value = Math.round(dragStart.value.panX + dx);
  panY.value = Math.round(dragStart.value.panY + dy);
}

function onWindowPointerUp() {
  if (!isDragging.value) return;
  if (dragStart.value.moved) {
    suppressNextClick = true;
    globalThis.setTimeout(() => {
      suppressNextClick = false;
    }, 0);
  }
  isDragging.value = false;
  globalThis.removeEventListener?.('pointermove', onWindowPointerMove);
  globalThis.removeEventListener?.('pointerup', onWindowPointerUp);
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest('[data-canvas-ui="true"]')) return;
  isDragging.value = true;
  dragStart.value = {
    x: event.clientX,
    y: event.clientY,
    panX: panX.value,
    panY: panY.value,
    moved: false,
  };
  globalThis.addEventListener?.('pointermove', onWindowPointerMove);
  globalThis.addEventListener?.('pointerup', onWindowPointerUp);
}

function onCanvasBackgroundClick() {
  if (suppressNextClick) return;
  selectedNodeId.value = null;
  internalFocusedAreaId.value = null;
  emit('focus-area-change', null);
}

function onCardHeaderClick(card: MacroAreaCardLayout) {
  if (suppressNextClick) return;
  if (internalFocusedAreaId.value === card.areaId) {
    internalFocusedAreaId.value = null;
    emit('focus-area-change', null);
  } else {
    internalFocusedAreaId.value = card.areaId;
    emit('focus-area-change', card.areaId);
  }
}

function onNodeRowClick(item: SkillTreeNodeLayout) {
  if (suppressNextClick) return;
  selectedNodeId.value = selectedNodeId.value === item.node.id ? null : item.node.id;
  internalFocusedAreaId.value = item.node.area;
  emit('focus-area-change', item.node.area);
}

function onDocLinkClick(event: MouseEvent) {
  if (suppressNextClick) {
    event.preventDefault();
  }
}

function onNodeRowDblClick(item: SkillTreeNodeLayout) {
  if (suppressNextClick) return;
  if (typeof navigateTo === 'function') {
    void navigateTo(nodePath(item.node.id));
  }
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    if (selectedNodeId.value) {
      selectedNodeId.value = null;
    } else if (isFullscreen.value) {
      isFullscreen.value = false;
      void nextTick(() => measureViewport());
    }
  }
}

let resizeObserver: ResizeObserver | null = null;

onMounted(() => {
  measureViewport();
  if (!hasExplicitFocus && !props.focusedAreaId) {
    fitToViewport();
  }
  void nextTick(() => {
    if (!hasExplicitFocus && !props.focusedAreaId) {
      fitToViewport();
    }
  });
  globalThis.addEventListener?.('keydown', onKeyDown);
  if (typeof ResizeObserver !== 'undefined' && viewportRef.value) {
    resizeObserver = new ResizeObserver(() => measureViewport());
    resizeObserver.observe(viewportRef.value);
  }
});

onBeforeUnmount(() => {
  globalThis.removeEventListener?.('pointermove', onWindowPointerMove);
  globalThis.removeEventListener?.('pointerup', onWindowPointerUp);
  globalThis.removeEventListener?.('keydown', onKeyDown);
  resizeObserver?.disconnect();
});

watch(
  () => [props.syllabus, props.onlyWithProblems, props.graph?.nodes.length],
  () => {
    selectedNodeId.value = null;
    void nextTick(() => fitToViewport());
  },
);

defineExpose({
  focusArea,
  focusNodeById,
  fitToViewport,
});

function nodePath(id: string): string {
  return `/d/${encodeURIComponent(props.slug)}/knowledge/${encodeURIComponent(id)}`;
}

function areaSegmentWidth(count: number, total: number): string {
  if (total <= 0 || count <= 0) return '0%';
  return `${Math.min(100, (count / total) * 100)}%`;
}

function areaStatusDotClass(card: MacroAreaCardLayout): string {
  const done = card.masteredCount + card.placedCount;
  if (card.totalNodes > 0 && done >= card.totalNodes) return 'bg-signal';
  if (card.reviewCount > 0) return 'bg-warning';
  if (done > 0 || card.learningCount > 0) return 'bg-primary';
  return 'bg-border-strong';
}

function statusLabel(status: SkillTreeNodeStatus): string {
  switch (status) {
    case 'mastered':
      return '已掌握';
    case 'placed':
      return '已标熟';
    case 'learning':
      return '学习中';
    case 'recommended':
      return '推荐';
    case 'available':
      return '已解锁';
    default:
      return '未解锁';
  }
}

function statusDotClass(status: SkillTreeNodeStatus): string {
  switch (status) {
    case 'mastered':
      return 'bg-signal';
    case 'placed':
    case 'learning':
    case 'recommended':
      return 'bg-primary';
    case 'available':
      return 'bg-text-secondary';
    default:
      return 'bg-border-strong';
  }
}

function badgeClass(status: SkillTreeNodeStatus): string {
  switch (status) {
    case 'mastered':
      return 'bg-verdict-accepted-bg text-verdict-accepted';
    case 'placed':
    case 'learning':
    case 'recommended':
      return 'bg-primary-bg text-primary';
    case 'available':
      return 'bg-bg-sunken text-text-secondary';
    default:
      return 'bg-bg-sunken text-text-muted';
  }
}

function cardHighlightRole(areaId: string): 'center' | 'ancestor' | 'descendant' | 'dim' | 'normal' {
  const chain = activeAreaChain.value;
  if (!chain) return 'normal';
  if (areaId === chain.center) return 'center';
  if (chain.ancestors.has(areaId)) return 'ancestor';
  if (chain.descendants.has(areaId)) return 'descendant';
  return 'dim';
}

function macroCardClass(card: MacroAreaCardLayout): string {
  const role = cardHighlightRole(card.areaId);
  if (role === 'center') return 'border-primary ring-1 ring-primary/50 bg-bg-panel shadow-card z-20';
  if (role === 'ancestor') return 'border-primary/60 bg-bg-panel z-10';
  if (role === 'descendant') return 'border-signal/60 bg-bg-panel z-10';
  if (role === 'dim') return 'border-border bg-bg-panel/80 opacity-35';
  return 'border-border bg-bg-panel hover:border-border-strong';
}

function edgeState(edge: MacroAreaEdgeLayout): 'upstream' | 'downstream' | 'dim' | 'normal' {
  const chain = activeAreaChain.value;
  if (!chain) return 'normal';
  const up = (edge.toAreaId === chain.center && chain.ancestors.has(edge.fromAreaId)) ||
    (chain.ancestors.has(edge.toAreaId) && chain.ancestors.has(edge.fromAreaId));
  if (up) return 'upstream';
  const down = (edge.fromAreaId === chain.center && chain.descendants.has(edge.toAreaId)) ||
    (chain.descendants.has(edge.fromAreaId) && chain.descendants.has(edge.toAreaId));
  if (down) return 'downstream';
  return 'dim';
}

function edgeStroke(edge: MacroAreaEdgeLayout): string {
  const state = edgeState(edge);
  if (state === 'upstream') return 'var(--c-primary)';
  if (state === 'downstream') return 'var(--c-signal)';
  return 'var(--c-border-strong)';
}

function edgeStrokeWidth(edge: MacroAreaEdgeLayout): number {
  const state = edgeState(edge);
  return state === 'upstream' || state === 'downstream' ? 2.2 : 1.5;
}

function edgeOpacity(edge: MacroAreaEdgeLayout): number {
  const state = edgeState(edge);
  if (state === 'upstream' || state === 'downstream') return 0.95;
  if (state === 'dim') return 0.16;
  return 0.72;
}
</script>

<template>
  <Teleport to="body" :disabled="!isFullscreen">
    <div
      data-testid="knowledge-global-overview"
      :class="isFullscreen
        ? 'fixed inset-4 z-[100] flex flex-col overflow-hidden rounded-[6px] border border-border-strong bg-bg-panel shadow-modal'
        : 'flex flex-col overflow-hidden rounded-[6px] border border-border bg-bg-panel'"
    >
      <div
        v-if="macroLayout.cards.length === 0"
        class="flex h-[620px] items-center justify-center px-4 text-center text-sm text-text-secondary"
      >
        当前筛选条件下暂无匹配知识点，请取消「只显示有题节点」或切换考纲。
      </div>

      <!-- 极简 GitHub Actions 风格管线画布 -->
      <div
        v-else
        ref="viewportRef"
        class="relative w-full overflow-hidden bg-bg-sunken/45 select-none"
        :class="[
          isFullscreen ? 'min-h-0 flex-1' : 'h-[620px]',
          isDragging ? 'cursor-grabbing' : 'cursor-grab',
        ]"
        data-testid="overview-canvas-viewport"
        @wheel.prevent="onWheel"
        @pointerdown="onPointerDown"
        @click="onCanvasBackgroundClick"
      >
        <!-- 左上角轻量化画布标题（类 GitHub Actions release.yml 风格） -->
        <div class="pointer-events-none absolute left-4 top-3.5 z-30 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span class="text-sm font-semibold text-text">AI 知识图谱总览</span>
          <span class="text-xs text-text-muted tabular-nums">
            {{ macroLayout.cards.length }} 领域 · {{ totalVisibleNodes }} 知识点
          </span>
          <span
            v-if="activeAreaChain"
            class="inline-flex items-center gap-2 text-xs tabular-nums"
            data-testid="overview-chain-badge"
          >
            <span class="inline-flex items-center gap-1 text-primary">
              <span class="h-0.5 w-3 bg-primary" />前置 {{ activeAreaChain.ancestors.size }} 域
            </span>
            <span class="inline-flex items-center gap-1 text-signal">
              <span class="h-0.5 w-3 bg-signal" />后继 {{ activeAreaChain.descendants.size }} 域
            </span>
          </span>
        </div>

        <!-- 平移缩放内容层 -->
        <div
          class="absolute left-0 top-0 origin-top-left will-change-transform"
          :class="isDragging ? '' : 'transition-transform duration-200 ease-out'"
          :style="{
            width: `${macroLayout.width}px`,
            height: `${macroLayout.height}px`,
            transform: `translate3d(${panX}px, ${panY}px, 0) scale(${scale})`,
          }"
        >
          <!-- 领域间圆角折线管道 SVG 层 -->
          <svg
            class="pointer-events-none absolute inset-0"
            :width="macroLayout.width"
            :height="macroLayout.height"
            aria-hidden="true"
          >
            <path
              v-for="edge in macroLayout.edges"
              :key="edge.id"
              :d="edge.path"
              fill="none"
              :stroke="edgeStroke(edge)"
              :stroke-width="edgeStrokeWidth(edge)"
              :stroke-opacity="edgeOpacity(edge)"
            />
            <!-- 端口连接圆点（GitHub Actions 标志性视觉锚点） -->
            <template v-for="card in macroLayout.cards" :key="`ports-${card.areaId}`">
              <circle
                v-if="card.hasIncoming"
                :cx="card.x"
                :cy="Math.round(card.y + MACRO_CARD_HEADER_HEIGHT / 2 + 8)"
                r="3.5"
                fill="var(--c-bg-panel)"
                :stroke="cardHighlightRole(card.areaId) === 'center' ? 'var(--c-primary)' : 'var(--c-border-strong)'"
                stroke-width="1.5"
              />
              <circle
                v-if="card.hasOutgoing"
                :cx="card.x + card.width"
                :cy="Math.round(card.y + MACRO_CARD_HEADER_HEIGHT / 2 + 8)"
                r="3.5"
                fill="var(--c-bg-panel)"
                :stroke="cardHighlightRole(card.areaId) === 'center' ? 'var(--c-primary)' : 'var(--c-border-strong)'"
                stroke-width="1.5"
              />
              <circle
                v-if="card.hasTopPort"
                :cx="Math.round(card.x + card.width / 2)"
                :cy="card.y"
                r="3"
                fill="var(--c-bg-panel)"
                :stroke="cardHighlightRole(card.areaId) === 'center' ? 'var(--c-primary)' : 'var(--c-border-strong)'"
                stroke-width="1.5"
              />
              <circle
                v-if="card.hasBottomPort"
                :cx="Math.round(card.x + card.width / 2)"
                :cy="card.y + card.height"
                r="3"
                fill="var(--c-bg-panel)"
                :stroke="cardHighlightRole(card.areaId) === 'center' ? 'var(--c-primary)' : 'var(--c-border-strong)'"
                stroke-width="1.5"
              />
            </template>
          </svg>

          <!-- 14 个领域聚合卡片（Matrix / Job Group 形态） -->
          <div
            v-for="card in macroLayout.cards"
            :key="card.areaId"
            class="absolute flex flex-col overflow-hidden rounded-[6px] border transition-all"
            :class="macroCardClass(card)"
            :style="{
              left: `${card.x}px`,
              top: `${card.y}px`,
              width: `${card.width}px`,
              height: `${card.height}px`,
            }"
            :data-testid="`overview-cluster-${card.areaId}`"
            @mouseenter="hoveredAreaId = card.areaId"
            @mouseleave="hoveredAreaId = null"
          >
            <!-- 卡片头部：状态点 + 领域名称 + 进度计数 -->
            <div
              role="button"
              tabindex="0"
              class="flex shrink-0 cursor-pointer items-center justify-between gap-2 border-b border-border/80 px-3 py-2 text-left"
              @click.stop="onCardHeaderClick(card)"
              @keydown.enter.prevent="onCardHeaderClick(card)"
            >
              <div class="flex min-w-0 items-center gap-2">
                <span class="size-2.5 shrink-0 rounded-full" :class="areaStatusDotClass(card)" />
                <span class="truncate text-xs font-semibold text-text" :title="card.name">
                  {{ card.name }}
                </span>
              </div>
              <span class="shrink-0 text-[11px] font-medium text-text-secondary tabular-nums">
                {{ card.masteredCount + card.placedCount }}/{{ card.totalNodes }}
              </span>
            </div>

            <!-- 卡片主体：小领域或已展开 → 内联节点列表；大领域默认折叠 → 清晰矩阵摘要 -->
            <div
              v-if="card.expanded"
              class="flex-1 divide-y divide-border/60 overflow-y-auto"
              @wheel.stop
            >
              <div
                v-for="item in card.nodes"
                :key="item.node.id"
                role="button"
                tabindex="0"
                class="flex h-[28px] cursor-pointer items-center justify-between gap-1.5 px-2.5 text-[11px] transition-colors"
                :class="selectedNodeId === item.node.id
                  ? 'bg-primary-bg text-primary'
                  : 'hover:bg-bg-sunken/70'"
                :data-testid="`skill-node-${item.node.id}`"
                @click.stop="onNodeRowClick(item)"
                @dblclick.stop="onNodeRowDblClick(item)"
                @keydown.enter.prevent="onNodeRowClick(item)"
              >
                <span class="flex min-w-0 items-center gap-1.5">
                  <span class="size-1.5 shrink-0 rounded-full" :class="statusDotClass(item.status)" />
                  <span class="truncate font-medium text-text">{{ item.node.name }}</span>
                </span>
                <span class="inline-flex shrink-0 items-center gap-1 text-[10px] tabular-nums">
                  <span
                    v-if="item.abilityScore !== null && item.abilityScore > 0"
                    class="text-text-secondary"
                    data-testid="skill-node-ability"
                  >
                    能力 {{ item.abilityScore }}
                  </span>
                  <span
                    v-if="item.needsReview"
                    class="rounded-[4px] bg-verdict-partial-bg px-1 text-verdict-partial"
                    data-testid="skill-node-review-badge"
                  >
                    待复习
                  </span>
                  <NuxtLink
                    v-if="item.hasDoc"
                    :to="nodePath(item.node.id)"
                    class="font-medium text-primary no-underline hover:underline"
                    title="打开原理讲解与阶梯练习页"
                    :data-testid="`skill-node-doc-${item.node.id}`"
                    @click.stop="onDocLinkClick"
                  >
                    讲解
                  </NuxtLink>
                  <span class="text-text-muted">题 {{ item.problemCount }}</span>
                  <span
                    v-if="item.status === 'mastered' || item.status === 'placed' || item.status === 'learning'"
                    class="rounded-[4px] px-1 text-[9px] font-medium"
                    :class="badgeClass(item.status)"
                  >
                    {{ statusLabel(item.status) }}
                  </span>
                </span>
              </div>
            </div>

            <div v-else class="flex flex-1 flex-col justify-center gap-1.5 px-3 py-1.5 text-[11px] tabular-nums">
              <div class="flex items-center justify-between gap-2 text-text-secondary">
                <span>
                  <template v-if="card.masteredCount + card.placedCount > 0">
                    已完成 {{ card.masteredCount + card.placedCount }} / {{ card.totalNodes }}
                  </template>
                  <template v-else>
                    {{ card.totalNodes }} 个知识点
                  </template>
                </span>
                <span class="inline-flex items-center gap-1.5 text-[10px] text-text-muted">
                  <span v-if="card.avgAbility !== null" class="font-medium text-text-secondary">
                    均分 {{ card.avgAbility }}
                  </span>
                  <span v-if="card.reviewCount > 0" class="text-verdict-partial">
                    待复习 {{ card.reviewCount }}
                  </span>
                  <span v-else>讲解 {{ card.docCount }} · 题 {{ card.availableProblems }}</span>
                </span>
              </div>
              <div class="flex h-1 overflow-hidden rounded-full bg-bg-sunken">
                <div
                  class="h-full bg-signal"
                  :style="{ width: areaSegmentWidth(card.masteredCount, card.totalNodes) }"
                />
                <div
                  class="h-full bg-primary"
                  :style="{ width: areaSegmentWidth(card.placedCount + card.learningCount, card.totalNodes) }"
                />
              </div>
            </div>

            <!-- 卡片底部操作栏（类 Matrix 的 Show all jobs + 进入图谱） -->
            <div
              data-canvas-ui="true"
              class="flex h-[32px] shrink-0 items-center justify-between border-t border-border/70 bg-bg-sunken/40 px-2.5 text-[11px]"
              @click.stop
            >
              <button
                v-if="!card.autoExpanded"
                type="button"
                class="font-medium text-text-secondary hover:text-primary"
                :data-testid="`overview-card-toggle-${card.areaId}`"
                @click="toggleAreaExpand(card.areaId)"
              >
                {{ card.expanded ? '收起列表' : `展开知识点 (${card.totalNodes})` }}
              </button>
              <span v-else class="text-[10px] text-text-muted tabular-nums">
                讲解 {{ card.docCount }} · 题 {{ card.availableProblems }}
              </span>

              <button
                type="button"
                class="font-medium text-primary hover:underline"
                :data-testid="`overview-card-enter-${card.areaId}`"
                @click="emit('select-area', card.areaId)"
              >
                进入图谱 →
              </button>
            </div>
          </div>
        </div>

        <!-- 右下角极简控件（对齐 GitHub Actions `[ 全屏 ] [ 适配 ] [ − | + ]`） -->
        <div
          data-canvas-ui="true"
          class="absolute bottom-3 right-3 z-30 inline-flex items-center gap-1 rounded-[6px] border border-border-strong bg-bg-panel/95 p-1 text-xs shadow-card tabular-nums backdrop-blur-xs"
          @click.stop
        >
          <button
            type="button"
            class="rounded-[4px] px-2 py-0.5 text-text-secondary hover:bg-bg-sunken hover:text-text"
            :title="isFullscreen ? '退出全屏 (Esc)' : '全屏查看'"
            data-testid="overview-fullscreen-btn"
            @click="toggleFullscreen"
          >
            {{ isFullscreen ? '退出全屏' : '全屏' }}
          </button>
          <button
            type="button"
            class="rounded-[4px] px-2 py-0.5 font-medium text-primary hover:bg-primary-bg"
            title="适配全图"
            data-testid="overview-fit-btn"
            @click="fitToViewport()"
          >
            适配
          </button>
          <span class="mx-0.5 h-3.5 w-px bg-border" />
          <button
            type="button"
            class="rounded-[4px] px-2 py-0.5 text-text-secondary hover:bg-bg-sunken hover:text-text"
            title="缩小"
            data-testid="overview-zoom-out"
            @click="zoomAt(scale * 0.85)"
          >
            −
          </button>
          <button
            type="button"
            class="rounded-[4px] px-1.5 py-0.5 font-medium text-text hover:bg-bg-sunken"
            title="重置为 100%"
            data-testid="overview-zoom-reset"
            @click="zoomAt(1)"
          >
            {{ scalePercent }}%
          </button>
          <button
            type="button"
            class="rounded-[4px] px-2 py-0.5 text-text-secondary hover:bg-bg-sunken hover:text-text"
            title="放大"
            data-testid="overview-zoom-in"
            @click="zoomAt(scale * 1.18)"
          >
            +
          </button>
        </div>

        <!-- 左下角选中节点快览面板（不遮挡右下角缩放控件） -->
        <div
          v-if="selectedNodeLayout"
          data-canvas-ui="true"
          class="absolute bottom-3 left-3 z-30 w-80 max-w-[calc(100%-24px)] rounded-[6px] border border-border-strong bg-bg-elevated p-3 shadow-dropdown"
          data-testid="overview-node-inspector"
          @click.stop
        >
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <p class="text-[11px] text-text-muted">
                {{ areaNameMap.get(selectedNodeLayout.node.area) ?? selectedNodeLayout.node.area }} · {{ selectedNodeLayout.node.id }}
              </p>
              <h3 class="mt-0.5 text-sm font-semibold text-text">
                {{ selectedNodeLayout.node.name }}
              </h3>
            </div>
            <button
              type="button"
              class="rounded-[4px] px-1.5 py-0.5 text-xs text-text-muted hover:bg-bg-sunken hover:text-text"
              aria-label="关闭节点详情"
              @click="selectedNodeId = null"
            >
              ×
            </button>
          </div>

          <p v-if="selectedNodeLayout.node.summary" class="mt-1.5 line-clamp-2 text-xs text-text-secondary">
            {{ selectedNodeLayout.node.summary }}
          </p>

          <div class="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
            <span
              class="rounded-[4px] px-1.5 py-0.5 font-medium"
              :class="badgeClass(selectedNodeLayout.status)"
            >
              {{ statusLabel(selectedNodeLayout.status) }}
            </span>
            <span
              v-if="selectedNodeLayout.needsReview"
              class="rounded-[4px] bg-verdict-partial-bg px-1.5 py-0.5 font-medium text-verdict-partial"
            >
              待复习
            </span>
            <span
              v-if="selectedNodeLayout.abilityScore !== null && selectedNodeLayout.abilityScore > 0"
              class="rounded-[4px] bg-bg-sunken px-1.5 py-0.5 font-medium text-text-secondary"
            >
              能力 {{ selectedNodeLayout.abilityScore }}
            </span>
            <span class="text-text-muted">题 {{ selectedNodeLayout.problemCount }}</span>
            <span class="text-primary">前置 {{ selectedChainCounts.ancestors }}</span>
            <span class="text-signal">后继 {{ selectedChainCounts.descendants }}</span>
          </div>

          <!-- 一键标熟 / 含前置标熟 / 取消标熟 -->
          <div
            v-if="canMarkFamiliar && selectedNodeLayout.status !== 'mastered'"
            class="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/80 pt-2.5"
            data-testid="overview-familiar-actions"
          >
            <button
              v-if="selectedIsPlaced"
              type="button"
              :disabled="markingNodeId === selectedNodeLayout.node.id"
              class="rounded-[4px] border border-border bg-bg-panel px-2.5 py-1 text-xs font-medium text-text-secondary hover:border-border-strong hover:text-text disabled:opacity-50"
              data-testid="overview-unmark-familiar-btn"
              @click="emit('unmark-familiar', selectedNodeLayout.node.id)"
            >
              {{ markingNodeId === selectedNodeLayout.node.id ? '处理中...' : '取消标熟' }}
            </button>
            <template v-else>
              <button
                type="button"
                :disabled="markingNodeId === selectedNodeLayout.node.id"
                class="rounded-[4px] border border-primary/50 bg-primary-bg px-2.5 py-1 text-xs font-medium text-primary hover:border-primary disabled:opacity-50"
                data-testid="overview-mark-familiar-btn"
                @click="emit('mark-familiar', { nodeId: selectedNodeLayout.node.id, includePrerequisites: false })"
              >
                {{ markingNodeId === selectedNodeLayout.node.id ? '处理中...' : '标熟' }}
              </button>
              <button
                v-if="selectedChainCounts.unmetAncestors > 0"
                type="button"
                :disabled="markingNodeId === selectedNodeLayout.node.id"
                class="rounded-[4px] border border-border bg-bg-panel px-2 py-1 text-xs font-medium text-text-secondary hover:border-primary/60 hover:text-primary disabled:opacity-50"
                title="将该知识点及其全部未完成前置一并标熟，快速跳过已掌握分支"
                data-testid="overview-mark-familiar-prereqs-btn"
                @click="emit('mark-familiar', { nodeId: selectedNodeLayout.node.id, includePrerequisites: true })"
              >
                含前置标熟 (+{{ selectedChainCounts.unmetAncestors }})
              </button>
            </template>
          </div>

          <div class="mt-2.5 flex items-center gap-2">
            <NuxtLink
              :to="nodePath(selectedNodeLayout.node.id)"
              class="inline-flex flex-1 items-center justify-center rounded-[4px] bg-primary px-2.5 py-1.5 text-xs font-medium text-white no-underline hover:bg-primary-dark"
              data-testid="overview-inspector-open-node"
            >
              进入讲解与练习
            </NuxtLink>
            <button
              type="button"
              class="rounded-[4px] border border-border bg-bg-panel px-2.5 py-1.5 text-xs font-medium text-text-secondary hover:border-border-strong hover:text-text"
              @click="emit('select-area', selectedNodeLayout.node.area)"
            >
              单领域视图
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
