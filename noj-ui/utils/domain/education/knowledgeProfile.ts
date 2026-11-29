/**
 * 首页个人 AI 能力 Rating 与多维能力雷达图纯计算工具（无 Nuxt/DOM 依赖，可独立单测）。
 *
 * 口径约定：
 * - Rating（800–2400）严格基于真实做题产生的 Elo 能力分（`effective_ability` / `ability_score`）与有效证据权重；
 *   仅「标熟（placed）」不虚构 Rating，未做题定级前为 `null`（展示「未定级」）。
 * - 6 维雷达图聚合官方 14 个知识领域（非官方内容包自动回退为按 sort 取前 6 领域），
 *   采用平滑分母 `max(activeCount, min(totalNodes, 4))`，避免单题拉满同时保证首题即有清晰视觉反馈。
 */
import { displayAbilityScore, type KnowledgeGraph, type MyMasteryView } from './knowledge.ts';

export type RatingTierCode =
  | 'unrated'
  | 'newbie'
  | 'pupil'
  | 'specialist'
  | 'expert'
  | 'master'
  | 'grandmaster';

export interface RatingTierInfo {
  code: RatingTierCode;
  /** 展示标签（如 `TOP 3%`、`TOP 22%`；未定级时为 `未定级`）。 */
  label: string;
  /** 基于 Elo 能力分布估算的前百分位（0.1–99，未定级为 null）。 */
  topPercent: number | null;
  /** Precision Instrument 语义色类（严禁自创色值）。 */
  textClass: string;
  badgeClass: string;
}

export interface AbilityRadarAxis {
  key: string;
  label: string;
  areaIds: string[];
  /** 0–100 平滑后雷达维度得分。 */
  score: number;
  /** 已评估节点的真实 Elo 均分（无真实作答时为 null）。 */
  avgAbility: number | null;
  totalNodes: number;
  masteredCount: number;
  placedCount: number;
  assessedCount: number;
  reviewCount: number;
}

export interface KnowledgeAbilityProfile {
  /** 综合 Rating（800–2400）；无真实做题能力记录时为 null。 */
  rating: number | null;
  /** 0–100 综合能力指数（含广度置信系数）。 */
  abilityIndex: number;
  /** 站内真实排名（1 = 第一名；未定级或后端未返回时为 null）。 */
  rank: number | null;
  /** 全站已定级用户数。 */
  ratedUsers: number;
  /** 百分位来源：优先站内真实排名（`site`），旧接口无此字段时回退 Elo 估算（`estimated`）。 */
  percentileSource: 'site' | 'estimated' | 'none';
  tier: RatingTierInfo;
  assessedCount: number;
  masteredCount: number;
  placedCount: number;
  learningCount: number;
  reviewCount: number;
  totalNodes: number;
  axes: AbilityRadarAxis[];
  strongestAxis: AbilityRadarAxis | null;
  weakestAxis: AbilityRadarAxis | null;
}

export interface RadarSvgAxisPoint extends AbilityRadarAxis {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  pointX: number;
  pointY: number;
  labelX: number;
  labelY: number;
  textAnchor: 'start' | 'middle' | 'end';
}

export interface RadarSvgGeometry {
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  rings: string[];
  axes: RadarSvgAxisPoint[];
  polygonPoints: string;
}

/** 官方 14 领域 → 6 维 AI 能力雷达映射。 */
const OFFICIAL_RADAR_GROUPS: ReadonlyArray<{ key: string; label: string; areaIds: readonly string[] }> = [
  { key: 'foundations', label: '数理基础', areaIds: ['ai', 'math', 'prog'] },
  { key: 'ml', label: '数据与 ML', areaIds: ['data', 'ml'] },
  { key: 'dl', label: '深度学习', areaIds: ['dl'] },
  { key: 'vision', label: '计算机视觉', areaIds: ['cv'] },
  { key: 'llm', label: '语言与大模型', areaIds: ['nlp', 'llm', 'llm-train'] },
  { key: 'systems', label: 'RL 与智能体', areaIds: ['rl', 'llm-infer', 'llm-app', 'llm-eval'] },
];

