<template>
  <UApp>
    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
  </UApp>
</template>

<script setup lang="ts">
import { useBanStatus } from '~/composables/useBanStatus';
import { resolvePageTitle } from '~/utils/page-title';

const { fetch } = useBanStatus();
const { isLoggedIn } = useAuth();
const { t } = useI18n();
const { theme: siteTheme } = useSiteTheme();

// 首次加载时获取封禁状态
if (import.meta.client) {
  fetch(false);
}

// 登录/登出状态变化时重新获取封禁状态（SPA 导航不会重载页面，需手动刷新）
watch(isLoggedIn, () => {
  if (import.meta.client) {
    fetch();
  }
});

// ─── 页面级标题（WCAG 2.4.2）：按路由路径生成描述性 <title>，替代全站统一标题 ───
const route = useRoute();
useHead({
  title: computed(() => resolvePageTitle(route.path, t)),
  htmlAttrs: { lang: 'zh-CN', 'data-theme': siteTheme },
  meta: [
    { property: 'og:title', content: 'Neuro OJ' },
    { property: 'og:description', content: 'Neuro OJ — 面向 AI 领域认证与竞赛（IOAI / NOAI / LMCC）的在线评测平台' },
    { property: 'og:type', content: 'website' },
  ],
});
</script>

<style>
:root,
html[data-theme="dark"],
.editor-dark {
  /* NOJ 统一设计 Token（暗色默认 · Obsidian Graphite 深石墨碳黑 + 深钴天青 + 翡翠信号绿）
     单一事实来源；Tailwind @theme 与 Nuxt UI --ui-* 在 assets/css/main.css 映射。 */
  color-scheme: dark;

  /* 1. 品牌与交互（Sky 400，暗底高辨识度） */
  --c-primary: #38bdf8;
  --c-primary-dark: #0ea5e9;
  --c-primary-light: #7dd3fc;
  --c-primary-bg: rgba(56, 189, 248, 0.12);
  --c-primary-hover-bg: rgba(56, 189, 248, 0.19);
  --c-primary-active-bg: rgba(56, 189, 248, 0.26);
  --c-primary-text: #38bdf8;

  /* 2. 深色基底（代码块 / 局部暗色块） */
  --c-bg-dark: #070709;
  --c-bg-dark-2: #141419;
  --c-bg-dark-3: #0c0c10;

  /* 3. 状态文本与评测信号（翡翠绿 Emerald） */
  --c-success-text: #34d399;
  --c-info-text: #38bdf8;
  --c-warning-text: #fbbf24;
  --c-warning-bg: rgba(251, 191, 36, 0.11);
  --c-warning-border: rgba(251, 191, 36, 0.28);
  --c-error-text: #fb7185;
  --c-signal: #10b981;
  --c-signal-deep: #34d399;
  --c-signal-rgb: 16, 185, 129;
  --c-signal-dark: #10b981;
  --c-signal-deep-dark: #059669;
  --c-signal-dark-rgb: 16, 185, 129;
  --c-on-signal: #09090b;

  /* 4. 表面与边框（深石墨阶梯，遵循 Geist「每条边框只画一次」） */
  --c-text: #f4f4f6;
  --c-text-secondary: #a1a1aa;
  --c-text-muted: #84848e; /* #111115 上 5.0:1，满足 WCAG AA 4.5:1 */
  --c-text-on-color: #09090b;
  --c-text-on-dark: #f4f4f6;
  --c-border: #232329;
  --c-border-subtle: #1a1a20;
  --c-border-strong: #32323b;
  --c-bg-page: #09090b;
  --c-bg-panel: #111115;
  --c-bg-card: #111115;
  --c-bg-elevated: #18181e;
  --c-bg-sunken: #0d0d11;
  --c-white: #111115;
  --c-surface-highlight: rgba(255, 255, 255, 0.06);

  /* 5. 评测结果与难度 */
  --c-verdict-accepted: #34d399;
  --c-verdict-accepted-bg: rgba(16, 185, 129, 0.13);
  --c-verdict-partial: #fbbf24;
  --c-verdict-partial-bg: rgba(251, 191, 36, 0.12);
  --c-verdict-wrong: #fb7185;
  --c-verdict-wrong-bg: rgba(251, 113, 133, 0.13);
  --c-verdict-limit: #fb923c;
  --c-verdict-limit-bg: rgba(251, 146, 60, 0.13);
  --c-verdict-judging: #38bdf8;
  --c-verdict-judging-bg: rgba(56, 189, 248, 0.12);
  --c-verdict-pending: #84848e;
  --c-verdict-pending-bg: rgba(132, 132, 142, 0.13);
  --c-diff-easy: #34d399;
  --c-diff-medium: #fbbf24;
  --c-diff-hard: #fb7185;

  --header-h: 44px;
}

/* 浅色主题（Soft Neutral White 柔和中性偏白 · 干净通透低眩光，全量 Token 满足 WCAG AA ≥ 4.5:1） */
html[data-theme="light"],
.editor-light {
  color-scheme: light;
  --c-bg-page: #f5f5f7;
  --c-bg-panel: #fcfcfd;
  --c-bg-card: #fcfcfd;
  --c-bg-elevated: #ffffff;
  --c-bg-sunken: #efeff2;
  --c-bg-dark: #09090b;
  --c-bg-dark-2: #141418;
  --c-bg-dark-3: #0c0c0f;
  --c-white: #fcfcfd;
  --c-border: #e2e2e7;
  --c-border-subtle: #ededf1;
  --c-border-strong: #d1d1d8;
  --c-surface-highlight: rgba(255, 255, 255, 0.85);
  --c-text: #141417;
  --c-text-secondary: #4e4e57;
  --c-text-muted: #63636c; /* #efeff2 凹槽底 5.2:1，满足 WCAG AA 4.5:1 */
  --c-text-on-color: #ffffff;
  --c-text-on-dark: #f4f4f6;
  --c-primary: #0369a1;
  --c-primary-dark: #075985;
  --c-primary-light: #0284c7;
  --c-primary-bg: #eef7fd;
  --c-primary-hover-bg: #dff0fb;
  --c-primary-active-bg: #c2e3f8;
  --c-primary-text: #0369a1;
  --c-signal: #047857;
  --c-signal-deep: #065f46;
  --c-signal-rgb: 4, 120, 87;
  --c-on-signal: #ffffff;
  --c-success-text: #047857;
  --c-info-text: #0369a1;
  --c-warning-text: #a14907;
  --c-warning-bg: #fdf6e7;
  --c-warning-border: #f3d9a4;
  --c-error-text: #be123c;
  --c-verdict-accepted: #047857;
  --c-verdict-accepted-bg: #ebf8f2;
  --c-verdict-partial: #a14907;
  --c-verdict-partial-bg: #fdf6e7;
  --c-verdict-wrong: #be123c;
  --c-verdict-wrong-bg: #fdf0f2;
  --c-verdict-limit: #b83d0b;
  --c-verdict-limit-bg: #fdf3eb;
  --c-verdict-judging: #0369a1;
  --c-verdict-judging-bg: #eef7fd;
  --c-verdict-pending: #63636c;
  --c-verdict-pending-bg: #efeff2;
  --c-diff-easy: #047857;
  --c-diff-medium: #a14907;
  --c-diff-hard: #be123c;
}
</style>
