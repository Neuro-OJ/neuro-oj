/**
 * 客服知识库检索与维护（`noj-docs` 构建期静态 JSON 同步 + 域/全站自定义 FAQ）。
 *
 * 零额外向量库依赖：基于中英混合词元（ASCII 标识符 + CJK 二元组）对标题、标签、
 * 正文做确定性加权匹配；若数据库尚未同步任何 `noj_docs` 条目，自动回落读取随包
 * 分发的 `data/support-kb-docs.json`，开箱即用。
 */
import { and, desc, eq, isNull, or } from "drizzle-orm";
import { dirname, join, resolve } from "node:path";
import { nowIso } from "../../shared/base/dates.ts";
import { BadRequestError, NotFoundError } from "../../shared/base/errors.ts";
import { userActorFromAuthenticatedId } from "../../shared/access/actor.ts";
import { recordAudit } from "../../shared/audit/audit-log.ts";
import { getDb } from "../../shared/db/connection.ts";
import type { DbRoot } from "../../shared/db/executor.ts";
import { supportKbArticles } from "../../shared/db/schema.ts";
import {
  normalizeTextField,
  parseSupportAudience,
  type SupportKbArticleView,
  type SupportKbAudience,
  type SupportKbSearchHit,
} from "./types.ts";

export interface BundledKbChunk {
  source_key: string;
  title: string;
  doc_url: string;
  content: string;
  audience: SupportKbAudience;
  tags: string[];
}

interface BundledKbFile {
  version: number;
  chunk_count: number;
  chunks: BundledKbChunk[];
}

export interface KbCandidate {
  id: string;
  title: string;
  doc_url: string | null;
  content: string;
  source: "noj_docs" | "custom_faq";
  audience: SupportKbAudience;
  tags: string[];
  domain_id: string | null;
}

let cachedBundledDocs: readonly BundledKbChunk[] | null = null;

/**
 * 解析 `noj-core` 运行时根目录（与 `features/knowledge/pack.ts` 口径一致）：
 * - 优先 `NOJ_PROJECT_ROOT`（生产镜像为 `/app`，其下直接是 `data/`）；
 * - 源码运行取 `import.meta.dirname` 上三级（跳过 `deno compile` 的虚拟路径）；
 * - 单二进制编译产物回退到可执行文件目录上一级（`/app/bin/noj-server` → `/app`）。
 */
export function resolveSupportProjectRoot(): string {
  const fromEnv = Deno.env.get("NOJ_PROJECT_ROOT");
  if (fromEnv) return resolve(fromEnv);
  const moduleDir = import.meta.dirname;
  if (
    moduleDir &&
    !moduleDir.includes("$deno$") &&
    !moduleDir.startsWith("/deno-dir/")
  ) {
    return resolve(moduleDir, "../../..");
  }
  return resolve(dirname(Deno.execPath()), "..");
}

/** 随包分发的 `noj-docs` 静态分块索引绝对路径。 */
export function resolveBundledDocsPath(): string {
  return join(resolveSupportProjectRoot(), "data", "support-kb-docs.json");
}

/** 读取构建期打包的 `data/support-kb-docs.json`（仅在读取成功且非空时缓存，避免瞬态缺文件永久锁空）。 */
export async function loadBundledDocsChunks(): Promise<
  readonly BundledKbChunk[]
> {
  if (cachedBundledDocs !== null) return cachedBundledDocs;
  try {
    const filePath = resolveBundledDocsPath();
    const raw = await Deno.readTextFile(filePath);
    const parsed = JSON.parse(raw) as Partial<BundledKbFile>;
    if (Array.isArray(parsed.chunks) && parsed.chunks.length > 0) {
      cachedBundledDocs = parsed.chunks;
      return cachedBundledDocs;
    }
  } catch {
    // 精简/测试环境缺失静态包时安全回退为空数组，但不永久缓存以便后续就绪后自动恢复。
  }
  return [];
}

/** 仅供单测注入或清空内置文档缓存。 */
export function setBundledDocsForTest(
  chunks: readonly BundledKbChunk[] | null,
): void {
  cachedBundledDocs = chunks;
}

/** 将中英混合查询拆为小写检索词元（英文/数字/下划线词 + 中文 2-gram）。 */
export function tokenizeSearchQuery(query: string): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const tokens = new Set<string>();

  for (const match of normalized.matchAll(/[a-z0-9_./-]{2,}/g)) {
    tokens.add(match[0]);
  }
  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = match[0];
    if (seg.length <= 2) {
      tokens.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        tokens.add(seg.slice(i, i + 2));
      }
      if (seg.length <= 6) tokens.add(seg);
    }
  }
  return Array.from(tokens).slice(0, 24);
}

