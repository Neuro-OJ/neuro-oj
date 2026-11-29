<script setup lang="ts">
import { workspaceCacheKey } from '~/utils/domain/workspace/workspace';
const slug = useNavigationDomain(), { user } = useAuth(), { api } = useApi();
const { isDismissed, dismiss } = useAnnouncementDismiss();
interface BannerPayload {
  id: string;
  public_id: string;
  banner_text: string;
  domain_id: string | null;
}
interface SystemBannerPayload {
  id: string;
  kind: 'judge_image_outdated' | 'judge_image_warmup' | 'judge_agent_outdated';
  severity: 'warning' | 'error';
  dismissible: false;
  message: string;
  action_label: string | null;
  action_to: string | null;
}
const { data, error, refresh } = await useAsyncData(
  () => workspaceCacheKey(slug.value, user.value?.id ?? null, 'announcement-banner'),
  () =>
    api.get<{ data: BannerPayload | null; system_banners?: SystemBannerPayload[] }>(
      `/api/v1/domains/${slug.value}/announcements/banner`,
      {
        silent: true,
        redirectOnUnauthorized: false,
      },
    ),
);
const banner = computed(() => error.value ? null : data.value?.data ?? null);
const systemBanners = computed(() => error.value ? [] : data.value?.system_banners ?? []);
const visible = computed(() => !!banner.value && !isDismissed(banner.value.id));
function handleDismiss() {
  if (banner.value) dismiss(banner.value.id);
}
usePolling({ intervalMs: 60000, immediate: false, fetcher: () => refresh() });
</script>

<template>
  <div v-if="systemBanners.length > 0 || (visible && banner)">
    <!-- 实时计算的域评测机系统横幅：不可关闭、按角色显隐后台入口、不挤占域原有置顶公告 -->
    <div
      v-for="sys in systemBanners"
      :key="sys.id"
      class="flex items-center gap-3 border-b px-4 py-2 text-sm"
      :class="
        sys.severity === 'error'
          ? 'border-error-text/30 bg-verdict-wrong-bg text-text'
          : 'border-warning-border bg-warning-bg text-text'
      "
      role="alert"
    >
      <UIcon
        :name="sys.severity === 'error' ? 'i-lucide-octagon-alert' : 'i-lucide-triangle-alert'"
        class="size-4 shrink-0"
        :class="sys.severity === 'error' ? 'text-error-text' : 'text-warning-text'"
      />
      <UBadge
        :color="sys.severity === 'error' ? 'error' : 'warning'"
        variant="subtle"
        size="sm"
        class="shrink-0"
      >
        {{ sys.severity === 'error' ? '评测告警' : '镜像升级预告' }}
      </UBadge>
      <span class="min-w-0 flex-1">{{ sys.message }}</span>
      <NuxtLink
        v-if="sys.action_to && sys.action_label"
        :to="sys.action_to"
        class="shrink-0 font-medium no-underline hover:underline"
        :class="sys.severity === 'error' ? 'text-error-text' : 'text-warning-text'"
      >
        {{ sys.action_label }} →
      </NuxtLink>
    </div>

    <div
      v-if="visible && banner"
      class="flex items-center gap-3 border-b border-border bg-primary-bg px-4 py-2 text-sm text-text"
      role="status"
    >
      <UIcon name="i-lucide-megaphone" class="size-4 shrink-0 text-primary" />
      <UBadge color="neutral" variant="subtle" size="sm"
        class="shrink-0">{{ banner.domain_id ? '本域' : '实例' }}</UBadge>
      <span class="min-w-0 flex-1 truncate">{{ banner.banner_text }}</span>
      <NuxtLink
        :to="`/d/${slug}/announcements/${banner.public_id || banner.id}`"
        class="shrink-0 text-primary no-underline hover:underline"
      >点击查看详情</NuxtLink>
      <button
        type="button"
        class="shrink-0 rounded p-1 text-text-muted hover:bg-black/5 hover:text-text"
        aria-label="关闭公告横幅"
        @click="handleDismiss"
      >
        <UIcon name="i-lucide-x" class="size-4" />
      </button>
    </div>
  </div>
</template>