/** 标熟节点在雷达图覆盖度中的保守基线分（不计入真实 Rating）。 */
const PLACED_RADAR_BASELINE = 45;
/** 单维度达到无衰减均分所需的最少活跃节点数。 */
const AXIS_SMOOTH_MIN_NODES = 4;
/** 综合 Rating 达到满广度置信度所需的真实评估节点数。 */
const RATING_FULL_CONFIDENCE_NODES = 8;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** Elo 分布百分位估算参数（均值 1350、Logistic 尺度 360，单调映射为 TOP XX%）。 */
const RATING_PERCENTILE_CENTER = 1350;
const RATING_PERCENTILE_SCALE = 360;

/** 根据 Elo Rating 估算前百分位（0.1–99）；未定级返回 null。 */
export function estimateRatingTopPercent(rating: number | null): number | null {
  if (rating === null || !Number.isFinite(rating)) return null;
  const raw = 100 / (1 + Math.pow(10, (rating - RATING_PERCENTILE_CENTER) / RATING_PERCENTILE_SCALE));
  if (raw < 1) {
    return Math.max(0.1, Math.round(raw * 10) / 10);
  }
  return Math.min(99, Math.max(1, Math.round(raw)));
}

/** 将百分位格式化为 `TOP XX%` 标签（仅 1 名已定级用户且排第 1 时展示 `#1 / 1`）。 */
export function formatTopPercentLabel(
  topPercent: number | null,
  options?: { rank?: number | null; ratedUsers?: number },
): string {
  if (topPercent === null || !Number.isFinite(topPercent)) return '未定级';
  if (options?.ratedUsers === 1 && options?.rank === 1) return '#1 / 1';
  const formatted = topPercent < 1 ? topPercent.toFixed(1) : String(Math.round(topPercent));
  return `TOP ${formatted}%`;
}

/**
 * 根据 Rating 与可选的站内真实百分位，返回 `TOP XX%` 标签与 Precision Instrument 语义样式。
 */
export function resolveRatingTier(
  rating: number | null,
  options?: { topPercent?: number | null; rank?: number | null; ratedUsers?: number },
): RatingTierInfo {
  if (rating === null || !Number.isFinite(rating)) {
    return {
      code: 'unrated',
      label: '未定级',
      topPercent: null,
      textClass: 'text-text-muted',
      badgeClass: 'bg-bg-sunken text-text-muted',
    };
  }
  const hasRealPercent = typeof options?.topPercent === 'number' && Number.isFinite(options.topPercent);
  const topPercent = hasRealPercent ? options!.topPercent! : estimateRatingTopPercent(rating);
  if (topPercent === null) {
    return {
      code: 'unrated',
      label: '未定级',
      topPercent: null,
      textClass: 'text-text-muted',
      badgeClass: 'bg-bg-sunken text-text-muted',
    };
  }
  const label = formatTopPercentLabel(topPercent, {
    rank: options?.rank,
    ratedUsers: options?.ratedUsers,
  });

  // 按站内前百分位分档着色（单人榜按 Rating 兜底）
  const usePercentTier = hasRealPercent && (options?.ratedUsers ?? 0) >= 2;
  if (usePercentTier ? topPercent <= 1 : rating >= 2000) {
    return {
      code: 'grandmaster',
      label,
      topPercent,
      textClass: 'text-verdict-wrong',
      badgeClass: 'bg-verdict-wrong-bg text-verdict-wrong',
    };
  }
  if (usePercentTier ? topPercent <= 5 : rating >= 1700) {
    return {
      code: 'master',
      label,
      topPercent,
      textClass: 'text-verdict-partial',
      badgeClass: 'bg-verdict-partial-bg text-verdict-partial',
    };
  }
  if (usePercentTier ? topPercent <= 15 : rating >= 1400) {
    return {
      code: 'expert',
      label,
      topPercent,
      textClass: 'text-primary-dark',
      badgeClass: 'bg-primary-bg text-primary-dark',
    };
  }
  if (usePercentTier ? topPercent <= 35 : rating >= 1200) {
    return {
      code: 'specialist',
      label,
      topPercent,
      textClass: 'text-primary',
      badgeClass: 'bg-primary-bg text-primary',
    };
  }
  if (usePercentTier ? topPercent <= 65 : rating >= 1000) {
    return {
      code: 'pupil',
      label,
      topPercent,
      textClass: 'text-signal',
      badgeClass: 'bg-verdict-accepted-bg text-verdict-accepted',
    };
  }
  return {
    code: 'newbie',
    label,
    topPercent,
    textClass: 'text-text-secondary',
    badgeClass: 'bg-bg-sunken text-text-secondary',
  };
}

