/// <reference lib="deno.ns" />
// deno-lint-ignore no-import-prefix
import { assert, assertEquals } from 'jsr:@std/assert@^1';
import type { KnowledgeGraph, MasteryItem } from '../../../utils/domain/education/knowledge.ts';
import {
  buildGlobalSkillTreeLayout,
  buildMacroAreaGraphLayout,
  buildSkillTreeLayout,
  collectAreaDependencyChain,
  collectDependencyChain,
  summarizeSkillTreeAreas,
} from '../../../utils/domain/education/knowledgeTree.ts';

const sampleGraph: KnowledgeGraph = {
  pack: { id: 'official', version: '2026.11.0-draft' },
  areas: [
    { id: 'prog', name: '编程与工具', sort: 0 },
    { id: 'ml', name: '经典机器学习', sort: 1 },
  ],
  nodes: [
    {
      id: 'prog.python',
      area: 'prog',
      name: 'Python 基础',
      summary: '语法与数据结构',
      syllabus: ['noai', 'lmcc'],
      doc: 'docs/prog.python.md',
      requires: [],
      problem_count: 4,
    },
    {
      id: 'ml.linear',
      area: 'ml',
      name: '线性回归',
      summary: '最小二乘与梯度下降',
      syllabus: ['ioai', 'noai'],
      doc: 'docs/ml.linear-regression.md',
      requires: ['prog.python'],
      problem_count: 3,
    },
    {
      id: 'ml.logistic',
      area: 'ml',
      name: '逻辑回归',
      summary: '交叉熵分类',
      syllabus: ['ioai', 'noai'],
      doc: null,
      requires: ['ml.linear'],
      problem_count: 2,
    },
    {
      id: 'ml.ensemble',
      area: 'ml',
      name: '集成学习',
      summary: 'Bagging 与 Boosting',
      syllabus: ['ioai'],
      doc: null,
      requires: ['ml.logistic'],
      problem_count: 0,
    },
  ],
};

function masteryMap(
  items: Array<
    Pick<
      MasteryItem,
      | 'node_id'
      | 'state'
      | 'solved_count'
      | 'problem_count'
      | 'ability_score'
      | 'effective_ability'
      | 'needs_review'
    >
  >,
) {
  return new Map(items.map((item) => [item.node_id, item]));
}

Deno.test('knowledgeTree: 拓扑深度分层、跨领域前置与状态派生', () => {
  const mastery = masteryMap([
    {
      node_id: 'prog.python',
      state: 'mastered',
      solved_count: 3,
      problem_count: 4,
      ability_score: 82,
      effective_ability: 68,
      needs_review: true,
    },
    {
      node_id: 'ml.linear',
      state: 'learning',
      solved_count: 1,
      problem_count: 3,
      ability_score: 48,
      effective_ability: 48,
      needs_review: false,
    },
  ]);
  const layout = buildSkillTreeLayout(sampleGraph, {
    areaId: 'ml',
    masteryByNode: mastery,
    recommendedIds: new Set(['ml.linear']),
  });

  assertEquals(layout.columns, 3);
  assertEquals(layout.nodes.length, 3);
  assertEquals(layout.edges.length, 2);

  const linear = layout.nodes.find((n) => n.node.id === 'ml.linear')!;
  const logistic = layout.nodes.find((n) => n.node.id === 'ml.logistic')!;
  const ensemble = layout.nodes.find((n) => n.node.id === 'ml.ensemble')!;

  assertEquals(linear.column, 0);
  assertEquals(logistic.column, 1);
  assertEquals(ensemble.column, 2);

  assertEquals(linear.status, 'learning');
  assertEquals(linear.abilityScore, 48);
  assertEquals(linear.needsReview, false);
  assertEquals(linear.hasDoc, true);
  assertEquals(linear.externalRequires, [
    { id: 'prog.python', name: 'Python 基础', area: 'prog', completed: true },
  ]);
  // ml.linear 处于 learning 而未 mastered，因此 ml.logistic 仍为 locked。
  assertEquals(logistic.status, 'locked');
  assertEquals(logistic.abilityScore, null);
  assertEquals(logistic.needsReview, false);
  assert(layout.edges.some((e) => e.fromId === 'ml.linear' && e.toId === 'ml.logistic' && e.path.startsWith('M ')));

  const progLayout = buildSkillTreeLayout(sampleGraph, {
    areaId: 'prog',
    masteryByNode: mastery,
  });
  const pyNode = progLayout.nodes.find((n) => n.node.id === 'prog.python')!;
  assertEquals(pyNode.abilityScore, 68);
  assertEquals(pyNode.needsReview, true);
});

