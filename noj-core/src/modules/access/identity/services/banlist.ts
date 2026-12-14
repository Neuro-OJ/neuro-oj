/**
 * IP 黑名单 service（issue #102）。
 *
 * - listIpBans：分页 + 模糊搜索（按 ip_or_cidr）
 * - addIpBan：新增；CIDR 校验（拒绝 0.0.0.0/0）+ 重复检测
 * - removeIpBan：按 id 删除
 * - getBannedRanges：返回所有未过期的 ip_or_cidr 列表（给 banlistMiddleware 用，含 60s LRU 缓存）
 *
 * 审计日志：每次写操作通过 logAudit 写入 audit_log（action=ip_bans.*）
 */

import { and, eq, isNull, like, or, sql } from "drizzle-orm";
import { getDb } from "../../../../shared/db/connection.ts";
import { ipBans } from "../../../../shared/db/schema.ts";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../../../shared/base/errors.ts";
import {
  type CidrRange,
  isBannedIp,
  isValidIpOrCidr,
  parseCidr,
} from "../../../../shared/security/cidr.ts";
import { getCached } from "./security/banCache.ts";
import { invalidateIpBanCache } from "./security/auth-cache.ts";
import { logAudit } from "../../../platform/index.ts";

/** IP 黑名单条目。 */
export interface IpBan {
  id: string;
  ip_or_cidr: string;
  reason: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
}

/** 新增 IP 黑名单的输入参数。 */
export interface AddIpBanInput {
  ip_or_cidr: string;
  reason?: string;
  expires_at?: string | null;
}

/** 分页查询 IP 黑名单的选项。 */
export interface ListIpBansOpts {
  page: number;
  perPage: number;
  keyword?: string;
}

/** 通用分页信息。 */
export interface Pagination {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
}