/** 纯逻辑打分：根据标题、标签、正文命中度与域优先级给出相关性得分。 */
export function scoreKbCandidate(
  candidate: KbCandidate,
  rawQuery: string,
  tokens: readonly string[],
  preferredDomainId?: string | null,
): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q || tokens.length === 0) return 0;

  const title = candidate.title.toLowerCase();
  const content = candidate.content.toLowerCase();
  const tagsText = candidate.tags.join(" ").toLowerCase();

  let score = 0;
  if (title.includes(q)) score += 30;
  else if (content.includes(q)) score += 14;

  let matchedTokens = 0;
  for (const token of tokens) {
    let hit = false;
    if (title.includes(token)) {
      score += 8;
      hit = true;
    }
    if (tagsText.includes(token)) {
      score += 6;
      hit = true;
    }
    if (content.includes(token)) {
      score += 3;
      hit = true;
    }
    if (hit) matchedTokens++;
  }

  if (matchedTokens === 0) return 0;
  // 命中词元覆盖率加权，防止单字偶发匹配压过精准主题文档。
  score += Math.round((matchedTokens / tokens.length) * 12);
  // 域自定义 FAQ 优先于全站通用文档。
  if (preferredDomainId && candidate.domain_id === preferredDomainId) {
    score += 10;
  } else if (candidate.source === "custom_faq") {
    score += 4;
  }
  return score;
}

export function extractKbExcerpt(
  content: string,
  tokens: readonly string[],
  maxLen = 220,
): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  const lower = compact.toLowerCase();
  let firstPos = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0 && (firstPos === -1 || idx < firstPos)) {
      firstPos = idx;
    }
  }
  if (firstPos <= 40) return `${compact.slice(0, maxLen)}…`;
  const start = Math.max(0, firstPos - 40);
  const slice = compact.slice(start, start + maxLen);
  return `…${slice}${start + maxLen < compact.length ? "…" : ""}`;
}

/** 检索知识库（优先读库内启用条目；若库中尚无 `noj_docs` 条目则补充内置静态索引）。 */
export async function searchSupportKb(
  query: string,
  options: {
    domainId?: string | null;
    limit?: number;
    db?: DbRoot;
  } = {},
): Promise<SupportKbSearchHit[]> {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return [];
  const limit = Math.max(1, Math.min(12, options.limit ?? 5));
  const db = options.db ?? getDb();

  const scopeWhere = options.domainId
    ? or(
      isNull(supportKbArticles.domain_id),
      eq(supportKbArticles.domain_id, options.domainId),
    )
    : isNull(supportKbArticles.domain_id);

  const rows = await db
    .select()
    .from(supportKbArticles)
    .where(and(eq(supportKbArticles.enabled, true), scopeWhere));

  const candidates: KbCandidate[] = rows.map((row) => ({
    id: row.id,
    title: row.title,
    doc_url: row.doc_url,
    content: row.content,
    source: row.source as "noj_docs" | "custom_faq",
    audience: row.audience as SupportKbAudience,
    tags: Array.isArray(row.tags) ? row.tags : [],
    domain_id: row.domain_id,
  }));

  const hasSyncedDocs = candidates.some((c) => c.source === "noj_docs");
  if (!hasSyncedDocs) {
    const bundled = await loadBundledDocsChunks();
    for (const chunk of bundled) {
      candidates.push({
        id: `bundled:${chunk.source_key}`,
        title: chunk.title,
        doc_url: chunk.doc_url,
        content: chunk.content,
        source: "noj_docs",
        audience: chunk.audience,
        tags: chunk.tags,
        domain_id: null,
      });
    }
  }

  return candidates
    .map((candidate) => ({
      candidate,
      score: scoreKbCandidate(candidate, query, tokens, options.domainId),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) =>
      b.score - a.score || a.candidate.title.localeCompare(b.candidate.title)
    )
    .slice(0, limit)
    .map(({ candidate, score }) => ({
      id: candidate.id,
      title: candidate.title,
      doc_url: candidate.doc_url,
      excerpt: extractKbExcerpt(candidate.content, tokens),
      content: candidate.content,
      source: candidate.source,
      audience: candidate.audience,
      score,
    }));
}

function toKbView(
  row: typeof supportKbArticles.$inferSelect,
): SupportKbArticleView {
  return {
    id: row.id,
    domain_id: row.domain_id,
    source: row.source as "noj_docs" | "custom_faq",
    source_key: row.source_key,
    title: row.title,
    doc_url: row.doc_url,
    content: row.content,
    audience: row.audience as SupportKbAudience,
    tags: Array.isArray(row.tags) ? row.tags : [],
    enabled: row.enabled,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new BadRequestError("tags 必须是字符串数组");
  }
  return Array.from(
    new Set(
      raw
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0 && item.length <= 40),
    ),
  ).slice(0, 12);
}

function normalizeDocUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") {
    throw new BadRequestError("doc_url 必须是字符串");
  }
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") &&
    !trimmed.startsWith("https://") &&
    !trimmed.startsWith("http://")
  ) {
    throw new BadRequestError("doc_url 必须以 / 或 http(s):// 开头");
  }
  if (trimmed.length > 500) {
    throw new BadRequestError("doc_url 不能超过 500 个字符");
  }
  return trimmed;
}

/** 列出知识库条目（域管理员仅看本域自定义 FAQ；站长可按 source/domain 筛选）。 */
export async function listKbArticles(options: {
  domainId?: string | null;
  source?: "noj_docs" | "custom_faq";
  q?: string;
  page: number;
  perPage: number;
  db?: DbRoot;
}): Promise<{ items: SupportKbArticleView[]; total: number }> {
  const db = options.db ?? getDb();
  const conditions = [];
  if (options.domainId !== undefined) {
    conditions.push(
      options.domainId === null
        ? isNull(supportKbArticles.domain_id)
        : eq(supportKbArticles.domain_id, options.domainId),
    );
  }
  if (options.source) {
    conditions.push(eq(supportKbArticles.source, options.source));
  }

  const all = await db
    .select()
    .from(supportKbArticles)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(supportKbArticles.updated_at));

  const keyword = options.q?.trim().toLowerCase() ?? "";
  const filtered = keyword
    ? all.filter((row) =>
      row.title.toLowerCase().includes(keyword) ||
      row.content.toLowerCase().includes(keyword) ||
      row.source_key.toLowerCase().includes(keyword)
    )
    : all;

  const offset = (options.page - 1) * options.perPage;
  return {
    items: filtered.slice(offset, offset + options.perPage).map(toKbView),
    total: filtered.length,
  };
}

export async function createCustomFaqArticle(input: {
  domainId: string | null;
  title: string;
  content: string;
  docUrl?: string | null;
  audience?: unknown;
  tags?: unknown;
  enabled?: boolean;
  adminId: string;
  ipAddress: string;
  db?: DbRoot;
}): Promise<SupportKbArticleView> {
  const db = input.db ?? getDb();
  const title = normalizeTextField(input.title, "标题", 2, 200);
  const content = normalizeTextField(input.content, "正文", 10, 8000);
  const audience = parseSupportAudience(input.audience, "all");
  const tags = normalizeTags(input.tags);
  const docUrl = normalizeDocUrl(input.docUrl);
  const now = nowIso();
  const id = crypto.randomUUID();
  const sourceKey = `custom:${id}`;

  const [created] = await db
    .insert(supportKbArticles)
    .values({
      id,
      domain_id: input.domainId,
      source: "custom_faq",
      source_key: sourceKey,
      title,
      doc_url: docUrl,
      content,
      audience,
      tags,
      enabled: input.enabled ?? true,
      created_at: now,
      updated_at: now,
    })
    .returning();

  await recordAudit(
    userActorFromAuthenticatedId(input.adminId),
    { ipAddress: input.ipAddress },
    "support.kb_upsert",
    {
      action: "support.kb_upsert",
      domain_id: input.domainId,
      title,
      mode: "create",
    },
    { type: "support_kb_article", id },
  );

  return toKbView(created!);
}

export async function updateKbArticle(input: {
  id: string;
  domainId?: string | null;
  title?: unknown;
  content?: unknown;
  docUrl?: unknown;
  audience?: unknown;
  tags?: unknown;
  enabled?: unknown;
  adminId: string;
  ipAddress: string;
  db?: DbRoot;
}): Promise<SupportKbArticleView> {
  const db = input.db ?? getDb();
  const [existing] = await db
    .select()
    .from(supportKbArticles)
    .where(eq(supportKbArticles.id, input.id))
    .limit(1);
  if (!existing) {
    throw new NotFoundError("知识库条目不存在");
  }
  if (
    input.domainId !== undefined &&
    existing.domain_id !== input.domainId
  ) {
    throw new NotFoundError("知识库条目不存在");
  }

  const patch: Partial<typeof supportKbArticles.$inferInsert> = {
    updated_at: nowIso(),
  };
  if (input.title !== undefined) {
    patch.title = normalizeTextField(input.title, "标题", 2, 200);
  }
  if (input.content !== undefined) {
    patch.content = normalizeTextField(input.content, "正文", 10, 8000);
  }
  if (input.docUrl !== undefined) {
    patch.doc_url = normalizeDocUrl(input.docUrl);
  }
  if (input.audience !== undefined) {
    patch.audience = parseSupportAudience(input.audience);
  }
  if (input.tags !== undefined) {
    patch.tags = normalizeTags(input.tags);
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== "boolean") {
      throw new BadRequestError("enabled 必须是布尔值");
    }
    patch.enabled = input.enabled;
  }

  const [updated] = await db
    .update(supportKbArticles)
    .set(patch)
    .where(eq(supportKbArticles.id, input.id))
    .returning();

  await recordAudit(
    userActorFromAuthenticatedId(input.adminId),
    { ipAddress: input.ipAddress },
    "support.kb_upsert",
    {
      action: "support.kb_upsert",
      domain_id: existing.domain_id,
      mode: "update",
    },
    { type: "support_kb_article", id: input.id },
  );

  return toKbView(updated!);
}

