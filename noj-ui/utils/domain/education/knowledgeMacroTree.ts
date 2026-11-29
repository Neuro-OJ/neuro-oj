/**
 * 知识图谱「宏观领域总览 DAG」布局引擎（GitHub Actions Workflow Graph 风格）：
 * - 全局仅展示 14 个领域聚合卡片 + 强主干传递约简后的圆角折线管道；
 * - 自动将过长单卡串行链压缩到至多 6 列均衡管线（保护高扇出核心枢纽列），开箱即在 ~70% 清晰可读；
 * - 节点数 ≤ 4 的小领域默认内联展示节点，其余大领域折叠为矩阵摘要卡，支持按需原地展开。
 */
import { displayAbilityScore, type KnowledgeGraph, type KnowledgeNode } from './knowledge.ts';
import {
  buildAreaDependencyMap,
  buildOrthogonalPipelinePath,
  isNodeCompleted,
  type SkillTreeMasterySnapshot,
  type SkillTreeNodeLayout,
  type SkillTreeNodeStatus,
} from './knowledgeTreeShared.ts';

export interface MacroAreaCardLayout {
  areaId: string;
  name: string;
  stage: number;
  x: number;
  y: number;
  width: number;
  height: number;
  totalNodes: number;
  masteredCount: number;
  placedCount: number;
  learningCount: number;
  reviewCount: number;
  avgAbility: number | null;
  availableProblems: number;
  docCount: number;
  autoExpanded: boolean;
  expanded: boolean;
  hasIncoming: boolean;
  hasOutgoing: boolean;
  hasTopPort: boolean;
  hasBottomPort: boolean;
  nodes: SkillTreeNodeLayout[];
}

export interface MacroAreaEdgeLayout {
  id: string;
  fromAreaId: string;
  toAreaId: string;
  weight: number;
  orientation: 'horizontal' | 'vertical';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  path: string;
}

export interface MacroAreaGraphOptions {
  syllabus?: string;
  onlyWithProblems?: boolean;
  masteryByNode?: ReadonlyMap<string, SkillTreeMasterySnapshot>;
  placedNodeIds?: ReadonlySet<string>;
  recommendedIds?: ReadonlySet<string>;
  expandedAreaIds?: ReadonlySet<string>;
}

export interface MacroAreaGraphResult {
  cards: MacroAreaCardLayout[];
  edges: MacroAreaEdgeLayout[];
  stageCount: number;
  width: number;
  height: number;
}

export const MACRO_CARD_WIDTH = 216;
export const MACRO_CARD_HEADER_HEIGHT = 36;
export const MACRO_CARD_COLLAPSED_HEIGHT = 104;
export const MACRO_CARD_ROW_HEIGHT = 28;
export const MACRO_CARD_FOOTER_HEIGHT = 32;
export const MACRO_CARD_MAX_INLINE_ROWS = 6;
export const MACRO_AUTO_EXPAND_MAX_NODES = 4;
export const MACRO_STAGE_GAP = 48;
export const MACRO_ROW_GAP = 16;
export const MACRO_CANVAS_PAD_X = 22;
export const MACRO_CANVAS_PAD_TOP = 50;
export const MACRO_CANVAS_PAD_BOTTOM = 24;
export const MACRO_MAX_COLUMNS = 6;

function portYOf(card: { y: number }): number {
  return Math.round(card.y + MACRO_CARD_HEADER_HEIGHT / 2 + 8);
}

/**
 * 收集宏观领域图中某个领域的全部上下游依赖领域集合。
 */
export function collectAreaDependencyChain(
  edges: readonly Pick<MacroAreaEdgeLayout, 'fromAreaId' | 'toAreaId'>[],
  areaId: string,
): { ancestors: Set<string>; descendants: Set<string> } {
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const edge of edges) {
    const p = parents.get(edge.toAreaId) ?? [];
    p.push(edge.fromAreaId);
    parents.set(edge.toAreaId, p);
    const c = children.get(edge.fromAreaId) ?? [];
    c.push(edge.toAreaId);
    children.set(edge.fromAreaId, c);
  }

  const ancestors = new Set<string>();
  const upQueue = [...(parents.get(areaId) ?? [])];
  while (upQueue.length > 0) {
    const curr = upQueue.pop()!;
    if (curr === areaId || ancestors.has(curr)) continue;
    ancestors.add(curr);
    for (const prev of parents.get(curr) ?? []) {
      if (!ancestors.has(prev)) upQueue.push(prev);
    }
  }

  const descendants = new Set<string>();
  const downQueue = [...(children.get(areaId) ?? [])];
  while (downQueue.length > 0) {
    const curr = downQueue.pop()!;
    if (curr === areaId || descendants.has(curr)) continue;
    descendants.add(curr);
    for (const next of children.get(curr) ?? []) {
      if (!descendants.has(next)) downQueue.push(next);
    }
  }

  return { ancestors, descendants };
}

