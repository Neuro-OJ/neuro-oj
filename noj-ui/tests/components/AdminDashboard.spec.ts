import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import Dashboard from '~/pages/admin/index.vue';

const get = vi.fn();
const poll = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('definePageMeta', vi.fn());
  vi.stubGlobal('useRequireLogin', vi.fn());
  vi.stubGlobal('useAuth', () => ({ isLoggedIn: ref(true) }));
  vi.stubGlobal('useApi', () => ({ api: { get } }));
  vi.stubGlobal('usePolling', poll);
});

async function mountDashboard(redisOk: boolean, queueLength: number, nodes: boolean[]) {
  const responses: Record<string, unknown> = {
    '/api/v1/admin/submission/queue/health': { redis_ok: redisOk, judge: { queue_length: queueLength } },
    '/api/v1/admin/judge-nodes': { data: nodes.map((online) => ({ online })) },
    '/api/v1/instance/queue': { stats: { completed_today: 0, pending_count: 0, judging_count: 0 } },
  };
  get.mockImplementation((url: string) => Promise.resolve(responses[url] ?? { data: [], total: 0 }));
  const view = mount(Dashboard, {
    global: {
      stubs: { AdminPageHeader: true, AdminRefreshControl: true, NuxtLink: true, UIcon: true, UButton: true },
    },
  });
  await flushPromises();
  return view;
}

describe('后台仪表盘基础设施信号', () => {
  it('独立显示数据库、Redis 探测结果，未注册评测机不亮绿灯', async () => {
    const view = await mountDashboard(false, 0, []);
    expect(view.findAll('dl dd').map((item) => item.text())).toEqual([
      '请求成功',
      '队列查询成功',
      'PING 失败',
      '暂无节点',
    ]);
    expect(view.findAll('dl .bg-signal')).toHaveLength(2);
  });

  it('区分查询失败、离线节点与无探测数据，轮询失败不保留过时状态', async () => {
    const view = await mountDashboard(true, -1, [true, false]);
    expect(view.findAll('dl dd').map((item) => item.text())).toEqual([
      '请求成功',
      '队列查询失败',
      'PING 成功',
      '1/2 在线',
    ]);
    get.mockRejectedValue(new Error('timeout'));
    await poll.mock.calls[0]![0].fetcher();
    await flushPromises();
    expect(view.findAll('dl dd').map((item) => item.text())).toEqual(['未知', '未知', '未知', '未知']);
    expect(view.findAll('dl .bg-signal')).toHaveLength(0);
  });
});
