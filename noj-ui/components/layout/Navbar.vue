<script setup lang="ts">
import { workspaceCacheKey, workspacePath, type WorkspaceSummary } from '~/utils/domain/workspace/workspace';
import { workspaceNavigation } from '~/utils/domain/workspace/workspace-navigation';
import { resolveWorkspaceWidth } from '~/utils/workspace-layout';
const { user, isLoggedIn } = useAuth();
const route = useRoute(), slug = useNavigationDomain(), workspace = useOptionalWorkspace();
const containerClass = computed(() => resolveWorkspaceWidth(route.meta).className);
const workspaces = useWorkspaceApi();
const commandPalette = useDomainCommandPalette();
const mobileOpen = ref(false), headerRef = ref<HTMLElement | null>(null);
const navRef = ref<HTMLElement | null>(null), measureRef = ref<HTMLElement | null>(null), navWidth = ref(Infinity);
const knowledge = useKnowledge();

// 与 UserMenu 共用同一份已加入域列表缓存
const { data: spacesData } = useAsyncData(
  () => workspaceCacheKey('', user.value?.id ?? null, 'user-menu-domains'),
  () => user.value ? workspaces.list(true) : Promise.resolve({ data: [] as WorkspaceSummary[] }),
);

const currentDomainLabel = computed(() => workspace?.domain.value?.name || slug.value);
const domainSwitcherItems = computed(() => [
  [
    ...(spacesData.value?.data ?? []).map((space) => ({
      label: `${space.name} · @${space.slug}`,
      icon: space.slug === slug.value ? 'i-lucide-check' : 'i-lucide-building-2',
      onSelect: async () => {
        await workspaces.remember(space.slug);
        await navigateTo(workspacePath(space.slug));
      },
    })),
  ],
  [{ label: '浏览与管理域', icon: 'i-lucide-grid-2x2', to: '/workspaces' }],
]);

// 知识图谱总开关：不在导航里主动探测（避免每页水合多一次请求），只沿用已知的
// 关闭状态（任一知识图谱接口返回 KNOWLEDGE_DISABLED 后隐藏入口）。
const knowledgeEnabled = computed(() => !knowledge.disabled.value);
const entries = computed(() =>
  workspace?.domain.value
    ? workspaceNavigation(workspace.domain.value, { knowledgeEnabled: knowledgeEnabled.value })
    : [
      { label: '首页', section: '', to: workspacePath(slug.value), icon: 'i-lucide-home' },
      { label: '题库', section: 'problems', to: workspacePath(slug.value, 'problems'), icon: 'i-lucide-book-open' },
      { label: '比赛', section: 'contests', to: workspacePath(slug.value, 'contests'), icon: 'i-lucide-trophy' },
      {
        label: '题单',
        section: 'trainings',
        to: workspacePath(slug.value, 'trainings'),
        icon: 'i-lucide-list-ordered',
      },
    ]
);
// 「提交」释放回主导航候选池（按宽度溢出时自动进「更多」），低频设置/资源页仍收拢
const candidates = computed(() =>
  entries.value.filter((entry) =>
    !['search', 'members', 'settings', 'llm', 'problem-bindings', 'queue'].includes(entry.section)
  )
);
const visibleCount = ref(Infinity);
const primary = computed(() => candidates.value.slice(0, visibleCount.value));
const more = computed(() =>
  entries.value.filter((entry) => entry.section !== 'search' && !primary.value.includes(entry))
);
const { unreadCount, refresh: refreshNotifications } = useAccountNotifications();
if (import.meta.client) {
  watch(() => user.value?.id, () => {
    void refreshNotifications();
  }, { immediate: true });
}
usePolling({
  active: computed(() => !!user.value),
  fetcher: refreshNotifications,
  intervalMs: 30000,
  immediate: false,
});
watch(() => route.path, () => {
  mobileOpen.value = false;
});
let headerObserver: ResizeObserver | null = null;
let navigationObserver: ResizeObserver | null = null;
let isMounted = false;
const fitNavigation = () => {
  if (!navRef.value || !measureRef.value) return;
  navWidth.value = navRef.value.clientWidth;
  const widths = Array.from(measureRef.value.children).map((item) => item.getBoundingClientRect().width + 16);
  let available = navWidth.value, count = 0;
  for (const width of widths) {
    if (width > available) break;
    available -= width;
    count++;
  }
  visibleCount.value = count;
};
watch(candidates, () => {
  if (!isMounted) return;
  void nextTick(fitNavigation);
});
onMounted(() => {
  isMounted = true;
  const element = headerRef.value!;
  const syncHeight = () => document.documentElement.style.setProperty('--header-h', `${element.offsetHeight}px`);
  syncHeight();
  headerObserver = new ResizeObserver(syncHeight);
  headerObserver.observe(element);
  navigationObserver = new ResizeObserver(fitNavigation);
  if (navRef.value) navigationObserver.observe(navRef.value);
  void nextTick(fitNavigation);
});
onUnmounted(() => {
  isMounted = false;
  headerObserver?.disconnect();
  headerObserver = null;
  navigationObserver?.disconnect();
  navigationObserver = null;
});