/**
 * 基于知识图谱与当前用户掌握度，计算主页展示所需的 Rating 与多维能力雷达画像。
 */
export function buildKnowledgeAbilityProfile(
  graph: KnowledgeGraph | null,
  mastery: MyMasteryView | null,
): KnowledgeAbilityProfile {
  const items = mastery?.items ?? [];
  const masteryByNode = new Map(items.map((item) => [item.node_id, item]));
  const placedSet = new Set(mastery?.placed_nodes ?? []);

  // 1. 统计全图真实评估能力分 → 计算 Rating
  let weightedSum = 0;
  let weightTotal = 0;
  let assessedCount = 0;
  let masteredCount = 0;
  let learningCount = 0;
  let reviewCount = 0;

  for (const item of items) {
    if (item.state === 'mastered') masteredCount++;
    else if (item.state === 'learning') learningCount++;
    if (item.needs_review) reviewCount++;

    const score = displayAbilityScore(item);
    if (score !== null && score > 0) {
      const weight = Math.max(
        0.5,
        typeof item.evidence_weight === 'number' && Number.isFinite(item.evidence_weight) && item.evidence_weight > 0
          ? item.evidence_weight
          : item.state === 'mastered'
          ? 2
          : 1,
      );
      weightedSum += score * weight;
      weightTotal += weight;
      assessedCount++;
    }
  }

  let placedCount = 0;
  for (const nodeId of placedSet) {
    if (masteryByNode.get(nodeId)?.state !== 'mastered') {
      placedCount++;
    }
  }

  let rating: number | null = null;
  let abilityIndex = 0;
  let rank: number | null = null;
  let ratedUsers = 0;
  let percentileSource: 'site' | 'estimated' | 'none' = 'none';

  const summary = mastery?.rating_summary;
  if (summary) {
    rating = summary.rating;
    abilityIndex = summary.ability_index;
    rank = summary.rank;
    ratedUsers = summary.rated_users;
    assessedCount = summary.assessed_nodes;
    percentileSource = summary.rating !== null && summary.top_percent !== null ? 'site' : 'none';
  } else if (assessedCount > 0 && weightTotal > 0) {
    const weightedAvg = weightedSum / weightTotal;
    const breadthFactor = Math.min(
      1,
      0.55 + 0.45 * Math.min(1, assessedCount / RATING_FULL_CONFIDENCE_NODES),
    );
    abilityIndex = Math.round(clamp(weightedAvg * breadthFactor, 0, 100));
    rating = Math.round(800 + abilityIndex * 16);
    percentileSource = 'estimated';
  }

  const tier = resolveRatingTier(rating, {
    topPercent: summary ? summary.top_percent : undefined,
    rank,
    ratedUsers,
  });

  // 2. 构建雷达维度分组（优先使用官方 6 维映射，自定义知识包自动回退为按 sort 取前 6 领域）
  const nodes = graph?.nodes ?? [];
  const areaIdsPresent = new Set((graph?.areas ?? []).map((a) => a.id));
  const matchedOfficial = OFFICIAL_RADAR_GROUPS.filter((g) => g.areaIds.some((id) => areaIdsPresent.has(id)));
  const groups: ReadonlyArray<{ key: string; label: string; areaIds: readonly string[] }> = matchedOfficial.length >= 3
    ? matchedOfficial
    : [...(graph?.areas ?? [])]
      .sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id))
      .slice(0, 6)
      .map((area) => ({ key: area.id, label: area.name.slice(0, 6), areaIds: [area.id] }));

  const axes: AbilityRadarAxis[] = groups.map((group) => {
    const areaSet = new Set(group.areaIds);
    const groupNodes = nodes.filter((n) => areaSet.has(n.area));
    let axisMastered = 0;
    let axisPlaced = 0;
    let axisAssessed = 0;
    let axisReview = 0;
    let realAbilitySum = 0;
    let radarScoreSum = 0;
    let activeCount = 0;

    for (const node of groupNodes) {
      const m = masteryByNode.get(node.id);
      const realScore = displayAbilityScore(m);
      const isMastered = m?.state === 'mastered';
      const isPlaced = !isMastered && placedSet.has(node.id);
      if (isMastered) axisMastered++;
      else if (isPlaced) axisPlaced++;
      if (m?.needs_review) axisReview++;

      if (realScore !== null && realScore > 0) {
        realAbilitySum += realScore;
        radarScoreSum += realScore;
        axisAssessed++;
        activeCount++;
      } else if (isPlaced) {
        radarScoreSum += PLACED_RADAR_BASELINE;
        activeCount++;
      }
    }

    const totalNodes = groupNodes.length;
    const smoothDenom = Math.max(activeCount, Math.min(totalNodes, AXIS_SMOOTH_MIN_NODES));
    const score = smoothDenom > 0 ? Math.round(clamp(radarScoreSum / smoothDenom, 0, 100)) : 0;

    return {
      key: group.key,
      label: group.label,
      areaIds: [...group.areaIds],
      score,
      avgAbility: axisAssessed > 0 ? Math.round(realAbilitySum / axisAssessed) : null,
      totalNodes,
      masteredCount: axisMastered,
      placedCount: axisPlaced,
      assessedCount: axisAssessed,
      reviewCount: axisReview,
    };
  });

  const nonEmptyAxes = axes.filter((a) => a.score > 0);
  const strongestAxis = nonEmptyAxes.length > 0
    ? [...nonEmptyAxes].sort((a, b) => b.score - a.score || b.masteredCount - a.masteredCount)[0]!
    : null;
  const weakestAxis = nonEmptyAxes.length > 0 && axes.length > 1
    ? [...axes].sort((a, b) => a.score - b.score || a.masteredCount - b.masteredCount)[0]!
    : null;

  return {
    rating,
    abilityIndex,
    rank,
    ratedUsers,
    percentileSource,
    tier,
    assessedCount,
    masteredCount: masteredCount || (mastery?.mastered ?? 0),
    placedCount,
    learningCount: learningCount || (mastery?.learning ?? 0),
    reviewCount,
    totalNodes: nodes.length || (mastery?.total ?? 0),
    axes,
    strongestAxis,
    weakestAxis,
  };
}

