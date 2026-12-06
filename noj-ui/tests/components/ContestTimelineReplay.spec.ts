import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ContestTimelineReplay from '~/components/contest/ContestTimelineReplay.vue';
import type { ContestTimelineResponse } from '~/utils/generated/api-contracts';

const sampleTimeline: ContestTimelineResponse = {
  contest_id: 'c1',
  type: 'kaggle',
  start_time: '2026-01-01T00:00:00.000Z',
  end_time: '2026-01-01T03:00:00.000Z',
  penalty_minutes: 20,
  total_events: 2,
  truncated: false,
  problems: [
    { id: 'p1', label: 'A', title: 'Alpha', kind: 'ai', max_score: 10000 },
  ],
  participants: [
    { user_id: 'u1', username: 'alice' },
    { user_id: 'u2', username: 'bob' },
  ],
  events: [
    {
      receipt_sequence: '10',
      submission_id: 's1',
      user_id: 'u1',
      username: 'alice',
      problem_id: 'p1',
      problem_label: 'A',
      received_at: '2026-01-01T00:10:00.000Z',
      elapsed_ms: 600_000,
      state: 'graded',
      score: 6000,
      raw_score: 6000,
      accepted: false,
      verdict: 'PA',
      is_improvement: true,
    },
    {
      receipt_sequence: '20',
      submission_id: 's2',
      user_id: 'u2',
      username: 'bob',
      problem_id: 'p1',
      problem_label: 'A',
      received_at: '2026-01-01T00:25:00.000Z',
      elapsed_ms: 1_500_000,
      state: 'graded',
      score: 9000,
      raw_score: 9000,
      accepted: false,
      verdict: 'PA',
      is_improvement: true,
    },
  ],
};

describe('ContestTimelineReplay', () => {
  it('默认展示终盘榜单并支持点击事件回溯到指定受理序号', async () => {
    const wrapper = mount(ContestTimelineReplay, {
      props: { timeline: sampleTimeline },
      global: {
        stubs: {
          UAlert: true,
          UButton: {
            props: ['disabled'],
            template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
          },
          USelect: {
            props: ['modelValue', 'items'],
            template: '<select :value="modelValue" />',
          },
          USlider: {
            props: ['modelValue', 'min', 'max', 'step', 'disabled'],
            emits: ['update:modelValue'],
            template:
              '<div data-testid="replay-slider" :data-value="modelValue" :data-min="min" :data-max="max" @click="$emit(\'update:modelValue\', 1)" />',
          },
          UTable: {
            props: ['data', 'columns', 'meta', 'ui'],
            template: `<div data-testid="replay-table">
              <div v-for="item in data" :key="item.user_id">
                <slot name="rank-cell" :row="{ original: item }" />
                <span>{{ item.username }}</span>
                <slot name="score-cell" :row="{ original: item }" />
                <slot name="penalty_ms-cell" :row="{ original: item }" />
                <slot name="cells-cell" :row="{ original: item }" />
              </div>
            </div>`,
          },
        },
      },
    });

    // 默认停在终盘（#2 / 2），bob 90.00 分排第 1
    expect(wrapper.text()).toContain('#2 / 2');
    expect(wrapper.text()).toContain('90.00');
    expect(wrapper.text()).toContain('seq 20');

    // 通过 USlider 拖动定位到第 1 条（#1 · seq 10），回到 alice 领跑时刻
    const slider = wrapper.find('[data-testid="replay-slider"]');
    expect(slider.attributes('data-min')).toBe('0');
    expect(slider.attributes('data-max')).toBe('2');
    expect(slider.attributes('data-value')).toBe('2');
    await slider.trigger('click');

    expect(wrapper.text()).toContain('#1 / 2');
    expect(wrapper.text()).toContain('seq 10');
    expect(wrapper.text()).toContain('60.00');

    // 点击事件流里的第 2 条提交（#2 · seq 20），跳回终盘
    const eventButtons = wrapper.findAll('ul button');
    expect(eventButtons).toHaveLength(2);
    await eventButtons[1]!.trigger('click');

    expect(wrapper.text()).toContain('#2 / 2');
    expect(wrapper.text()).toContain('seq 20');
    wrapper.unmount();
  });
});
