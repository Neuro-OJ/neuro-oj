// 公开目录每次由 core 以匿名身份重新授权，不缓存可被撤销的资源定位。
import { resolveOrigin } from '../utils/sitemap-origin';
import { workspacePath, workspaceProblemPath } from '../../utils/domain/workspace/workspace';
import type { DomainProblemReference } from '../../utils/domain/problem/domain-problems';

const MAX_PAGES = 10;
const PER_PAGE = 100;

async function publicProblems(apiBase: string) {
  const first = await $fetch<{ items: { reference: DomainProblemReference }[]; total: number }>(
    `${apiBase}/api/v1/domains/main/problems?page=1&limit=${PER_PAGE}`,
  );
  const items = [...first.items];
  if (!first.items.length || items.length >= first.total) return items;
  const totalPages = Math.min(MAX_PAGES, Math.ceil(first.total / PER_PAGE));
  if (totalPages <= 1) return items;
  const rest = await Promise.all(
    Array.from(
      { length: totalPages - 1 },
      (_, i) =>
        $fetch<{ items: { reference: DomainProblemReference }[]; total: number }>(
          `${apiBase}/api/v1/domains/main/problems?page=${i + 2}&limit=${PER_PAGE}`,
        ),
    ),
  );
  for (const page of rest) items.push(...page.items);
  return items;
}

/** 比赛返回 pagination，公告返回 meta；两者均不携带访问者 Cookie。 */
async function publicPages<T extends { id: string }>(apiBase: string, path: string) {
  const first = await $fetch<
    & { data: T[] }
    & (
      { pagination: { total_pages: number } } | { meta: { total_pages: number } }
    )
  >(
    `${apiBase}${path}?page=1&per_page=${PER_PAGE}`,
  );
  const items = [...first.data];
  const pagination = 'pagination' in first ? first.pagination : first.meta;
  const totalPages = Math.min(MAX_PAGES, pagination.total_pages);
  if (!first.data.length || totalPages <= 1) return items;
  const rest = await Promise.all(
    Array.from({ length: totalPages - 1 }, (_, i) =>
      $fetch<
        & { data: T[] }
        & (
          { pagination: { total_pages: number } } | { meta: { total_pages: number } }
        )
      >(
        `${apiBase}${path}?page=${i + 2}&per_page=${PER_PAGE}`,
      )),
  );
  for (const page of rest) items.push(...page.data);
  return items;
}

function escapeXml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export default defineEventHandler(async (event) => {
  setHeader(event, 'cache-control', 'no-store');
  const config = useRuntimeConfig();
  const origin = resolveOrigin(
    config.siteUrl as string | undefined,
    event.headers.get('x-forwarded-proto'),
    event.headers.get('host'),
  );
  if (!origin) {
    setResponseStatus(event, 400);
    return 'invalid host';
  }
  const apiBase = config.apiBase as string;
  const [problems, contests, announcements] = await Promise.all([
    publicProblems(apiBase),
    publicPages<{ id: string }>(apiBase, '/api/v1/domains/main/contests'),
    publicPages<{ id: string; public_id?: string }>(apiBase, '/api/v1/announcements'),
  ]);
  const paths = [
    '/',
    ...problems.map((p) => workspaceProblemPath('main', p.reference.display_ref)),
    ...contests.map((c) => workspacePath('main', `contests/${c.id}`)),
    ...announcements.map((a) => `/announcements/${encodeURIComponent(a.public_id ?? a.id)}`),
  ];
  setHeader(event, 'content-type', 'application/xml');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${
    paths.map((path) => `<url><loc>${escapeXml(`${origin}${path}`)}</loc></url>`).join('')
  }</urlset>`;
});
