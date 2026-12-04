import { authCookieNames } from '~/utils/auth/auth-cookies';

/** 域页面先同步统一身份，再建立按用户隔离的数据键；不使用 Cookie 决定域权限。 */
export default defineNuxtRouteMiddleware(async (to) => {
  const auth = useAuth(to);
  const session = useCookie<{ userId?: string } | null>(
    authCookieNames(useRuntimeConfig().public.authCookiePrefix).session,
  ).value;
  if (!session) return;

  // SSR 阶段复用 auth:me 异步数据键，避免与 middleware/auth 重复请求 /api/v1/auth/me；
  // 客户端仅在未完成完整初始化（缺少 created_at）或会话账号切换时同步，避免每次域内 SPA 跳转阻塞 1 次 RTT。
  await auth.ensureAuthReady();
  if (
    import.meta.client &&
    auth.user.value &&
    (!auth.user.value.created_at || (session.userId && auth.user.value.id !== session.userId))
  ) {
    await auth.fetchUser();
  }
});