Deno.test('knowledgeTree: 摸底放置与推荐标记可解锁后续节点', () => {
  const layout = buildSkillTreeLayout(sampleGraph, {
    areaId: 'ml',
    placedNodeIds: new Set(['ml.linear']),
    recommendedIds: new Set(['ml.logistic']),
  });

  const linear = layout.nodes.find((n) => n.node.id === 'ml.linear')!;
  const logistic = layout.nodes.find((n) => n.node.id === 'ml.logistic')!;
  const ensemble = layout.nodes.find((n) => n.node.id === 'ml.ensemble')!;

  assertEquals(linear.status, 'placed');
  assertEquals(logistic.status, 'recommended');
  assertEquals(ensemble.status, 'locked');
});

Deno.test('knowledgeTree: 支持考纲筛选与仅看有题节点', () => {
  const noaiOnly = buildSkillTreeLayout(sampleGraph, {
    areaId: 'ml',
    syllabus: 'noai',
    onlyWithProblems: true,
  });
  assertEquals(noaiOnly.nodes.map((n) => n.node.id), ['ml.linear', 'ml.logistic']);

  const summaries = summarizeSkillTreeAreas(
    sampleGraph,
    masteryMap([{ node_id: 'prog.python', state: 'mastered', solved_count: 3, problem_count: 4 }]),
    new Set(['ml.linear']),
  );
  assertEquals(summaries.length, 2);
  assertEquals(summaries[0]!.masteredCount, 1);
  assertEquals(summaries[0]!.docCount, 1);
  assertEquals(summaries[1]!.placedCount, 1);
  assertEquals(summaries[1]!.availableProblems, 5);
});

Deno.test('knowledgeTree: 全图总览布局（跨领域阶段分层、跨领域边与完整依赖链收集）', () => {
  const mastery = masteryMap([
    {
      node_id: 'prog.python',
      state: 'mastered',
      solved_count: 3,
      problem_count: 4,
      ability_score: 80,
      effective_ability: 64,
      needs_review: true,
    },
    {
      node_id: 'ml.linear',
      state: 'learning',
      solved_count: 1,
      problem_count: 3,
      ability_score: 50,
      effective_ability: 50,
      needs_review: false,
    },
  ]);

  const global = buildGlobalSkillTreeLayout(sampleGraph, {
    masteryByNode: mastery,
  });
  assertEquals(global.clusters.length, 2);
  assertEquals(global.nodes.length, 4);
  assertEquals(global.stageCount, 2);

  const progCluster = global.clusters.find((c) => c.areaId === 'prog')!;
  const mlCluster = global.clusters.find((c) => c.areaId === 'ml')!;
  assertEquals(progCluster.stage, 0);
  assertEquals(mlCluster.stage, 1);
  assert(mlCluster.x > progCluster.x + progCluster.width);
  assertEquals(progCluster.reviewCount, 1);

  const crossEdge = global.edges.find((e) => e.fromId === 'prog.python' && e.toId === 'ml.linear');
  assert(crossEdge);
  assertEquals(crossEdge.crossArea, true);
  const intraEdge = global.edges.find((e) => e.fromId === 'ml.linear' && e.toId === 'ml.logistic');
  assert(intraEdge);
  assertEquals(intraEdge.crossArea, false);

  const chain = collectDependencyChain(sampleGraph, 'ml.linear');
  assertEquals([...chain.ancestors], ['prog.python']);
  assertEquals([...chain.descendants].sort(), ['ml.ensemble', 'ml.logistic']);

  const summaries = summarizeSkillTreeAreas(sampleGraph, mastery);
  assertEquals(summaries[0]!.reviewCount, 1);
  assertEquals(summaries[0]!.avgAbility, 64);
  assertEquals(summaries[1]!.avgAbility, 50);
});

Deno.test('knowledgeTree: 宏观领域总览 DAG（聚合卡片、折线管道与领域依赖链）', () => {
  const macro = buildMacroAreaGraphLayout(sampleGraph);
  assertEquals(macro.cards.length, 2);
  assertEquals(macro.stageCount, 2);
  assertEquals(macro.edges.length, 1);

  const prog = macro.cards.find((c) => c.areaId === 'prog')!;
  const ml = macro.cards.find((c) => c.areaId === 'ml')!;
  assertEquals(prog.stage, 0);
  assertEquals(ml.stage, 1);
  assert(ml.x > prog.x + prog.width);
  assertEquals(prog.hasOutgoing, true);
  assertEquals(ml.hasIncoming, true);
  // 节点数 ≤ 4 自动内联展开
  assertEquals(prog.autoExpanded, true);
  assertEquals(prog.expanded, true);

  const areaChain = collectAreaDependencyChain(macro.edges, 'ml');
  assertEquals([...areaChain.ancestors], ['prog']);
  assertEquals([...areaChain.descendants], []);
});
