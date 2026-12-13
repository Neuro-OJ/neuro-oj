import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { computed, defineComponent, h, ref, Suspense, watch } from 'vue';
import CommunityIndex from '~/components/community/CommunityIndex.vue';
vi.mock('~/composables/useToast', () => ({ useToast: () => ({ toast: { error: vi.fn() } }) }));
vi.mock('~/composables/useBanStatus', () => ({ useBanStatus: () => ({ userBanned: ref(false) }) }));
const get = vi.fn(), configError = ref<unknown>(null);
const permissions = ref<Record<string, boolean>>({});
function member(moderate = false) {
  vi.stubGlobal('useAuth', () => ({ isLoggedIn: ref(true), user: ref({ id: 'member' }) }));
  permissions.value = { discussion: true, solution: true, moderate };
}
beforeEach(() => {
  vi.clearAllMocks();
  configError.value = null;
  permissions.value = {};
  for (const [name, value] of Object.entries({ ref, computed, watch })) vi.stubGlobal(name, value);
  vi.stubGlobal(
    'useCommunityScope',
    () => ({
      capture: () => ({
        key: 'school',
        apiPath: (p: string) => `/school/${p}`,
        href: (p: string) => `/d/school/community/${p}`,
        isCurrent: () => true,
      }),
    }),
  );
  vi.stubGlobal('useAuth', () => ({ isLoggedIn: ref(false), user: ref(null) }));
  vi.stubGlobal('useRoute', () => ({ query: {}, fullPath: '/d/school/community' }));
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn() }));
  const config = ref({ enabled: true, discussions_enabled: true, solutions_enabled: true, permissions });
  vi.stubGlobal(
    'useCommunity',
    () => ({ config, error: configError, loadConfig: () => Promise.resolve(config.value) }),
  );
  vi.stubGlobal('useDialog', () => ({ dialog: {} }));
  vi.stubGlobal('useReportModal', () => ({ open: vi.fn() }));
  vi.stubGlobal('useApi', () => ({ api: { get } }));
  vi.stubGlobal('useAsyncData', async (_key: string, load: () => Promise<unknown>) => {
    const data = ref<unknown>(null), error = ref<unknown>(null), status = ref('pending');
    const refresh = async () => {
      try {
        data.value = await load();
        error.value = null;
        status.value = 'success';
      } catch (e) {
        error.value = e;
        status.value = 'error';
      }
    };
    await refresh();
    return { data, error, status, refresh };
  });
  get.mockImplementation((path: string) =>
    Promise.resolve(path.endsWith('/counts') ? { data: {} } : { data: [], next_cursor: null })
  );
});
async function view() {
  const result = mount(
    defineComponent({ setup: () => () => h(Suspense, null, { default: () => h(CommunityIndex) }) }),
    {
      global: {
        stubs: {
          UAlert: { props: ['title'], template: '<aside>{{ title }}<slot name="actions" /></aside>' },
          UButton: { template: '<button><slot /></button>' },
          UIcon: true,
          NuxtLink: true,
          UserIdentity: true,
          NuxtTime: true,
          MarkdownEditor: true,
          USelect: { props: ['modelValue'], template: '<span>{{ modelValue }}</span>' },
        },
      },
    },
  );
  await flushPromises();
  return result;
}
describe('社区首屏失败与恢复', () => {
  it('列表故障显示真实错误，重试成功后才显示空态', async () => {
    get.mockRejectedValueOnce({ data: { error: '帖子服务暂不可用' }, statusCode: 503 });
    const result = await view();
    expect(result.text()).toContain('帖子服务暂不可用');
    expect(result.text()).not.toContain('还没有内容');
    await result.findAll('button').find((b) => b.text() === '重试加载社区')!.trigger('click');
    await flushPromises();
    expect(result.text()).toContain('还没有内容');
    expect(result.text()).not.toContain('帖子服务暂不可用');
    expect(result.text()).not.toContain('来发布第一篇');
    result.unmount();
  });
  it('配置读取失败不伪装成模块关闭，也不请求帖子', async () => {
    configError.value = { data: { error: '无法读取本域社区配置' }, statusCode: 503 };
    const result = await view();
    expect(result.text()).toContain('无法读取本域社区配置');
    expect(result.text()).not.toContain('社区功能暂未启用');
    expect(get).not.toHaveBeenCalled();
    result.unmount();
  });
});

describe('讨论板块与发布入口', () => {
  it('无板块时引导管理员建板，题解仍可发布', async () => {
    member(true);
    vi.stubGlobal('useRoute', () => ({ query: { compose: '1' }, fullPath: '/d/school/community?compose=1' }));
    const result = await view();
    expect(result.text()).toContain('请先创建或启用板块');
    expect(result.findAll('button').find((b) => b.text() === '管理板块')?.attributes('to')).toBe(
      '/d/school/community/manage',
    );
    expect(result.text()).not.toContain('来发布第一篇');
    expect(result.text()).not.toContain('发布内容');
    expect(result.find('input[placeholder="讨论标题"]').exists()).toBe(false);
    await result.findAll('[role="tab"]').find((tab) => tab.text() === '题解')!.trigger('click');
    await flushPromises();
    expect(result.text()).not.toContain('管理板块');
    await result.findAll('button').find((b) => b.text() === '发布内容')!.trigger('click');
    expect(result.find('input[placeholder="题解标题"]').exists()).toBe(true);
    result.unmount();
  });
  it('普通成员无板块时提示联系管理员，不暴露管理入口', async () => {
    member();
    const result = await view();
    expect(result.text()).toContain('请联系社区管理员开通板块');
    expect(result.text()).not.toContain('管理板块');
    expect(result.text()).not.toContain('发布内容');
    result.unmount();
  });
  it('板块请求失败不当成无板块，重试成功后可用默认板块发布讨论', async () => {
    member();
    const boards = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
      data: [{ id: 'board-a', name: '交流' }],
    });
    get.mockImplementation((path: string) => path.endsWith('/boards') ? boards() : Promise.resolve({ data: [] }));
    const result = await view();
    expect(result.text()).toContain('讨论板块加载失败');
    expect(result.text()).not.toContain('请联系社区管理员');
    expect(result.text()).not.toContain('发布内容');
    await result.findAll('button').find((b) => b.text() === '重试加载板块')!.trigger('click');
    await flushPromises();
    expect(result.text()).toContain('来发布第一篇');
    await result.findAll('button').find((b) => b.text() === '发布内容')!.trigger('click');
    expect(result.find('input[placeholder="讨论标题"]').exists()).toBe(true);
    expect(result.text()).toContain('board-a');
    result.unmount();
  });
});
