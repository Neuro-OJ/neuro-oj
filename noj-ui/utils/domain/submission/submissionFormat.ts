/**
 * 提交历史相关共享类型、状态映射和格式化函数。
 * 在用户提交列表页和管理后台间复用。
 */

import type { SubmissionResultSummary, TodayStats } from '../../generated/core-domain-contracts.ts';

export type { SubmissionResultSummary, TodayStats };

// API 返回的提列表项类型
export interface SubmissionListItem {
  id: string;
  public_id?: string;
  user_id: string;
  problem_id: string;
  language: string;
  file_name: string | null;
  status: string;
  created_at: string;
  problem: {
    id: string;
    display_id?: string;
    title: string;
  };
  result: SubmissionResultSummary | null;
  /** 提交时版本 ID（Handbook §2.7）；未版本化历史提交为 null。 */
  submitted_version_id?: string | null;
  /** 版本来源：`known`（提交时明确版本）/ `legacy_unknown`（迁移前未知）。 */
  version_origin?: string;
  /** 提交时版本号（展示用）；未知历史版本为 null。 */
  submitted_version?: number | null;
}

/** 首页与活动区展示的最近提交条目标记。 */
export interface RecentSubmissionSummary {
  id: string;
  public_id: string | null;
  problem_id: string;
  status: string;
  created_at: string;
  problem: { title: string };
  result: SubmissionResultSummary | null;
}

/** 域活动接口响应体（最近提交 + 总计/今日统计快照）。 */
export interface DomainActivityData {
  data: {
    recent: RecentSubmissionSummary[];
    total: TodayStats;
    today: TodayStats;
  };
}

/**
 * 提交时版本的展示文案。
 *
 * 迁移期存量提交的来源是 `legacy_unknown`，必须显式说明"未知历史版本"，
 * 不能显示成 v0 或留空——否则读者会以为该提交针对某个真实版本。
 */
export function submissionVersionLabel(input: {
  version_origin?: string;
  submitted_version?: number | null;
}): string {
  if (input.submitted_version != null) return `v${input.submitted_version}`;
  return input.version_origin === 'known' ? '版本已删除' : '未知历史版本';
}

/**
 * 语言标识 → 显示标签映射。
 */
export const languageLabels: Record<string, string> = {
  python3: 'Python 3',
  python: 'Python',
  cpp: 'C++',
  cc: 'C++',
  c: 'C',
  javascript: 'JavaScript',
  java: 'Java',
  nodejs: 'Node.js',
  ui: '界面参数',
};

/**
 * 提交流 state 标签颜色。
 */
export const statusColors: Record<string, string> = {
  pending: '#8a8a82',
  judging: '#4565d9',
  finished: '#2f8f4e',
  error: '#d23f55',
};

/**
 * 提交流 state 标签文字。
 */
export const statusLabels: Record<string, string> = {
  pending: '等待评测',
  judging: '评测中',
  finished: '已完成',
  error: '系统错误',
};

/**
 * 评测结果状态 → 显示标签。
 */
export const resultLabels: Record<string, string> = {
  finished: '已评测',
  error: '出错',
};

/**
 * 评测结果状态 → 标签颜色。
 */
export const resultColors: Record<string, string> = {
  finished: '#2f8f4e',
  error: '#d23f55',
};

/**
 * 获取状态标签的颜色。
 * 优先使用 result.status 的颜色，回退到提交流 state 的颜色。
 */
export function getStatusColor(
  status: string,
  resultStatus: string | undefined | null,
): string {
  if (resultStatus && resultColors[resultStatus]) {
    return resultColors[resultStatus];
  }
  return statusColors[status] || '#7c7c74';
}

const statusTextClasses: Record<string, string> = {
  pending: 'text-verdict-pending',
  judging: 'text-verdict-judging',
  finished: 'text-verdict-accepted',
  error: 'text-verdict-wrong',
};

const statusBadgeTokenClasses: Record<string, string> = {
  pending: 'bg-verdict-pending-bg text-verdict-pending',
  judging: 'bg-verdict-judging-bg text-verdict-judging',
  finished: 'bg-verdict-accepted-bg text-verdict-accepted',
  error: 'bg-verdict-wrong-bg text-verdict-wrong',
};

/**
 * 获取状态文字的语义主题类名（随深浅主题与编辑器局部主题自动切换，满足 WCAG AA）。
 */
export function getStatusTextClass(
  status: string,
  resultStatus: string | undefined | null,
): string {
  if (resultStatus && statusTextClasses[resultStatus]) {
    return statusTextClasses[resultStatus];
  }
  return statusTextClasses[status] || 'text-verdict-pending';
}

/**
 * 获取状态徽章的语义主题类名（底色 + 文字均走主题 token）。
 */
export function getStatusBadgeClass(
  status: string,
  resultStatus: string | undefined | null,
): string {
  if (resultStatus && statusBadgeTokenClasses[resultStatus]) {
    return statusBadgeTokenClasses[resultStatus];
  }
  return statusBadgeTokenClasses[status] || 'bg-verdict-pending-bg text-verdict-pending';
}

