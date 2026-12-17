<script lang="ts">
import type { BffEnvelope } from '~/utils/server/bff-view';

type HomeViewSections = Pick<
  BffEnvelope['sections'],
  'announcements' | 'dashboard' | 'activity' | 'checkin' | 'problems' | 'contests' | 'trainings'
>;
type HomeViewPayload = { sections: HomeViewSections };
type HomeViewCacheEntry = {
  key: string;
  data?: HomeViewPayload;
  cachedAt?: number;
  promise?: Promise<HomeViewPayload>;
};

// 仅客户端用于跨组件短时重挂载/同路由参数切换去重，带短 TTL 避免整次会话冻结旧数据；不写入 useState 避免 SSR 双重序列化。
const CLIENT_HOME_CACHE_TTL_MS = 3_000;
let clientHomeCache: HomeViewCacheEntry | null = null;
</script>
<script setup lang="ts">
import { watch } from 'vue';
import { workspacePath } from '~/utils/domain/workspace/workspace';
import { useToast } from '~/composables/useToast';
import type { AnnouncementSummary } from '~/composables/useAnnouncements';
import type { EducationDashboardData } from '~/utils/domain/education/education-dashboard';
import type { DomainProblemSummary } from '~/utils/domain/problem/domain-problems';
import type { DomainContest } from '~/composables/useDomainContests';
import type { DomainTrainingDetail } from '~/utils/domain/problem/domain-trainings';
import type { DomainActivityData as HomeActivity } from '~/utils/domain/submission/submissionFormat';
type HomeTrainingItem = Pick<
  DomainTrainingDetail,
  'id' | 'title' | 'description' | 'source_domain_slug' | 'visibility' | 'state' | 'can_edit' | 'revision'
