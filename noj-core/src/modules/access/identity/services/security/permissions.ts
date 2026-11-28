/**
 * 平台角色与能力检查。
 *
 * 唯一授权事实是 `users.role`（单值 user/admin）。本模块只做三件事：
 * - 读取平台角色（按请求缓存，一请求一次 DB 查询）；
 * - 把角色映射成只读能力集合（`shared/access/roles.ts` 的静态映射）；
 * - 提供路由守卫与 handler 内的断言函数。
 *
 * JWT 中的 role 仅供客户端展示；本模块任何函数都不读取 token 角色。
 */
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { Context, MiddlewareHandler, Next } from "hono";
import { getDb } from "../../../../../shared/db/connection.ts";
import type { DbRoot, DbTx } from "../../../../../shared/db/executor.ts";
import {
  ForbiddenError,
  UnauthorizedError,
} from "../../../../../shared/base/errors.ts";
import { users } from "../../../../../shared/db/schema.ts";
import {
  type CapabilityName,
  isPlatformRole,
  type PlatformRole,
  platformRoleCapabilities,
} from "../../../../../shared/access/roles.ts";
import { getCachedAuthUser } from "./auth-cache.ts";

type Executor = DbRoot | DbTx;

/** 一次请求内缓存平台角色，避免同一请求重复查询。 */
const PLATFORM_ROLE_CACHE = Symbol.for("noj.platformRole");

interface RoleCacheCarrier {
  [PLATFORM_ROLE_CACHE]?: PlatformRole;
}

const ROOT_USER_ID = "0";

/**
 * 读取当前账号的平台角色。
 *
 * 账号不存在、已注销或角色值非法时返回 null（fail-closed），调用方按无权限处理。
 */
export async function findPlatformRole(
  userId: string,
  executor?: Executor,
): Promise<PlatformRole | null> {
  if (!executor) {
    const snapshot = await getCachedAuthUser(userId, async () => {
      const [row] = await getDb().select({
        sessionVersion: users.session_version,
        role: users.role,
        deletedAt: users.deleted_at,
        emailVerified: users.email_verified,
        mustChangePassword: users.must_change_password,
      }).from(users).where(eq(users.id, userId)).limit(1);
      return row ?? null;
    });
    if (!snapshot || snapshot.deletedAt !== null) return null;
    return isPlatformRole(snapshot.role) ? snapshot.role : null;
  }
  const [row] = await executor.select({ role: users.role }).from(users).where(
    and(eq(users.id, userId), isNull(users.deleted_at)),
  ).limit(1);
  if (!row) return null;
  return isPlatformRole(row.role) ? row.role : null;
}

/** 单用户是否平台管理员；账号不存在时返回 false。 */
export async function isUserAdmin(
  userId: string,
  executor?: Executor,
): Promise<boolean> {
  return (await findPlatformRole(userId, executor)) === "admin";
}

/**
 * 用户的能力集合（平台维度）。
 *
 * 保留旧函数名以缩小调用面迁移；语义已改为“平台角色静态能力”，不再查角色表。
 */
export async function getUserPermissions(
  userId: string,
  executor?: Executor,
): Promise<ReadonlySet<CapabilityName>> {
  const role = await findPlatformRole(userId, executor);
  return role ? platformRoleCapabilities(role) : new Set();
}

/**
 * 批量查询平台管理员 ID。
 *
 * 排除 root 系统账号、已注销用户与处于有效平台封禁中的账号：这些账号不计入
 * “可用管理员”统计，最后一个管理员保护依赖同一口径。
 */
export async function getAdminUserIds(
  executor?: Executor,
): Promise<Set<string>> {
  const db = executor ?? getDb();
  const rows = await db.select({ id: users.id }).from(users).where(
    and(
      eq(users.role, "admin"),
      isNull(users.deleted_at),
      ne(users.id, ROOT_USER_ID),
      sql`NOT EXISTS (
        SELECT 1 FROM user_bans admin_ban
        WHERE admin_ban.user_id = ${users.id}
          AND admin_ban.scope = 'platform'
          AND admin_ban.unbanned_at IS NULL
          AND (admin_ban.banned_until IS NULL OR admin_ban.banned_until > ${
        new Date().toISOString()
      })
      )`,
    ),
  );
  return new Set(rows.map((row) => row.id));
}

/** 读取（并缓存）当前请求的平台角色。 */
export async function resolvePlatformRole(
  c: Context,
): Promise<PlatformRole | null> {
  const cached = (c as unknown as RoleCacheCarrier)[PLATFORM_ROLE_CACHE];
  if (cached) return cached;
  const userId = c.get("userId") as string | undefined;
  if (!userId) return null;
  const role = await findPlatformRole(userId);
  if (role) (c as unknown as RoleCacheCarrier)[PLATFORM_ROLE_CACHE] = role;
  return role;
}

/** 当前请求用户是否平台管理员（请求级缓存）。 */
export async function isCurrentUserAdmin(c: Context): Promise<boolean> {
  return (await resolvePlatformRole(c)) === "admin";
}

/** 当前请求用户的能力集合（请求级缓存）。 */
export async function resolvePermissions(
  c: Context,
): Promise<ReadonlySet<CapabilityName>> {
  const cached = c.get("userPerms") as
    | ReadonlySet<CapabilityName>
    | undefined;
  if (cached) return cached;
  const role = await resolvePlatformRole(c);
  const platform = role
    ? platformRoleCapabilities(role)
    : new Set<CapabilityName>();
  const capabilities = new Set<CapabilityName>(platform);
  c.set("userPerms", capabilities as never);
  return capabilities;
}

/** 平台管理员通配能力：持有它的角色可通行所有 `requirePermission` 守卫。 */
const ADMIN_FULL_ACCESS: CapabilityName = "admin:full_access";

/**
 * handler 内条件判断：是否具备某能力。
 *
 * **通配只在本函数生效**（与 `requirePermission` 守卫共用）：平台管理员通过
 * `admin:full_access` 放行所有平台能力断言，这是 #717 之前的行为，被 #717
 * 误删后导致管理端/旧入口 403。
 *
 * 域内能力（`community:moderate`、`domain:invitations` 等）**不能**靠本函数
 * 判定：它们只存在于域有效角色上，必须走
 * `assertWorkspacePermission` / `loadWorkspace()` 的域内口径。
 */
export async function checkPermission(
  c: Context,
  permission: CapabilityName,
): Promise<boolean> {
  const permissions = await resolvePermissions(c);
  return permissions.has(ADMIN_FULL_ACCESS) || permissions.has(permission);
}

/** handler 内断言：无能力时抛 403。 */
export async function assertPermission(
  c: Context,
  permission: CapabilityName,
): Promise<void> {
  if (!(await checkPermission(c, permission))) {
    throw new ForbiddenError("权限不足");
  }
}

/** 管理路由中间件：平台角色必须为 admin。 */
export function requireAdmin(): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    if (!c.get("userId")) throw new UnauthorizedError("未提供认证令牌");
    if ((await resolvePlatformRole(c)) !== "admin") {
      throw new ForbiddenError("需要管理员权限");
    }
    await next();
  };
}

/** 通用能力中间件：平台角色能力集合必须包含该能力。 */
export function requirePermission(
  permission: CapabilityName,
): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    if (!(await checkPermission(c, permission))) {
      throw new ForbiddenError("权限不足");
    }
    await next();
  };
}