/**
 * 获取状态标签的文字。
 * 优先使用 result.status 的标签，回退到提交流 state 的标签。
 */
export function getStatusLabel(
  status: string,
  resultStatus: string | undefined | null,
): string {
  if (resultStatus && resultLabels[resultStatus]) return resultLabels[resultStatus];
  return statusLabels[status] || status;
}

/**
 * 难度标签（中文展示）。
 */
export const difficultyLabels: Record<string, string> = {
  easy: '简单',
  medium: '中等',
  hard: '困难',
};

/**
 * 难度徽章配色（与 DifficultyBadge 组件语义一致）。
 */
export const difficultyBadgeColors: Record<string, string> = {
  easy: 'bg-verdict-accepted-bg text-verdict-accepted',
  medium: 'bg-verdict-partial-bg text-verdict-partial',
  hard: 'bg-verdict-wrong-bg text-verdict-wrong',
};

/**
 * 格式化得分（API 返回 ×100 的整数值）。
 */
export function formatScore(raw: number | undefined | null): string {
  if (raw === undefined || raw === null) return '--';
  return (raw / 100).toFixed(1);
}

/**
 * 格式化时间（毫秒 → 可读格式）。
 */
export function formatTime(ms: number | undefined | null): string {
  if (ms === undefined || ms === null) return '--';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * 格式化内存（KB → 可读格式）。
 */
export function formatMemory(kb: number | undefined | null): string {
  if (kb === undefined || kb === null) return '--';
  if (kb < 1024) return `${kb}KB`;
  if (kb < 1024 * 1024) return `${(kb / 1024).toFixed(1)}MB`;
  return `${(kb / 1024 / 1024).toFixed(2)}GB`;
}

/**
 * 获取语言显示标签。
 */
export function getLanguageLabel(lang: string): string {
  return languageLabels[lang] || lang;
}

/**
 * 评测结果详细定义（含图标和样式类）。
 */
export interface ResultDef {
  label: string;
  icon: string;
  class: string;
}

/**
 * 评测结果状态 → 详细定义映射。
 */
export const resultDefMap: Record<string, ResultDef> = {
  AC: { label: 'AC · 通过', icon: 'check', class: 'accepted' },
  WA: { label: 'WA · 答案错误', icon: 'x', class: 'wa' },
  TLE: { label: 'TLE · 超时', icon: 'x', class: 'tle' },
  MLE: { label: 'MLE · 内存超限', icon: 'x', class: 'mle' },
  OLE: { label: 'OLE · 输出超限', icon: 'x', class: 'ole' },
  RE: { label: 'RE · 运行错误', icon: 'x', class: 're' },
  CE: { label: 'CE · 编译错误', icon: 'x', class: 'ce' },
  SE: { label: 'SE · 系统错误', icon: 'x', class: 'se' },
  FE: { label: 'FE · 格式错误', icon: 'x', class: 'wa' },
  IGN: { label: 'IGN · 已跳过', icon: 'x', class: 'se' },
  finished: { label: '已评测', icon: 'check', class: 'accepted' },
  error: { label: '出错', icon: 'x', class: 'se' },
};

/**
 * 获取评测结果详细定义。
 */
export function getResultDef(status: string | undefined): ResultDef {
  if (!status) return { label: status ?? '未知', icon: 'x', class: 'se' };
  return resultDefMap[status] ?? { label: status, icon: 'x', class: 'se' };
}

/**
 * 评测判定的 Tailwind 样式类。
 */
export const verdictClasses: Record<string, string> = {
  accepted: 'bg-verdict-accepted-bg border border-signal/25 text-verdict-accepted',
  se: 'bg-verdict-wrong-bg border border-error-text/25 text-verdict-wrong',
};

/**
 * 提交状态徽章的 Tailwind 样式类。
 */
export const statusBadgeColors: Record<string, string> = {
  pending: 'bg-verdict-pending-bg text-verdict-pending border border-border',
  judging: 'bg-verdict-judging-bg text-verdict-judging border border-primary/25',
  error: 'bg-verdict-wrong-bg text-verdict-wrong border border-error-text/25',
};

/**
 * 格式化通过率（0–1 → "xx.x%"）。
 */
export function formatAcceptanceRate(rate: number | null | undefined): string {
  if (rate == null) return '--';
  return `${(rate * 100).toFixed(1)}%`;
}

/**
 * 站内展示统一使用的时区。
 *
 * SSR 容器默认时区为 UTC、浏览器为访问者本地时区，若不显式指定时区，
 * 同一 ISO 时间会在首屏与水合后得到不同字符串，触发 Vue hydration mismatch。
 * 站内时间统一按北京时间展示，保证服务端与客户端输出逐字节一致。
 */
export const DISPLAY_TIME_ZONE = 'Asia/Shanghai';

/**
 * 格式化 ISO 时间为中文可读格式（固定 `Asia/Shanghai`，与运行环境时区无关）。
 */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '--';
  const d = new Date(iso);
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: DISPLAY_TIME_ZONE,
  });
}
