/**
 * 知识图谱技能树与宏观总览共用的纯类型、拓扑阶段推导与正交管线路径工具（无 DOM/Nuxt 依赖）。
 */
import type { KnowledgeNode, MasteryItem } from './knowledge.ts';

/** 技能树节点在学习视图中的展示状态。 */
export type SkillTreeNodeStatus =
  | 'mastered'
  | 'placed'
  | 'learning'
  | 'recommended'
  | 'available'
  | 'locked';

export type SkillTreeMasterySnapshot = Pick<
  MasteryItem,
  | 'state'
  | 'solved_count'
  | 'problem_count'
  | 'ability_score'
  | 'effective_ability'
  | 'needs_review'
>;

export interface SkillTreeNodeLayout {
  node: KnowledgeNode;
  column: number;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
  status: SkillTreeNodeStatus;
  solvedCount: number;
  problemCount: number;
  abilityScore: number | null;
  needsReview: boolean;
  hasDoc: boolean;
  requiresInArea: string[];
  externalRequires: Array<{ id: string; name: string; area: string; completed: boolean }>;
  dependentsInArea: string[];
}

export function isNodeCompleted(
  nodeId: string,
  masteryByNode: ReadonlyMap<string, Pick<MasteryItem, 'state'>>,
  placedNodeIds: ReadonlySet<string>,
): boolean {
  return masteryByNode.get(nodeId)?.state === 'mastered' || placedNodeIds.has(nodeId);
}

/**
 * 构建 GitHub Actions 风格的圆角正交折线 SVG 路径（从左侧输出端口平滑折转至右侧输入端口）。
 */
export function buildOrthogonalPipelinePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  options: { laneX?: number; laneOffset?: number } = {},
): string {
  const rx1 = Math.round(x1 * 10) / 10;
  const ry1 = Math.round(y1 * 10) / 10;
  const rx2 = Math.round(x2 * 10) / 10;
  const ry2 = Math.round(y2 * 10) / 10;

  if (Math.abs(ry2 - ry1) < 1 && rx2 >= rx1) {
    return `M ${rx1} ${ry1} L ${rx2} ${ry2}`;
  }

  if (rx2 > rx1 + 12) {
    const rawMid = options.laneX !== undefined ? options.laneX : rx1 + (rx2 - rx1) * 0.5 + (options.laneOffset ?? 0);
    const midX = Math.round(Math.min(rx2 - 12, Math.max(rx1 + 12, rawMid)) * 10) / 10;
    const dy = ry2 - ry1;
    const dir = dy > 0 ? 1 : -1;
    const radius = Math.min(
      10,
      Math.abs(dy) / 2,
      Math.max(0, midX - rx1) / 2,
      Math.max(0, rx2 - midX) / 2,
    );
    const r = Math.round(radius * 10) / 10;
    if (r < 1) {
      return `M ${rx1} ${ry1} L ${midX} ${ry1} L ${midX} ${ry2} L ${rx2} ${ry2}`;
    }
    return [
      `M ${rx1} ${ry1}`,
      `L ${midX - r} ${ry1}`,
      `Q ${midX} ${ry1} ${midX} ${ry1 + dir * r}`,
      `L ${midX} ${ry2 - dir * r}`,
      `Q ${midX} ${ry2} ${midX + r} ${ry2}`,
      `L ${rx2} ${ry2}`,
    ].join(' ');
  }

  // 回退：极少数反向/同列连线采用平滑绕行折线
  const pad = 18;
  const midY = Math.round(((ry1 + ry2) / 2) * 10) / 10;
  return `M ${rx1} ${ry1} L ${rx1 + pad} ${ry1} L ${rx1 + pad} ${midY} L ${rx2 - pad} ${midY} L ${
    rx2 - pad
  } ${ry2} L ${rx2} ${ry2}`;
}

/**
 * 推导领域间有向依赖边（去双向互引破环后）及每对领域的底层节点依赖权重。
 */
export function buildAreaDependencyMap(
  areas: readonly { id: string; sort: number }[],
  nodes: readonly KnowledgeNode[],
): {
  reqAreas: Map<string, string[]>;
  pairWeight: Map<string, number>;
} {
  const areaSet = new Set(areas.map((a) => a.id));
  const areaSort = new Map(areas.map((a) => [a.id, a.sort]));
  const nodeArea = new Map(nodes.map((n) => [n.id, n.area]));

  const pairWeight = new Map<string, number>();
  for (const node of nodes) {
    if (!areaSet.has(node.area)) continue;
    for (const req of node.requires) {
      const fromArea = nodeArea.get(req);
      if (!fromArea || fromArea === node.area || !areaSet.has(fromArea)) continue;
      const key = `${fromArea}->${node.area}`;
      pairWeight.set(key, (pairWeight.get(key) ?? 0) + 1);
    }
  }

  const reqAreas = new Map<string, string[]>();
  for (const area of areas) reqAreas.set(area.id, []);
  for (const [key, count] of pairWeight) {
    const [fromArea, toArea] = key.split('->') as [string, string];
    const reverse = pairWeight.get(`${toArea}->${fromArea}`) ?? 0;
    const keep = count > reverse ||
      (count === reverse && (areaSort.get(fromArea) ?? 0) < (areaSort.get(toArea) ?? 0));
    if (keep) {
      reqAreas.get(toArea)!.push(fromArea);
    }
  }

  return { reqAreas, pairWeight };
}

/**
 * 按领域间跨区依赖推导领域宏观阶段（0 = 底座基础领域，数字越大越进阶）。
 */
export function computeAreaStages(
  areas: readonly { id: string; sort: number }[],
  nodes: readonly KnowledgeNode[],
): Map<string, number> {
  const { reqAreas } = buildAreaDependencyMap(areas, nodes);

  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  function stageOf(id: string): number {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let maxParent = -1;
    for (const parent of reqAreas.get(id) ?? []) {
      maxParent = Math.max(maxParent, stageOf(parent));
    }
    visiting.delete(id);
    const stage = maxParent + 1;
    memo.set(id, stage);
    return stage;
  }

  for (const area of areas) stageOf(area.id);
  return memo;
}