/**
 * 对领域级 DAG 做传递约简（Transitive Reduction），保留完整可达性同时消除冗余跨列飞线。
 */
function reduceTransitiveAreaEdges(
  areaIds: readonly string[],
  reqAreas: ReadonlyMap<string, string[]>,
  stageByArea: ReadonlyMap<string, number>,
): Array<{ fromAreaId: string; toAreaId: string }> {
  const forward = new Map<string, string[]>();
  for (const id of areaIds) forward.set(id, []);

  for (const toId of areaIds) {
    const toStage = stageByArea.get(toId) ?? 0;
    for (const fromId of reqAreas.get(toId) ?? []) {
      const fromStage = stageByArea.get(fromId) ?? 0;
      if (fromStage < toStage) {
        forward.get(fromId)!.push(toId);
      }
    }
  }

  const hasAlternatePath = (fromId: string, toId: string): boolean => {
    const visited = new Set<string>();
    const stack: string[] = [];
    for (const next of forward.get(fromId) ?? []) {
      if (next !== toId) stack.push(next);
    }
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (curr === toId) return true;
      if (visited.has(curr)) continue;
      visited.add(curr);
      for (const next of forward.get(curr) ?? []) {
        if (!visited.has(next)) stack.push(next);
      }
    }
    return false;
  };

  const kept: Array<{ fromAreaId: string; toAreaId: string }> = [];
  for (const fromId of areaIds) {
    for (const toId of forward.get(fromId) ?? []) {
      if (!hasAlternatePath(fromId, toId)) {
        kept.push({ fromAreaId: fromId, toAreaId: toId });
      }
    }
  }
  return kept;
}

/**
 * 构建 14 领域宏观总览管线图布局（不平铺 181 个微型盒子）。
 */