const { theme: siteTheme, toggle: toggleSiteTheme } = useSiteTheme();
</script>
<template>
  <header ref="headerRef"
    class="fixed inset-x-0 top-0 z-[100] border-b border-border bg-bg-panel/90 text-text backdrop-blur-md supports-[backdrop-filter]:bg-bg-panel/80">
    <div v-if="user?.must_change_password"
      class="border-b border-error-text/25 bg-verdict-wrong-bg px-4 py-1.5 text-center text-xs font-medium text-error-text">
      请先修改临时密码，再使用完整功能。
    </div>
    <!-- 第一层（44px）：全局上下文条 — 品牌 / 域切换 / 命令面板 / 通知 / 主题 / 用户 -->
    <div class="mx-auto flex h-11 w-full items-center gap-2 px-4 sm:px-6" :class="containerClass">
      <UDrawer v-model:open="mobileOpen" title="导航" direction="left" :handle="false" :close="true">
        <UButton class="lg:hidden text-text-secondary hover:bg-bg-sunken" color="neutral" variant="ghost" square
          size="xs" icon="i-lucide-menu" aria-label="打开菜单" />
        <template #body>
          <nav class="flex w-64 flex-col gap-0.5" aria-label="移动端导航">
            <NuxtLink v-for="entry in entries" :key="entry.to" :to="entry.to"
              class="flex items-center gap-2.5 rounded-md px-3 py-2 text-[13px] text-text-secondary no-underline transition-colors hover:bg-bg-sunken hover:text-text"
              active-class="bg-primary-bg font-medium text-primary"
              :exact-active-class="entry.section === '' ? 'bg-primary-bg font-medium text-primary' : ''"
              @click="mobileOpen = false">
              <UIcon :name="entry.icon" class="size-4 shrink-0" />{{ entry.label }}
            </NuxtLink>
          </nav>
        </template>
      </UDrawer>
      <BrandLogo :to="workspacePath(slug)" :size="5" class="!text-[14px] !font-semibold !tracking-[-0.02em] !text-text"
        text-class="hidden sm:inline" />
      <span class="hidden text-border-strong select-none sm:inline" aria-hidden="true">/</span>
      <!-- 域上下文切换器 -->
      <UDropdownMenu v-if="isLoggedIn" :items="domainSwitcherItems" :content="{ align: 'start' }"
        :ui="{ content: 'w-64' }">
        <button
          type="button"
          class="inline-flex h-7 max-w-44 sm:max-w-56 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-text transition-colors hover:bg-bg-sunken"
          aria-label="切换当前域"
          :title="`当前域：${currentDomainLabel} (@${slug})`"
        >
          <span class="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
          <span class="truncate">{{ currentDomainLabel }}</span>
          <span class="hidden truncate font-mono text-[11px] font-normal text-text-muted md:inline">@{{ slug }}</span>
          <UIcon name="i-lucide-chevrons-up-down" class="size-3 shrink-0 text-text-muted" />
        </button>
      </UDropdownMenu>
      <NuxtLink
        v-else
        :to="workspacePath(slug)"
        class="inline-flex h-7 max-w-44 sm:max-w-56 items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-text no-underline transition-colors hover:bg-bg-sunken"
        :title="`当前域：${currentDomainLabel} (@${slug})`"
      >
        <span class="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
        <span class="truncate">{{ currentDomainLabel }}</span>
        <span class="hidden truncate font-mono text-[11px] font-normal text-text-muted md:inline">@{{ slug }}</span>
      </NuxtLink>

      <!-- 右侧全局工具区 -->
      <div class="ml-auto flex min-w-0 items-center gap-1 sm:gap-1.5">
        <button
          type="button"
          class="hidden sm:inline-flex h-7 w-44 md:w-64 items-center gap-2 rounded-md border border-border bg-bg-sunken/70 px-2.5 text-xs text-text-muted transition-colors hover:border-border-strong hover:bg-bg-sunken hover:text-text-secondary"
          aria-label="打开域内命令面板 (快捷键 Ctrl+K)"
          @click="commandPalette.open()"
        >
          <UIcon name="i-lucide-search" class="size-3.5 shrink-0" />
          <span class="truncate text-xs">搜索题目、提交或跳转...</span>
          <kbd
            class="ml-auto inline-flex items-center gap-0.5 rounded-[4px] border border-border bg-bg-panel px-1.5 py-0.5 font-mono text-[10px] leading-none text-text-secondary">
            <span>⌘</span>K
          </kbd>
        </button>
        <UButton class="sm:hidden text-text-secondary hover:bg-bg-sunken" color="neutral" variant="ghost" size="xs"
          icon="i-lucide-search" aria-label="打开命令搜索" @click="commandPalette.open()" />
        <UButton v-if="user" to="/notifications" color="neutral" variant="ghost" size="xs" icon="i-lucide-bell"
          aria-label="通知"
          class="relative text-text-secondary hover:bg-bg-sunken hover:text-text">
          <span v-if="unreadCount"
            class="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-error-text px-1 font-mono text-[9px] font-semibold text-white tabular-nums">{{ unreadCount > 99 ? '99+' : unreadCount }}</span>
        </UButton>
        <UButton color="neutral" variant="ghost" size="xs"
          class="text-text-secondary hover:bg-bg-sunken hover:text-text"
          :icon="siteTheme === 'dark' ? 'i-lucide-sun' : 'i-lucide-moon'"
          :aria-label="siteTheme === 'dark' ? '切换到浅色主题' : '切换到深色主题'" @click="toggleSiteTheme()" />
        <UserMenu />
      </div>
    </div>

    <!-- 第二层（36px）：精密发丝线工作区主导航栏（桌面端展示，零后台侧栏冗余） -->
    <div class="hidden border-t border-border-subtle bg-bg-panel lg:block">
      <div class="mx-auto flex h-9 w-full items-center gap-1 px-4 sm:px-6" :class="containerClass">
        <nav ref="navRef" class="relative flex h-full min-w-0 flex-1 items-stretch gap-4" aria-label="空间导航">
          <div ref="measureRef" class="pointer-events-none invisible absolute flex w-max gap-4" aria-hidden="true">
            <span v-for="entry in candidates" :key="entry.to"
              class="inline-flex items-center gap-1.5 whitespace-nowrap px-0.5 text-[13px]">
              <UIcon :name="entry.icon" class="size-3.5" />{{ entry.label }}
            </span>
          </div>
          <NuxtLink v-for="entry in primary" :key="entry.to" :to="entry.to"
            class="relative inline-flex h-full items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-0.5 text-[13px] text-text-secondary no-underline transition-colors hover:text-text"
            :active-class="entry.section === '' ? '' : '!border-text !text-text font-medium'"
            exact-active-class="!border-text !text-text font-medium">
            <UIcon :name="entry.icon" class="size-3.5 opacity-75" />
            <span>{{ entry.label }}</span>
          </NuxtLink>
        </nav>
        <UDropdownMenu v-if="more.length" :content="{ align: 'end' }"
          :items="more.map(entry => ({ label: entry.label, icon: entry.icon, to: entry.to }))">
          <UButton class="text-xs text-text-secondary hover:bg-bg-sunken hover:text-text"
            color="neutral" variant="ghost" size="xs" trailing-icon="i-lucide-chevron-down">更多</UButton>
        </UDropdownMenu>
      </div>
    </div>
    <AnnouncementBanner />
  </header>
</template>