/** 分页列表。 */
export async function listIpBans(
  opts: ListIpBansOpts,
): Promise<{ data: IpBan[]; pagination: Pagination }> {
  const db = getDb();
  const offset = (opts.page - 1) * opts.perPage;

  const conditions = [];
  if (opts.keyword) {
    conditions.push(like(ipBans.ip_or_cidr, `%${opts.keyword}%`));
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [rows, countResult] = await Promise.all([
    db.select().from(ipBans).where(where)
      .orderBy(ipBans.created_at)
      .limit(opts.perPage).offset(offset),
    db.select({ count: sql<number>`count(*)::int` }).from(ipBans).where(where),
  ]);

  const total = Number(countResult[0]?.count ?? 0);
  return {
    data: rows,
    pagination: {
      page: opts.page,
      per_page: opts.perPage,
      total,
      total_pages: Math.ceil(total / opts.perPage),
    },
  };
}

/** 按主键查询单条 IP 黑名单记录（供管理端乐观锁读取，避免拉取全页列表）。 */
export async function getIpBanById(id: string): Promise<IpBan | null> {
  const db = getDb();
  const [row] = await db.select().from(ipBans)
    .where(eq(ipBans.id, id))
    .limit(1);
  return row ?? null;
}

/** 新增 IP 黑名单。 */
export async function addIpBan(
  input: AddIpBanInput,
  actorId: string,
): Promise<IpBan> {
  if (typeof input.ip_or_cidr !== "string") {
    throw new ValidationError("ip_or_cidr 必须是字符串");
  }
  const trimmed = input.ip_or_cidr.trim();
  if (!isValidIpOrCidr(trimmed)) {
    throw new ValidationError(
      "IP/CIDR 格式无效，或不能是 0.0.0.0/0（会封禁整个 IPv4 互联网）",
    );
  }
  if (input.reason !== undefined && typeof input.reason !== "string") {
    throw new ValidationError("reason 必须是字符串");
  }

  // 校验并统一归一化 expires_at 为 UTC ISO 8601，保证文本比较语义一致
  let normalizedExpiresAt: string | null = null;
  if (input.expires_at !== undefined && input.expires_at !== null) {
    if (typeof input.expires_at !== "string") {
      throw new ValidationError("expires_at 必须是有效 ISO 8601 字符串");
    }
    const expiresTrimmed = input.expires_at.trim();
    if (expiresTrimmed !== "") {
      const t = Date.parse(expiresTrimmed);
      if (Number.isNaN(t)) {
        throw new ValidationError("expires_at 必须是有效 ISO 8601 字符串");
      }
      normalizedExpiresAt = new Date(t).toISOString();
    }
  }

  const db = getDb();
  // 重复检测
  const existing = await db.select().from(ipBans)
    .where(eq(ipBans.ip_or_cidr, trimmed))
    .limit(1);
  if (existing.length > 0) {
    throw new ConflictError(`IP/CIDR 已存在：${trimmed}`);
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.insert(ipBans).values({
    id,
    ip_or_cidr: trimmed,
    reason: input.reason ?? "",
    expires_at: normalizedExpiresAt,
    created_at: now,
    updated_at: now,
    created_by: actorId,
  });

  // 失效本地及全部其它副本的 ip_bans 全表缓存
  invalidateIpBanCache(trimmed);
  await logAudit(
    "ip_ban.create",
    {
      action: "ip_ban.create",
      ip_or_cidr: trimmed,
      reason: input.reason ?? "",
      expires_at: normalizedExpiresAt,
    },
    { type: "ip_bans", id },
  );

  return {
    id,
    ip_or_cidr: trimmed,
    reason: input.reason ?? "",
    expires_at: normalizedExpiresAt,
    created_at: now,
    updated_at: now,
    created_by: actorId,
  };
}

/** 删除 IP 黑名单。 */
export async function removeIpBan(
  id: string,
  _actorId: string,
): Promise<void> {
  const db = getDb();
  const existing = await db.select().from(ipBans)
    .where(eq(ipBans.id, id))
    .limit(1);
  if (existing.length === 0) {
    throw new NotFoundError(`IP 黑名单条目不存在：${id}`);
  }
  await db.delete(ipBans).where(eq(ipBans.id, id));

  invalidateIpBanCache(existing[0]!.ip_or_cidr);
  await logAudit(
    "ip_ban.delete",
    { action: "ip_ban.delete", ip_or_cidr: existing[0]!.ip_or_cidr },
    { type: "ip_bans", id },
  );
}

async function fetchUnexpiredIpBanStrings(): Promise<string[]> {
  const db = getDb();
  const now = new Date().toISOString();
  const rows = await db.select({
    ip_or_cidr: ipBans.ip_or_cidr,
  })
    .from(ipBans)
    .where(
      or(
        isNull(ipBans.expires_at),
        sql`${ipBans.expires_at} > ${now}`,
      ),
    );
  return rows.map((r) => r.ip_or_cidr);
}

/**
 * 获取所有未过期 ip_or_cidr（60s LRU 缓存）。
 * 已过期条目（expires_at < now）被自动过滤，避免过期封禁继续生效。
 */
export function getBannedRanges(): Promise<string[]> {
  return getCached("ip_bans:all", fetchUnexpiredIpBanStrings);
}

/**
 * 获取预解析后的未过期 CIDR 范围列表（给 banlistMiddleware 热路径用，60s 缓存）。
 * 直接回源数据库而非复用 `ip_bans:all` 缓存，避免两级 60s TTL 叠加成 120s 过期滞后。
 */
export function getBannedCidrRanges(): Promise<CidrRange[]> {
  return getCached("ip_bans:parsed", async () => {
    const rawRanges = await fetchUnexpiredIpBanStrings();
    const parsed: CidrRange[] = [];
    for (const raw of rawRanges) {
      const range = parseCidr(raw);
      if (range) parsed.push(range);
    }
    return parsed;
  });
}

/**
 * 查询指定 IP 是否被封禁，返回匹配到的条目详情（给 ban-status 端点用）。
 * 使用 60s LRU 缓存（全表缓存，与 getBannedRanges 同 TTL 失效）。
 */
export async function getBannedIpDetail(
  clientIp: string,
): Promise<
  {
    matched_cidr: string;
    reason: string;
    expires_at: string | null;
    created_at: string;
  } | null
> {
  // 使用全表缓存，但 key 独立于 getBannedRanges 避免序列化差异
  const rows = await getCached("ip_bans:detail", () => {
    const db = getDb();
    return db.select().from(ipBans);
  });
  const now = new Date().toISOString();
  for (const row of rows) {
    if (
      (!row.expires_at || row.expires_at > now) &&
      isBannedIp(clientIp, [row.ip_or_cidr])
    ) {
      return {
        matched_cidr: row.ip_or_cidr,
        reason: row.reason,
        expires_at: row.expires_at,
        created_at: row.created_at,
      };
    }
  }
  return null;
}

/** 模块级初始化标记，保证黑名单只全量加载一次。 */
let _initialized = false;

/**
 * 启动期一次全量加载 IP 黑名单（与 system-settings initSystemSettings 同模式）。
 * 幂等：仅首次调用会真正加载。
 */
export async function initBanlist(): Promise<void> {
  if (_initialized) return;
  await getBannedRanges();
  _initialized = true;
}

/** 测试用：重置内部状态。 */
export function _resetBanlistForTest(): void {
  _initialized = false;
}