/**
 * 计算首页能力雷达图的纯 SVG 几何坐标（宽幅 viewBox 保证中文轴标签左右留白充足、不裁切）。
 */
export function computeAbilityRadarGeometry(
  axes: readonly AbilityRadarAxis[],
  width = 320,
  height = 228,
): RadarSvgGeometry {
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.325;
  const count = axes.length;
  if (count < 3) {
    return { width, height, cx, cy, radius, rings: [], axes: [], polygonPoints: '' };
  }

  const angleFor = (idx: number) => -Math.PI / 2 + (idx * 2 * Math.PI) / count;
  const rings = [0.25, 0.5, 0.75, 1].map((scale) =>
    Array.from({ length: count }, (_, idx) => {
      const a = angleFor(idx);
      const x = cx + Math.cos(a) * radius * scale;
      const y = cy + Math.sin(a) * radius * scale;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ')
  );

  const points: RadarSvgAxisPoint[] = axes.map((axis, idx) => {
    const a = angleFor(idx);
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const ratio = clamp(axis.score / 100, 0, 1);
    const x2 = cx + cos * radius;
    const y2 = cy + sin * radius;
    const pointX = cx + cos * radius * ratio;
    const pointY = cy + sin * radius * ratio;
    const labelDist = radius + 18;
    const labelX = cx + cos * labelDist;
    const labelY = cy + sin * labelDist;
    const textAnchor: 'start' | 'middle' | 'end' = Math.abs(cos) < 0.2 ? 'middle' : cos > 0 ? 'start' : 'end';

    return {
      ...axis,
      x1: Number(cx.toFixed(1)),
      y1: Number(cy.toFixed(1)),
      x2: Number(x2.toFixed(1)),
      y2: Number(y2.toFixed(1)),
      pointX: Number(pointX.toFixed(1)),
      pointY: Number(pointY.toFixed(1)),
      labelX: Number(labelX.toFixed(1)),
      labelY: Number(labelY.toFixed(1)),
      textAnchor,
    };
  });

  const polygonPoints = points.map((p) => `${p.pointX},${p.pointY}`).join(' ');
  return { width, height, cx, cy, radius, rings, axes: points, polygonPoints };
}