>;
definePageMeta({ layout: 'workspace', middleware: 'workspace-context', workspaceWidth: 'home' });
const { slug, domain, refresh } = useWorkspace();
const { user, isLoggedIn } = useAuth();
const workspace = useWorkspaceApi(), { toast } = useToast();
const joining = ref(false), reason = ref('');
const homeKey = computed(() => `domain-home:${slug.value}:${user.value?.id ?? null}`);
const { data: view, error: viewError, status: viewStatus, refresh: refreshView } = await useAsyncData(
  homeKey,
  async (): Promise<HomeViewPayload> => {
    const key = homeKey.value;
    const cached = import.meta.client ? clientHomeCache : null;
    if (cached?.key === key) {
      if (cached.data && cached.cachedAt !== undefined && Date.now() - cached.cachedAt < CLIENT_HOME_CACHE_TTL_MS) {
        return cached.data;
      }
      if (cached.promise) return await cached.promise;
    }
    const request = (async (): Promise<HomeViewPayload> => {
      const result = await useApi().api.get<BffEnvelope>(
        `/api/bff/v1/domains/${encodeURIComponent(slug.value!)}/home`,
        { silent: true },
      );
      // 仅保留首页实际消费的 7 个分区进入 SSR payload，避免重复序列化 workspace/viewer 及全局布局分区。
      return {
        sections: {
          announcements: result.sections.announcements,
          dashboard: result.sections.dashboard,
          activity: result.sections.activity,
          checkin: result.sections.checkin,
          problems: result.sections.problems,
          contests: result.sections.contests,
          trainings: result.sections.trainings,
        },
      };
    })();
    if (import.meta.client) {
      clientHomeCache = { key, promise: request };
    }
    try {
      const payload = await request;
      if (import.meta.client && clientHomeCache?.key === key) {
        clientHomeCache = { key, data: payload, cachedAt: Date.now() };
      }
      return payload;
    } catch (error) {
      if (import.meta.client && clientHomeCache?.key === key && clientHomeCache.promise === request) {
        clientHomeCache = null;
      }
      throw error;
    }
  },
  { dedupe: 'defer' },
);
function retryView() {
  if (import.meta.client) clientHomeCache = null;
  return refreshView();
}
const section = <T>(name: keyof HomeViewSections) => view.value?.sections[name]?.data as T | undefined;
const sectionError = (name: keyof HomeViewSections) => view.value?.sections[name]?.error;
const announcements = computed(() => (section<{ data: AnnouncementSummary[] }>('announcements')?.data ?? undefined));
const dashboard = computed(() => section<{ data: EducationDashboardData }>('dashboard'));
const activity = computed(() => section<HomeActivity>('activity'));
const liveActivity = ref<HomeActivity | undefined>(undefined);
watch(
  () => [slug?.value ?? domain.value?.slug, user.value?.id],
  () => {
    liveActivity.value = undefined;
  },
);
const effectiveActivity = computed(() => liveActivity.value ?? activity.value);
const problems = computed(() => section<{ items: DomainProblemSummary[] }>('problems'));
const contests = computed(() => section<{ data: DomainContest[] }>('contests'));
const trainings = computed(() => section<{ items: HomeTrainingItem[] }>('trainings'));
async function join() {
  if (!domain.value || joining.value) return;
  joining.value = true;
  try {
    const response = await workspace.join(domain.value.slug, reason.value);
    toast.success(response.data.request ? '加入申请已提交' : '已加入此域');
    if (import.meta.client) clientHomeCache = null;
    await refresh();
    await refreshView();
  } finally {
    joining.value = false;
  }
}
useSeoMeta({ title: () => domain.value?.name ?? 'Neuro OJ' });
</script>
<template>
  <AsyncContent v-if="domain"
    :status="viewError ? 'error' : viewStatus === 'pending' ? 'loading' : view ? 'data' : 'empty'"
    :error="viewError ? '首页数据读取失败，请重试' : undefined" @retry="retryView()">
    <div :key="domain.id + ':' + (user?.id ?? 'guest')" class="space-y-4">
      <!-- 头部核心区：域命令头与紧凑签到（扣除 1px 外框后右侧 319/359px 与下方 320/360px 右栏 0px 对齐） -->
      <section class="card-elevated overflow-hidden">
        <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_319px] xl:grid-cols-[minmax(0,1fr)_359px]">
          <WorkspaceHero :title="domain.name" :description="domain.description" :slug="domain.slug" />
          <HomeCheckinPanel
            :initial-check-in="section<{ data: { checked_in: boolean; streak: number } }>('checkin')?.data" />
        </div>
      </section>

      <!-- 实时评测遥测带（与下方实时评测动态共享刷新状态） -->
      <HomeActivityTelemetry
        v-if="effectiveActivity?.data"
        :today="effectiveActivity.data.today"
        :total="effectiveActivity.data.total"
        :recent="effectiveActivity.data.recent"
      />

      <!-- 加入空间引导条（非成员且非仅邀请，排除默认主域） -->
      <section
        v-if="domain.slug !== 'main' && !domain.is_member && domain.status === 'active' && domain.configuration.join_policy !== 'invite'"
        class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/25 bg-primary-bg/60 px-3 py-2 text-[13px]"
        aria-label="加入空间"
      >
        <div class="flex items-center gap-2.5">
          <UIcon name="i-lucide-user-plus" class="size-4 text-primary shrink-0" />
          <span class="text-text font-medium">加入 {{ domain.name }} 开启本空间解题、教学与竞赛权限</span>
        </div>
        <div class="flex items-center gap-2.5">
          <template v-if="isLoggedIn">
            <UInput
              v-if="domain.configuration.join_policy === 'approval'"
              v-model="reason"
              size="sm"
              placeholder="简要说明加入理由"
              aria-label="加入理由"
              class="w-56"
            />
            <UButton
              size="sm"
              color="primary"
              :loading="joining"
              @click="join"
            >
            {{ domain.configuration.join_policy === 'approval' ? '申请加入' : '加入此空间' }}
          </UButton>
          </template>
          <UButton
            v-else
            size="sm"
            color="primary"
            :to="{ path: '/login', query: { redirect: workspacePath(domain.slug) } }"
          >
          登录后加入
        </UButton>
        </div>
      </section>

      <!-- 主体：左侧推荐题目与评测流，右侧个人能力画像、公告、比赛、题单与教学待办 -->
      <div
        class="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[minmax(0,1fr)_320px] xl:grid-cols-[minmax(0,1fr)_360px]">
        <div class="flex min-w-0 flex-col gap-4">
          <HomeRecommendedProblemsCard
            :domain-slug="domain.slug"
            :initial-data="problems"
            :initial-error="sectionError('problems')"
          />
          <HomeLatestSubmissions class="flex-1" :domain-slug="domain.slug" :initial-data="activity"
            @update:activity="liveActivity = $event" />
        </div>
        <div class="flex min-w-0 flex-col gap-4 [&>*:last-child]:flex-1">
          <HomeAbilityCard v-if="isLoggedIn" :domain-slug="domain.slug" />
          <AnnouncementSection :domain-slug="domain.slug" :initial-data="announcements" />
          <HomeContestsCard
            :domain-slug="domain.slug"
            :initial-data="contests"
            :initial-error="sectionError('contests')"
          />
          <HomeTrainingsCard
            :domain-slug="domain.slug"
            :initial-data="trainings"
            :initial-error="sectionError('trainings')"
          />
          <WorkspaceHomeContent :initial-data="dashboard" />
        </div>
      </div>
    </div>
  </AsyncContent>
</template>