export async function deleteKbArticle(input: {
  id: string;
  domainId?: string | null;
  adminId: string;
  ipAddress: string;
  db?: DbRoot;
}): Promise<void> {
  const db = input.db ?? getDb();
  const [existing] = await db
    .select()
    .from(supportKbArticles)
    .where(eq(supportKbArticles.id, input.id))
    .limit(1);
  if (!existing) {
    throw new NotFoundError("知识库条目不存在");
  }
  if (
    input.domainId !== undefined &&
    existing.domain_id !== input.domainId
  ) {
    throw new NotFoundError("知识库条目不存在");
  }

  await db.delete(supportKbArticles).where(eq(supportKbArticles.id, input.id));
  await recordAudit(
    userActorFromAuthenticatedId(input.adminId),
    { ipAddress: input.ipAddress },
    "support.kb_delete",
    {
      action: "support.kb_delete",
      domain_id: existing.domain_id,
      title: existing.title,
    },
    { type: "support_kb_article", id: input.id },
  );
}

/** 将构建期生成的 `noj-docs` 静态分块幂等同步到 `support_kb_articles`（全站范围）。 */
export async function syncBundledDocsToKb(input: {
  adminId: string;
  ipAddress: string;
  chunks?: readonly BundledKbChunk[];
  db?: DbRoot;
}): Promise<{ upserted: number; disabled: number; total_bundle: number }> {
  const db = input.db ?? getDb();
  const chunks = input.chunks ?? await loadBundledDocsChunks();
  const now = nowIso();

  const existingRows = await db
    .select({
      id: supportKbArticles.id,
      source_key: supportKbArticles.source_key,
      enabled: supportKbArticles.enabled,
    })
    .from(supportKbArticles)
    .where(
      and(
        isNull(supportKbArticles.domain_id),
        eq(supportKbArticles.source, "noj_docs"),
      ),
    );

  const byKey = new Map(existingRows.map((row) => [row.source_key, row]));
  const seenKeys = new Set<string>();
  let upserted = 0;

  for (const chunk of chunks) {
    seenKeys.add(chunk.source_key);
    const existing = byKey.get(chunk.source_key);
    if (existing) {
      await db
        .update(supportKbArticles)
        .set({
          title: chunk.title,
          doc_url: chunk.doc_url,
          content: chunk.content,
          audience: chunk.audience,
          tags: chunk.tags,
          enabled: true,
          updated_at: now,
        })
        .where(eq(supportKbArticles.id, existing.id));
    } else {
      await db.insert(supportKbArticles).values({
        id: crypto.randomUUID(),
        domain_id: null,
        source: "noj_docs",
        source_key: chunk.source_key,
        title: chunk.title,
        doc_url: chunk.doc_url,
        content: chunk.content,
        audience: chunk.audience,
        tags: chunk.tags,
        enabled: true,
        created_at: now,
        updated_at: now,
      });
    }
    upserted++;
  }

  let disabled = 0;
  for (const row of existingRows) {
    if (!seenKeys.has(row.source_key) && row.enabled) {
      await db
        .update(supportKbArticles)
        .set({ enabled: false, updated_at: now })
        .where(eq(supportKbArticles.id, row.id));
      disabled++;
    }
  }

  await recordAudit(
    userActorFromAuthenticatedId(input.adminId),
    { ipAddress: input.ipAddress },
    "support.kb_sync_docs",
    {
      action: "support.kb_sync_docs",
      upserted,
      disabled,
      total_bundle: chunks.length,
    },
    { type: "support_kb", id: "noj_docs" },
  );

  return { upserted, disabled, total_bundle: chunks.length };
}