export function buildMacroAreaGraphLayout(
  graph: KnowledgeGraph | null,
  options: MacroAreaGraphOptions = {},
): MacroAreaGraphResult {
  if (!graph || graph.nodes.length === 0) {
    return { cards: [], edges: [], stageCount: 0, width: 0, height: 0 };
  }

  const masteryByNode = options.masteryByNode ?? new Map<string, SkillTreeMasterySnapshot>();
  const placedNodeIds = options.placedNodeIds ?? new Set<string>();
  const recommendedIds = options.recommendedIds ?? new Set<string>();
  const expandedAreaIds = options.expandedAreaIds ?? new Set<string>();
  const normSyllabus = (options.syllabus ?? 'all').trim().toLowerCase();
  const nodeLookup = new Map(graph.nodes.map((node) => [node.id, node]));

  const visibleNodes = graph.nodes.filter((node) => {
    if (
      normSyllabus !== 'all' &&
      (!node.syllabus || !node.syllabus.some((tag) => tag.toLowerCase() === normSyllabus))
    ) {
      return false;
    }
    if (options.onlyWithProblems) {
      const count = node.problem_count ?? masteryByNode.get(node.id)?.problem_count ?? 0;
      if (count <= 0) return false;
    }
    return true;
  });

  if (visibleNodes.length === 0) {
    return { cards: [], edges: [], stageCount: 0, width: 0, height: 0 };
  }

  const nodesByArea = new Map<string, KnowledgeNode[]>();
  for (const node of visibleNodes) {
    const list = nodesByArea.get(node.area) ?? [];
    list.push(node);
    nodesByArea.set(node.area, list);
  }

  const activeAreas = graph.areas
    .filter((area) => (nodesByArea.get(area.id)?.length ?? 0) > 0)
    .sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id));

  const { reqAreas, pairWeight } = buildAreaDependencyMap(activeAreas, visibleNodes);

  // 过滤偶发单边噪声：当领域存在多条跨区强依赖（weight >= 2）时，用强主干推导宏观阶段
  const strongReqAreas = new Map<string, string[]>();
  for (const area of activeAreas) {
    const allReqs = reqAreas.get(area.id) ?? [];
    const strong = allReqs.filter((fromId) => (pairWeight.get(`${fromId}->${area.id}`) ?? 0) >= 2);
    strongReqAreas.set(area.id, strong.length > 0 ? strong : allReqs);
  }

  const rawMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const rawStageOf = (id: string): number => {
    const cached = rawMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let maxParent = -1;
    for (const parent of strongReqAreas.get(id) ?? []) {
      maxParent = Math.max(maxParent, rawStageOf(parent));
    }
    visiting.delete(id);
    const stage = maxParent + 1;
    rawMemo.set(id, stage);
    return stage;
  };
  for (const area of activeAreas) rawStageOf(area.id);

  const distinctRawStages = [...new Set(activeAreas.map((a) => rawMemo.get(a.id) ?? 0))]
    .sort((a, b) => a - b);
  const rawStageRemap = new Map(distinctRawStages.map((raw, idx) => [raw, idx]));
  const rawStageIdx = new Map(
    activeAreas.map((a) => [a.id, rawStageRemap.get(rawMemo.get(a.id) ?? 0) ?? 0]),
  );

  const reducedEdges = reduceTransitiveAreaEdges(
    activeAreas.map((a) => a.id),
    strongReqAreas,
    rawStageIdx,
  );

  // 将过长单卡串行链压缩到至多 MACRO_MAX_COLUMNS 列，保护高扇出枢纽列独立展示
  const outDegree = new Map<string, number>();
  for (const edge of reducedEdges) {
    outDegree.set(edge.fromAreaId, (outDegree.get(edge.fromAreaId) ?? 0) + 1);
  }
  const stageBuckets: string[][] = Array.from({ length: distinctRawStages.length }, () => []);
  for (const area of activeAreas) {
    stageBuckets[rawStageIdx.get(area.id) ?? 0]!.push(area.id);
  }
  while (stageBuckets.length > MACRO_MAX_COLUMNS) {
    let bestIdx = -1;
    let bestCost = Number.POSITIVE_INFINITY;
    for (let i = 0; i < stageBuckets.length - 1; i++) {
      const left = stageBuckets[i]!;
      const right = stageBuckets[i + 1]!;
      const combined = left.length + right.length;
      if (combined > 4) continue;
      const hubPenalty = left.some((id) => (outDegree.get(id) ?? 0) >= 3) ||
          right.some((id) => (outDegree.get(id) ?? 0) >= 3)
        ? 20
        : 0;
      const cost = combined * 10 + hubPenalty;
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    stageBuckets.splice(bestIdx, 2, [...stageBuckets[bestIdx]!, ...stageBuckets[bestIdx + 1]!]);
  }

  const stageByArea = new Map<string, number>();
  stageBuckets.forEach((bucket, colIdx) => {
    for (const id of bucket) stageByArea.set(id, colIdx);
  });
  const stageCount = stageBuckets.length;

  const incomingByArea = new Map<string, string[]>();
  const outgoingByArea = new Map<string, string[]>();
  const hasHorizontalIncoming = new Set<string>();
  const hasHorizontalOutgoing = new Set<string>();
  const hasVerticalTop = new Set<string>();
  const hasVerticalBottom = new Set<string>();

  for (const edge of reducedEdges) {
    const inc = incomingByArea.get(edge.toAreaId) ?? [];
    inc.push(edge.fromAreaId);
    incomingByArea.set(edge.toAreaId, inc);
    const out = outgoingByArea.get(edge.fromAreaId) ?? [];
    out.push(edge.toAreaId);
    outgoingByArea.set(edge.fromAreaId, out);

    const fromCol = stageByArea.get(edge.fromAreaId) ?? 0;
    const toCol = stageByArea.get(edge.toAreaId) ?? 0;
    if (fromCol === toCol) {
      hasVerticalBottom.add(edge.fromAreaId);
      hasVerticalTop.add(edge.toAreaId);
    } else {
      hasHorizontalOutgoing.add(edge.fromAreaId);
      hasHorizontalIncoming.add(edge.toAreaId);
    }
  }

  const draftCards = new Map<string, MacroAreaCardLayout>();
  for (const area of activeAreas) {
    const areaNodes = nodesByArea.get(area.id) ?? [];
    const areaNodeSet = new Set(areaNodes.map((n) => n.id));
    const dependentsInAreaMap = new Map<string, string[]>();
    for (const n of areaNodes) {
      for (const req of n.requires) {
        if (!areaNodeSet.has(req)) continue;
        const list = dependentsInAreaMap.get(req) ?? [];
        list.push(n.id);
        dependentsInAreaMap.set(req, list);
      }
    }

    let masteredCount = 0;
    let placedCount = 0;
    let learningCount = 0;
    let reviewCount = 0;
    let availableProblems = 0;
    let docCount = 0;
    let abilitySum = 0;
    let abilityCount = 0;

    const nodeLayouts: SkillTreeNodeLayout[] = areaNodes.map((node, idx) => {
      const mastery = masteryByNode.get(node.id);
      const isPlaced = placedNodeIds.has(node.id);
      const allReqsMet = node.requires.every((req) => isNodeCompleted(req, masteryByNode, placedNodeIds));
      let status: SkillTreeNodeStatus = 'locked';
      if (mastery?.state === 'mastered') status = 'mastered';
      else if (isPlaced) status = 'placed';
      else if (mastery?.state === 'learning') status = 'learning';
      else if (recommendedIds.has(node.id)) status = 'recommended';
      else if (allReqsMet) status = 'available';

      if (status === 'mastered') masteredCount++;
      else if (status === 'placed') placedCount++;
      else if (status === 'learning') learningCount++;
      if (mastery?.needs_review) reviewCount++;

      const abilityScore = displayAbilityScore(mastery);
      if (abilityScore !== null && abilityScore > 0) {
        abilitySum += abilityScore;
        abilityCount++;
      }
      const problemCount = node.problem_count ?? mastery?.problem_count ?? 0;
      availableProblems += problemCount;
      const hasDoc = Boolean(node.doc);
      if (hasDoc) docCount++;

      const requiresInArea = node.requires.filter((req) => areaNodeSet.has(req));
      const externalRequires = node.requires
        .filter((req) => !areaNodeSet.has(req))
        .map((req) => {
          const target = nodeLookup.get(req);
          return {
            id: req,
            name: target?.name ?? req,
            area: target?.area ?? '',
            completed: isNodeCompleted(req, masteryByNode, placedNodeIds),
          };
        });

      return {
        node,
        column: 0,
        row: idx,
        x: 0,
        y: 0,
        width: MACRO_CARD_WIDTH,
        height: MACRO_CARD_ROW_HEIGHT,
        status,
        solvedCount: mastery?.solved_count ?? 0,
        problemCount,
        abilityScore,
        needsReview: Boolean(mastery?.needs_review),
        hasDoc,
        requiresInArea,
        externalRequires,
        dependentsInArea: dependentsInAreaMap.get(node.id) ?? [],
      };
    });

    const autoExpanded = nodeLayouts.length <= MACRO_AUTO_EXPAND_MAX_NODES;
    const expanded = autoExpanded || expandedAreaIds.has(area.id);
    const visibleRows = Math.min(nodeLayouts.length, MACRO_CARD_MAX_INLINE_ROWS);
    const height = expanded
      ? MACRO_CARD_HEADER_HEIGHT + visibleRows * MACRO_CARD_ROW_HEIGHT + MACRO_CARD_FOOTER_HEIGHT + 2
      : MACRO_CARD_COLLAPSED_HEIGHT;

    draftCards.set(area.id, {
      areaId: area.id,
      name: area.name,
      stage: stageByArea.get(area.id) ?? 0,
      x: 0,
      y: 0,
      width: MACRO_CARD_WIDTH,
      height,
      totalNodes: nodeLayouts.length,
      masteredCount,
      placedCount,
      learningCount,
      reviewCount,
      avgAbility: abilityCount > 0 ? Math.round(abilitySum / abilityCount) : null,
      availableProblems,
      docCount,
      autoExpanded,
      expanded,
      hasIncoming: hasHorizontalIncoming.has(area.id),
      hasOutgoing: hasHorizontalOutgoing.has(area.id),
      hasTopPort: hasVerticalTop.has(area.id),
      hasBottomPort: hasVerticalBottom.has(area.id),
      nodes: nodeLayouts,
    });
  }

  const areaSortMap = new Map(activeAreas.map((a) => [a.id, a.sort]));
  const stageColumns: MacroAreaCardLayout[][] = Array.from({ length: stageCount }, () => []);
  for (const area of activeAreas) {
    const card = draftCards.get(area.id)!;
    stageColumns[card.stage]!.push(card);
  }

  const columnHeights = stageColumns.map((col) =>
    col.reduce((sum, c) => sum + c.height, 0) + Math.max(0, col.length - 1) * MACRO_ROW_GAP
  );
  const maxColHeight = Math.max(0, ...columnHeights);

  const placedYCenter = new Map<string, number>();
  const cards: MacroAreaCardLayout[] = [];

  for (let s = 0; s < stageCount; s++) {
    const col = stageColumns[s]!;
    col.sort((a, b) => {
      const ra = rawStageIdx.get(a.areaId) ?? 0;
      const rb = rawStageIdx.get(b.areaId) ?? 0;
      if (ra !== rb) return ra - rb;
      if (s > 0) {
        const aPreds = (incomingByArea.get(a.areaId) ?? []).filter((id) => placedYCenter.has(id));
        const bPreds = (incomingByArea.get(b.areaId) ?? []).filter((id) => placedYCenter.has(id));
        const aAvg = aPreds.length > 0
          ? aPreds.reduce((sum, id) => sum + (placedYCenter.get(id) ?? 0), 0) / aPreds.length
          : Number.MAX_SAFE_INTEGER;
        const bAvg = bPreds.length > 0
          ? bPreds.reduce((sum, id) => sum + (placedYCenter.get(id) ?? 0), 0) / bPreds.length
          : Number.MAX_SAFE_INTEGER;
        if (Math.abs(aAvg - bAvg) > 1) return aAvg - bAvg;
      }
      return (areaSortMap.get(a.areaId) ?? 0) - (areaSortMap.get(b.areaId) ?? 0);
    });

    const colX = MACRO_CANVAS_PAD_X + s * (MACRO_CARD_WIDTH + MACRO_STAGE_GAP);
    const colHeight = columnHeights[s] ?? 0;
    const verticalOffset = Math.round((maxColHeight - colHeight) / 2);
    let cursorY = MACRO_CANVAS_PAD_TOP + verticalOffset;
    for (const card of col) {
      card.x = colX;
      card.y = cursorY;
      placedYCenter.set(card.areaId, card.y + card.height / 2);
      cards.push(card);
      cursorY += card.height + MACRO_ROW_GAP;
    }
  }

  const cardById = new Map(cards.map((c) => [c.areaId, c]));
  const edgesByGutter = new Map<number, Array<{ fromAreaId: string; toAreaId: string }>>();
  const edges: MacroAreaEdgeLayout[] = [];

  for (const edge of reducedEdges) {
    const from = cardById.get(edge.fromAreaId);
    const to = cardById.get(edge.toAreaId);
    if (!from || !to) continue;
    if (from.stage === to.stage) {
      const x1 = Math.round(from.x + from.width / 2);
      const y1 = from.y + from.height;
      const x2 = Math.round(to.x + to.width / 2);
      const y2 = to.y;
      edges.push({
        id: `${edge.fromAreaId}->${edge.toAreaId}`,
        fromAreaId: edge.fromAreaId,
        toAreaId: edge.toAreaId,
        weight: pairWeight.get(`${edge.fromAreaId}->${edge.toAreaId}`) ?? 1,
        orientation: 'vertical',
        x1,
        y1,
        x2,
        y2,
        path: `M ${x1} ${y1} L ${x2} ${y2}`,
      });
      continue;
    }
    const list = edgesByGutter.get(from.stage) ?? [];
    list.push(edge);
    edgesByGutter.set(from.stage, list);
  }

  for (const [gutterStage, gutterEdges] of edgesByGutter) {
    gutterEdges.sort((a, b) => {
      const fa = cardById.get(a.fromAreaId)!;
      const fb = cardById.get(b.fromAreaId)!;
      const ta = cardById.get(a.toAreaId)!;
      const tb = cardById.get(b.toAreaId)!;
      return fa.y - fb.y || ta.y - tb.y;
    });
    const count = gutterEdges.length;
    const gutterStart = MACRO_CANVAS_PAD_X +
      gutterStage * (MACRO_CARD_WIDTH + MACRO_STAGE_GAP) +
      MACRO_CARD_WIDTH;
    const usableSpan = Math.max(10, MACRO_STAGE_GAP - 22);

    gutterEdges.forEach((edge, idx) => {
      const from = cardById.get(edge.fromAreaId)!;
      const to = cardById.get(edge.toAreaId)!;
      const x1 = from.x + from.width;
      const y1 = portYOf(from);
      const x2 = to.x;
      const y2 = portYOf(to);
      const ratio = count <= 1 ? 0.5 : idx / (count - 1);
      const laneX = gutterStart + 11 + ratio * usableSpan;
      const path = buildOrthogonalPipelinePath(x1, y1, x2, y2, { laneX });
      edges.push({
        id: `${edge.fromAreaId}->${edge.toAreaId}`,
        fromAreaId: edge.fromAreaId,
        toAreaId: edge.toAreaId,
        weight: pairWeight.get(`${edge.fromAreaId}->${edge.toAreaId}`) ?? 1,
        orientation: 'horizontal',
        x1,
        y1,
        x2,
        y2,
        path,
      });
    });
  }

  const width = MACRO_CANVAS_PAD_X * 2 +
    stageCount * MACRO_CARD_WIDTH +
    Math.max(0, stageCount - 1) * MACRO_STAGE_GAP;
  const height = MACRO_CANVAS_PAD_TOP + maxColHeight + MACRO_CANVAS_PAD_BOTTOM;

  return {
    cards,
    edges,
    stageCount,
    width,
    height,
  };
}
