import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { computed, ref } from 'vue';
import HomeAbilityCard from '~/components/home/HomeAbilityCard.vue';
import type { KnowledgeGraph, MyMasteryView } from '~/utils/domain/education/knowledge';

const isLoggedIn = ref(true);
const user = ref<{ id: string } | null>({ id: 'u1' });
const disabled = ref(false);
const loadGraph = vi.fn<() => Promise<KnowledgeGraph | null>>();
const loadMyMastery = vi.fn<() => Promise<MyMasteryView | null>>();

const sampleGraph: KnowledgeGraph = {
  pack: { id: 'official', version: '2026.11.0-draft' },
  areas: [
    { id: 'ai', name: '人工智能基础', sort: 0 },
    { id: 'ml', name: '经典机器学习', sort: 1 },
    { id: 'dl', name: '深度学习', sort: 2 },
    { id: 'cv', name: '计算机视觉', sort: 3 },
    { id: 'nlp', name: '自然语言处理', sort: 4 },
    { id: 'rl', name: '强化学习', sort: 5 },
  ],
  nodes: [
    { id: 'ai.intro', area: 'ai', name: 'AI 概论', summary: null, requires: [] },
    { id: 'ml.lin', area: 'ml', name: '线性回归', summary: null, requires: [] },
    { id: 'dl.mlp', area: 'dl', name: '多层感知机', summary: null, requires: [] },
    { id: 'cv.cnn', area: 'cv', name: '卷积网络', summary: null, requires: [] },
    { id: 'nlp.tf', area: 'nlp', name: 'Transformer', summary: null, requires: [] },
    { id: 'rl.mdp', area: 'rl', name: 'MDP', summary: null, requires: [] },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  isLoggedIn.value = true;
  user.value = { id: 'u1' };
  disabled.value = false;
  vi.stubGlobal('computed', computed);
  vi.stubGlobal('ref', ref);
  vi.stubGlobal('useAuth', () => ({ isLoggedIn, user }));
  vi.stubGlobal('useKnowledge', () => ({ disabled, loadGraph, loadMyMastery }));
});

const mountCard = () =>
  mount(HomeAbilityCard, {
    props: { domainSlug: 'main' },
    global: {
      stubs: {
        UIcon: true,
        UButton: { props: ['to'], template: '<a :href="to"><slot /></a>' },
        NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
      },
    },
  });

describe('HomeAbilityCard', () => {
  it('登录后展示 Elo Rating、段位与 6 维能力雷达图', async () => {
    loadGraph.mockResolvedValue(sampleGraph);
    loadMyMastery.mockResolvedValue({
      domain: { id: 'd1', slug: 'main' },
      mastered: 2,
      learning: 1,
      total: 6,
      placed_nodes: [],
      rating_summary: {
        rating: 1760,
        ability_index: 60,
        assessed_nodes: 2,
        rank: 3,
        rated_users: 50,
        top_percent: 6,
      },
      items: [
        {
          node_id: 'dl.mlp',
          name: '多层感知机',
          area: 'dl',
          state: 'mastered',
          solved_count: 3,
          attempted_count: 3,
          failed_attempts: 0,
          max_passed_difficulty: 75,
          ability_score: 80,
          effective_ability: 80,
          evidence_weight: 3,
          needs_review: false,
          problem_count: 3,
        },
        {
          node_id: 'ml.lin',
          name: '线性回归',
          area: 'ml',
          state: 'mastered',
          solved_count: 3,
          attempted_count: 3,
          failed_attempts: 0,
          max_passed_difficulty: 65,
          ability_score: 70,
          effective_ability: 70,
          evidence_weight: 2,
          needs_review: false,
          problem_count: 3,
        },
      ],
    });

    const wrapper = mountCard();
    await flushPromises();

    expect(wrapper.find('[data-testid="home-ability-card"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="home-ability-rating"]').text()).toBe('1760');
    expect(wrapper.find('[data-testid="home-ability-tier"]').text()).toBe('TOP 6%');
    expect(wrapper.text()).toContain('站内 #3/50');
    expect(wrapper.find('[data-testid="home-ability-radar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="home-ability-radar-polygon"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="home-ability-knowledge-link"]').attributes('href')).toBe('/d/main/knowledge');
    wrapper.unmount();
  });

  it('未做题用户展示未定级与定级引导，未登录或功能关闭时不渲染', async () => {
    loadGraph.mockResolvedValue(sampleGraph);
    loadMyMastery.mockResolvedValue({
      domain: { id: 'd1', slug: 'main' },
      mastered: 0,
      learning: 0,
      total: 6,
      placed_nodes: [],
      items: [],
    });

    const wrapper = mountCard();
    await flushPromises();
    expect(wrapper.find('[data-testid="home-ability-rating"]').text()).toBe('—');
    expect(wrapper.find('[data-testid="home-ability-tier"]').text()).toBe('未定级');
    expect(wrapper.text()).toContain('去定级 →');
    wrapper.unmount();

    disabled.value = true;
    const disabledWrapper = mountCard();
    await flushPromises();
    expect(disabledWrapper.find('[data-testid="home-ability-card"]').exists()).toBe(false);
    disabledWrapper.unmount();
  });
});
