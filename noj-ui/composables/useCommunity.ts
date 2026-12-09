import type {
  CommunityBoardBase,
  CommunityComment,
  CommunityCommentRow as CommentRow,
  CommunityConfigView as CommunityConfig,
  CommunityCounts,
  CommunityNotificationRow as NotificationRow,
  CommunityPost,
  CommunityPostRow as PostRow,
  CommunityPostStatus as PostStatus,
  CommunityPostType as PostType,
  CommunityReportRow as ReportRow,
} from '~/utils/generated/education-community-contracts';

export type {
  CommentRow,
  CommunityBoardBase,
  CommunityComment,
  CommunityConfig,
  CommunityCounts,
  CommunityPost,
  NotificationRow,
  PostRow,
  PostStatus,
  PostType,
  ReportRow,
};

export function useCommunity() {
  const scope = useCommunityScope();
  const { api } = useApi();
  const { data, status, refresh, error } = useAsyncData(
    computed(() => `${scope.key.value}:config`),
    async () => {
      const request = scope.capture();
      const response = await api.get<{ data: CommunityConfig }>(request.apiPath('config'), { silent: true });
      return { key: request.key, config: response.data };
    },
    { immediate: false },
  );
  const config = computed(() =>
    status.value !== 'error' && data.value?.key === scope.key.value ? data.value.config : null
  );
  const loading = computed(() => status.value === 'pending');

  async function loadConfig(force = false) {
    if (config.value && !force) return config.value;
    await refresh();
    // 配置不可用时隐藏入口，不能使用另一域或另一账号的旧权限。
    return status.value === 'error' ? null : config.value;
  }

  return { config, loading, loadConfig, error };
}
