/// <reference lib="deno.ns" />
// deno-lint-ignore no-import-prefix
import { assert, assertEquals } from 'jsr:@std/assert@^1';
import type { KnowledgeGraph, MyMasteryView } from '../../../utils/domain/education/knowledge.ts';
import {
  buildKnowledgeAbilityProfile,
  computeAbilityRadarGeometry,
  resolveRatingTier,
} from '../../../utils/domain/education/knowledgeProfile.ts';

const officialSampleGraph: KnowledgeGraph = {
  pack: { id: 'official', version: '2026.11.0-draft' },
  areas: [
    { id: 'ai', name: '人工智能基础', sort: 0 },
    { id: 'math', name: '数学基础', sort: 1 },
    { id: 'prog', name: '编程与工具', sort: 2 },
    { id: 'data', name: '数据科学', sort: 3 },
    { id: 'ml', name: '经典机器学习', sort: 4 },
    { id: 'dl', name: '深度学习', sort: 5 },
    { id: 'cv', name: '计算机视觉', sort: 6 },
    { id: 'nlp', name: '自然语言处理', sort: 7 },
    { id: 'rl', name: '强化学习', sort: 8 },
  ],
  nodes: [
    { id: 'ai.intro', area: 'ai', name: 'AI 概论', summary: null, requires: [] },
    { id: 'math.lin', area: 'math', name: '线性代数', summary: null, requires: [] },
    { id: 'prog.py', area: 'prog', name: 'Python', summary: null, requires: [] },
    { id: 'ml.lin', area: 'ml', name: '线性回归', summary: null, requires: ['math.lin'] },
    { id: 'dl.mlp', area: 'dl', name: '多层感知机', summary: null, requires: ['ml.lin'] },
    { id: 'cv.cnn', area: 'cv', name: '卷积网络', summary: null, requires: ['dl.mlp'] },
    { id: 'nlp.tf', area: 'nlp', name: 'Transformer', summary: null, requires: ['dl.mlp'] },
    { id: 'rl.mdp', area: 'rl', name: 'MDP', summary: null, requires: ['dl.mlp'] },
  ],
};

Deno.test('knowledgeProfile: 未做题时保持未定级，标熟不虚构 Rating 但点亮雷达覆盖基线', () => {
  const mastery: MyMasteryView = {
    domain: { id: 'd1', slug: 'main' },
    mastered: 0,
    learning: 0,
    total: 8,
    placed_nodes: ['ai.intro', 'math.lin'],
    items: [],
  };
  const profile = buildKnowledgeAbilityProfile(officialSampleGraph, mastery);
  assertEquals(profile.rating, null);
  assertEquals(profile.tier.code, 'unrated');
  assertEquals(profile.placedCount, 2);
  assertEquals(profile.axes.length, 6);

  const foundations = profile.axes.find((a) => a.key === 'foundations')!;
  // 3 节点中有 2 个标熟（基线 45）：(45*2)/3 = 30
  assertEquals(foundations.score, 30);
  assertEquals(foundations.avgAbility, null);
  assertEquals(foundations.placedCount, 2);
});

Deno.test('knowledgeProfile: 基于真实 Elo 能力与证据权重计算 Rating 与 6 维雷达几何', () => {
  const mastery: MyMasteryView = {
    domain: { id: 'd1', slug: 'main' },
    mastered: 3,
    learning: 1,
    total: 8,
    placed_nodes: ['ai.intro'],
    items: [
      {
        node_id: 'math.lin',
        name: '线性代数',
        area: 'math',
        state: 'mastered',
        solved_count: 3,
        attempted_count: 3,
        failed_attempts: 0,
        max_passed_difficulty: 72,
        ability_score: 78,
        effective_ability: 78,
        evidence_weight: 3.0,
        needs_review: false,
        problem_count: 4,
      },
      {
        node_id: 'dl.mlp',
        name: '多层感知机',
        area: 'dl',
        state: 'mastered',
        solved_count: 3,
        attempted_count: 4,
        failed_attempts: 1,
        max_passed_difficulty: 80,
        ability_score: 84,
        effective_ability: 72,
        evidence_weight: 2.5,
        needs_review: true,
        problem_count: 3,
      },
      {
        node_id: 'nlp.tf',
        name: 'Transformer',
        area: 'nlp',
        state: 'learning',
        solved_count: 1,
        attempted_count: 2,
        failed_attempts: 1,
        max_passed_difficulty: 60,
        ability_score: 52,
        effective_ability: 52,
        evidence_weight: 1.0,
        needs_review: false,
        problem_count: 3,
      },
    ],
  };

  const profile = buildKnowledgeAbilityProfile(officialSampleGraph, mastery);
  assert(profile.rating !== null && profile.rating >= 1200 && profile.rating <= 2000);
  assertEquals(profile.assessedCount, 3);
  assertEquals(profile.reviewCount, 1);
  assertEquals(profile.strongestAxis?.key, 'dl');

  const geometry = computeAbilityRadarGeometry(profile.axes);
  assertEquals(geometry.rings.length, 4);
  assertEquals(geometry.axes.length, 6);
  assert(geometry.polygonPoints.split(' ').length === 6);

  assertEquals(resolveRatingTier(null).code, 'unrated');
  assertEquals(resolveRatingTier(null).label, '未定级');
  assertEquals(resolveRatingTier(920).code, 'newbie');
  assertEquals(resolveRatingTier(1150).code, 'pupil');
  assertEquals(resolveRatingTier(1320).code, 'specialist');
  assertEquals(resolveRatingTier(1560).code, 'expert');
  assertEquals(resolveRatingTier(1850).code, 'master');
  assertEquals(resolveRatingTier(2100).code, 'grandmaster');
  assert(/^TOP \d+(\.\d)?%$/.test(resolveRatingTier(1560).label));
  assert((resolveRatingTier(1850).topPercent ?? 100) < (resolveRatingTier(1320).topPercent ?? 0));
  assert((resolveRatingTier(2100).topPercent ?? 100) <= 1);

  // 优先采用后端返回的站内真实排名百分位
  const withSiteRank = buildKnowledgeAbilityProfile(officialSampleGraph, {
    ...mastery,
    rating_summary: {
      rating: 1936,
      ability_index: 71,
      assessed_nodes: 29,
      rank: 2,
      rated_users: 20,
      top_percent: 10,
    },
  });
  assertEquals(withSiteRank.percentileSource, 'site');
  assertEquals(withSiteRank.rank, 2);
  assertEquals(withSiteRank.ratedUsers, 20);
  assertEquals(withSiteRank.tier.label, 'TOP 10%');

  // 仅 1 名已定级用户时展示 #1 / 1，避免误导为 TOP 100%
  const solo = resolveRatingTier(1500, { topPercent: 100, rank: 1, ratedUsers: 1 });
  assertEquals(solo.label, '#1 / 1');
});
