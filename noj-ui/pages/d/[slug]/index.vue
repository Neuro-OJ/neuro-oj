<script lang="ts">
import type { BffEnvelope } from '~/utils/server/bff-view';

type HomeViewSections = Pick<
  BffEnvelope['sections'],
  'announcements' | 'dashboard' | 'activity' | 'checkin' | 'problems' | 'contests' | 'trainings'
>;
type HomeViewPayload = { sections: HomeViewSections };
type HomeViewCacheEntry = { key: string; data?: HomeViewPayload; promise?: Promise<HomeViewPayload> };

// 仅客户端用于跨组件重挂载/同路由参数切换去重，不写入 useState，避免 SSR __NUXT_DATA__ 双重序列化。
let clientHomeCache: HomeViewCacheEntry | null = null;
</script>
<script setup lang="ts">
import { workspacePath } from '~/utils/domain/workspace/workspace';
import { useToast } from '~/composables/useToast';
import type { AnnouncementSummary } from '~/composables/useAnnouncements';
import type { EducationDashboardData } from '~/utils/domain/education/education-dashboard';
import type { DomainProblemSummary } from '~/utils/domain/problem/domain-problems';
import type { DomainContest } from '~/composables/useDomainContests';
import type { DomainTrainingDetail } from '~/utils/domain/problem/domain-trainings';
type HomeTrainingItem = Pick<
  DomainTrainingDetail,
  'id' | 'title' | 'description' | 'source_domain_slug' | 'visibility' | 'state' | 'can_edit' | 'revision'
>;
type HomeSnapshot = { total: number; full_score: number; not_full_score: number };
type HomeRecentSubmission = {
  id: string;
  public_id: string | null;
  problem_id: string;
  status: string;
  created_at: string;
  problem: { title: string };
  result: { status: string; score: number; time_ms: number | null; memory_kb: number | null } | null;
};
type HomeActivity = { data: { recent: HomeRecentSubmission[]; total: HomeSnapshot; today: HomeSnapshot } };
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
      if (cached.data) return cached.data;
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
        clientHomeCache = { key, data: payload };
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
const problems = computed(() => section<{ items: DomainProblemSummary[] }>('problems'));
const contests = computed(() => section<{ data: DomainContest[] }>('contests'));
const trainings = computed(() => section<{ items: HomeTrainingItem[] }>('trainings'));
async function join() {
  if (!domain.value || joining.value) return;
  joining.value = true;
  try {
    const response = await workspace.join(domain.value.slug, reason.value);
    toast.success(response.data.request ? '加入申请已提交' : '已加入此域');
    await refresh();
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
    <div :key="domain.id + ':' + (user?.id ?? 'guest')" class="space-y-3">
      <!-- 头部核心区：域命令头与紧凑签到 -->
      <section class="overflow-hidden rounded-lg border border-border bg-bg-panel">
        <div class="flex flex-col lg:flex-row">
          <WorkspaceHero :title="domain.name" :description="domain.description" :slug="domain.slug" />
          <HomeCheckinPanel
            :initial-check-in="section<{ data: { checked_in: boolean; streak: number } }>('checkin')?.data" />
        </div>
      </section>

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
      <div class="grid items-start gap-3 xl:grid-cols-[minmax(0,1fr)_400px]">
        <div class="space-y-3">
          <HomeRecommendedProblemsCard
            :domain-slug="domain.slug"
            :initial-data="problems"
            :initial-error="sectionError('problems')"
          />
          <HomeLatestSubmissions :domain-slug="domain.slug" :initial-data="activity" />
        </div>
        <div class="space-y-3">
          <HomeAbilityCard v-if="isLoggedIn" :domain-slug="domain.slug" />
          <div class="overflow-hidden rounded-lg border border-border bg-bg-panel empty:hidden">
            <AnnouncementSection :domain-slug="domain.slug" :initial-data="announcements" />
          </div>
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
          <div class="overflow-hidden rounded-lg border border-border bg-bg-panel empty:hidden">
            <WorkspaceHomeContent :initial-data="dashboard" />
          </div>
        </div>
      </div>
    </div>
  </AsyncContent>
</template>
