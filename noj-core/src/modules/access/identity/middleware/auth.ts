import type { Context, Next } from "hono";
import { and, desc, eq, isNull } from "drizzle-orm";
import {
  ForbiddenError,
  UnauthorizedError,
} from "../../../../shared/base/errors.ts";
import { verifyToken } from "../services/security/jwt.ts";
import { isJtiRevoked } from "../services/security/revokedTokens.ts";
import { getDb } from "../../../../shared/db/connection.ts";
import { userBans, users } from "../../../../shared/db/schema.ts";
import { getCached } from "../services/security/banCache.ts";
import {
  type AuthUserSnapshot,
  getCachedAuthUser,
} from "../services/security/auth-cache.ts";
import { getClientIp } from "../../../platform/contracts/cross-module/system_services_rate-limit-env.ts";
import { runWithContext } from "../../../platform/contracts/cross-module/system_services_request-context.ts";
import {
  guestActor,
  userActorFromAuthenticatedId,
} from "../../../../shared/access/actor.ts";
import { isCurrentUserAdmin } from "../services/security/permissions.ts";
import {
  isPlatformRole,
  type PlatformRole,
} from "../../../../shared/access/roles.ts";
import type {
  AuthEnv,
  OptionalAuthEnv,
} from "../../../../shared/http/hono-env.ts";

export type { AuthEnv, OptionalAuthEnv };

/** 与 permissions.ts 共享的同请求平台角色缓存槽，由 DB 查询结果填充（绝不读 JWT role）。 */
const PLATFORM_ROLE_CACHE = Symbol.for("noj.platformRole");
/** 同请求认证解析缓存槽：避免 instanceAccessMiddleware 与路由级认证中间件重复验签/查库。 */
const AUTH_RESOLVED_CACHE = Symbol.for("noj.authResolved");

interface AuthResolvedState {
  authenticated: boolean;
  mustChangePassword: boolean;
}

interface AuthContextCarrier {
  [PLATFORM_ROLE_CACHE]?: PlatformRole;
  [AUTH_RESOLVED_CACHE]?: AuthResolvedState;
}

/**
 * 强制改密白名单（issue #75）。
 *
 * 当 token.must_change_password=true 时，仅允许访问白名单内路径；
 * 其余路径一律抛 ForbiddenError(PASSWORD_CHANGE_REQUIRED)。
 *
 * 设计：最小白名单——只允许"改密 + 查看自己 + 登出"。
 * 用户即使在强制改密状态下也应能登出（与 BAN_WHITELIST 设计一致：
 * 被封用户也需能登出）。
 *
 * 注意：路径必须与 app.ts 挂载前缀组合后的完整路径一致。
 */
export const PASSWORD_CHANGE_WHITELIST: readonly string[] = [
  "/api/v1/auth/change-password",
  "/api/v1/auth/me",
  "/api/v1/auth/logout",
] as const;

/**
 * 封禁状态校验白名单（issue #102 / audit NOJ-007）。
 *
 * 安全修复：封禁用户的既有 JWT 对读写请求都必须失效，仅 logout 豁免
 * （被封用户必须能登出）。GET 不再自动放行。
 */
export const BAN_WHITELIST: readonly string[] = [
  "/api/v1/auth/logout",
] as const;

async function loadAuthUserSnapshot(
  userId: string,
): Promise<AuthUserSnapshot | null> {
  const [account] = await getDb().select({
    sessionVersion: users.session_version,
    role: users.role,
    deletedAt: users.deleted_at,
    emailVerified: users.email_verified,
    mustChangePassword: users.must_change_password,
  }).from(users).where(eq(users.id, userId)).limit(1);
  return account ?? null;
}

async function getActiveAccount(
  userId: string,
): Promise<AuthUserSnapshot | undefined> {
  const snapshot = await getCachedAuthUser(
    userId,
    () => loadAuthUserSnapshot(userId),
  );
  if (!snapshot || snapshot.deletedAt !== null) return undefined;
  return snapshot;
}

/**
 * 用户 ban 状态（从 users 表读，60s LRU 缓存）。
 */
export interface UserBanState {
  banned: boolean;
  reason: string;
  until: string | null;
  /** 封禁范围：platform=限制使用平台；social=仅限制社区发布 */
  scope: "platform" | "social" | null;
}

/**
 * 封禁状态公共校验（authMiddleware 与 optionalAuthMiddleware 共享）。
 *
 * 方法限制：GET/HEAD/OPTIONS 放行（被封用户可浏览、查状态）
 * 白名单：写操作中豁免的路径（如 logout）
 */
function assertNotPlatformBanned(banState: UserBanState): void {
  const stillBanned = banState.banned &&
    banState.scope === "platform" &&
    (!banState.until || Date.parse(banState.until) > Date.now());
  if (stillBanned) {
    throw new ForbiddenError("账号已被封禁", "USER_BANNED", {
      reason: banState.reason,
      until: banState.until,
    });
  }
}

/** 仅解析并校验 JWT 签名/有效期，不执行 Redis/DB IO。 */
async function decodeBearerToken(
  c: Context,
): Promise<Awaited<ReturnType<typeof verifyToken>> | null> {
  const authHeader = c.req.header("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }

  const token = authHeader.slice(7);
  try {
    return await verifyToken(token);
  } catch {
    return null;
  }
}

function applyAuthenticatedContext(
  c: Context,
  payload: Awaited<ReturnType<typeof verifyToken>>,
  account: AuthUserSnapshot,
): void {
  c.set("userId", payload.sub);
  // 平台角色以数据库为准；token 中的 role 仅作客户端展示，不参与授权。
  c.set("userRole", account.role);
  c.set("actor", userActorFromAuthenticatedId(payload.sub));
  c.set("mustChangePassword", payload.must_change_password ?? false);
  c.set("emailVerified", account.emailVerified);
  if (payload.jti) c.set("jti", payload.jti);
  if (payload.exp) c.set("tokenExp", payload.exp);
  const carrier = c as unknown as AuthContextCarrier;
  if (isPlatformRole(account.role)) {
    carrier[PLATFORM_ROLE_CACHE] = account.role;
  }
  carrier[AUTH_RESOLVED_CACHE] = {
    authenticated: true,
    mustChangePassword: payload.must_change_password === true,
  };
}

/**
 * 可选认证中间件——有 token 则验证并注入用户信息，无 token 则以匿名身份放行。
 *
 * 与 authMiddleware 的区别：
 * - authMiddleware：要求必须登录，未登录直接抛 401
 * - optionalAuthMiddleware：未登录也放行，但 c.get("userId") 为 undefined
 *
 * 适用于公开但支持个性化数据的端点（如公共提交列表、题目列表）。
 * 下游路由通过 `if (!c.get("userId"))` 判断是否匿名。
 */
export async function optionalAuthMiddleware(
  c: Context,
  next: Next,
): Promise<void> {
  const carrier = c as unknown as AuthContextCarrier;
  if (carrier[AUTH_RESOLVED_CACHE]) {
    await next();
    return;
  }

  const payload = await decodeBearerToken(c);

  if (payload) {
    const checkBan = !BAN_WHITELIST.includes(c.req.path);
    const [revoked, account, banState] = await Promise.all([
      payload.jti ? isJtiRevoked(payload.jti) : Promise.resolve(false),
      getActiveAccount(payload.sub),
      checkBan ? getUserBanState(payload.sub) : Promise.resolve(null),
    ]);
    if (
      revoked || !account || account.sessionVersion !== payload.session_version
    ) {
      // 可选认证对无效或已注销 token 仍按匿名请求继续；下游不得看到悬空身份。
      c.set("actor", guestActor());
      carrier[AUTH_RESOLVED_CACHE] = {
        authenticated: false,
        mustChangePassword: false,
      };
      await next();
      return;
    }
    if (
      (payload.must_change_password === true ||
        account.mustChangePassword === true) &&
      !PASSWORD_CHANGE_WHITELIST.includes(c.req.path)
    ) {
      throw new ForbiddenError("请先修改密码", "PASSWORD_CHANGE_REQUIRED");
    }
    if (banState) {
      assertNotPlatformBanned(banState);
    }
    applyAuthenticatedContext(c, payload, account);
  } else {
    c.set("actor", guestActor());
    carrier[AUTH_RESOLVED_CACHE] = {
      authenticated: false,
      mustChangePassword: false,
    };
  }
  await next();
}

/**
 * 认证中间件——验证 JWT Bearer token。
 *
 * 提取 Authorization 头中的 Bearer token，验证签名和有效期，
 * 验证成功后通过 `c.set()` 将用户信息写入请求上下文，
 * 下游处理程序可通过 `c.get("userId")` / `c.get("userRole")` /
 * `c.get("mustChangePassword")` 获取。
 *
 * issue #75：若 token 携带 must_change_password=true 且请求路径
 * 不在白名单内，抛 ForbiddenError（PASSWORD_CHANGE_REQUIRED），
 * 由 app.ts onError 统一处理（评审修复 M1）。
 *
 * issue #102 / audit NOJ-007：扩展封禁校验——从 DB 查 user_bans
 * （60s LRU 缓存），命中且未过期则抛 ForbiddenError（USER_BANNED）；
 * 封禁用户的既有 JWT 对读写请求均不可再用（logout 除外）。
 * `banUser`/`unbanUser` 写操作会调 `invalidateBanCache` 立即失效。
 */
export async function authMiddleware(c: Context, next: Next): Promise<void> {
  const carrier = c as unknown as AuthContextCarrier;
  const cached = carrier[AUTH_RESOLVED_CACHE];
  if (cached?.authenticated) {
    if (
      cached.mustChangePassword &&
      !PASSWORD_CHANGE_WHITELIST.includes(c.req.path)
    ) {
      throw new ForbiddenError("请先修改密码", "PASSWORD_CHANGE_REQUIRED");
    }
    await next();
    return;
  }

  // 先检查请求头是否存在（提供精确的错误信息）
  const authHeader = c.req.header("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new UnauthorizedError("未提供认证令牌");
  }

  const payload = await decodeBearerToken(c);

  if (!payload) {
    throw new UnauthorizedError("认证令牌无效或已过期");
  }

  const checkBan = !BAN_WHITELIST.includes(c.req.path);
  const [revoked, account, banState] = await Promise.all([
    payload.jti ? isJtiRevoked(payload.jti) : Promise.resolve(false),
    getActiveAccount(payload.sub),
    checkBan ? getUserBanState(payload.sub) : Promise.resolve(null),
  ]);

  if (revoked) {
    throw new UnauthorizedError("认证令牌无效或已过期");
  }
  if (!account) throw new UnauthorizedError("账号不存在或已注销");
  if (account.sessionVersion !== payload.session_version) {
    throw new UnauthorizedError("登录会话已失效，请重新登录");
  }

  // 强制改密拦截
  if (
    (payload.must_change_password === true ||
      account.mustChangePassword === true) &&
    !PASSWORD_CHANGE_WHITELIST.includes(c.req.path)
  ) {
    throw new ForbiddenError("请先修改密码", "PASSWORD_CHANGE_REQUIRED");
  }

  // 封禁校验
  if (banState) {
    assertNotPlatformBanned(banState);
  }

  applyAuthenticatedContext(c, payload, account);
  await next();
}

/**
 * 读取用户 ban 状态（60s LRU 缓存）。
 * 缓存 key: `user:${userId}` → UserBanState
 * 从 user_bans 表查询活跃封禁（unbanned_at IS NULL）。
 */
export function getUserBanState(userId: string): Promise<UserBanState> {
  return getCached(`user:${userId}`, async () => {
    const db = getDb();
    const rows = await db
      .select({
        reason: userBans.reason,
        banned_until: userBans.banned_until,
        scope: userBans.scope,
      })
      .from(userBans)
      .where(and(
        eq(userBans.user_id, userId),
        isNull(userBans.unbanned_at),
      ))
      .orderBy(desc(userBans.banned_at))
      .limit(10);
    if (rows.length === 0) {
      return { banned: false, reason: "", until: null, scope: null };
    }
    const now = Date.now();
    // 未过期的 platform 封禁优先级最高，防止后发的 social 封禁掩盖平台封禁。
    const chosen = rows.find(
      (r) =>
        r.scope !== "social" &&
        (!r.banned_until || Date.parse(r.banned_until) > now),
    ) ??
      rows.find(
        (r) =>
          r.scope === "social" &&
          (!r.banned_until || Date.parse(r.banned_until) > now),
      ) ??
      rows[0]!;
    return {
      banned: true,
      reason: chosen.reason,
      until: chosen.banned_until,
      scope: chosen.scope === "social" ? "social" : "platform",
    };
  });
}

/**
 * 管理员中间件——检查当前用户是否为管理员。
 *
 * 需要在 authMiddleware 之后使用。基于实时权限查询判断：
 * 权限集（含角色继承链）包含 `admin:full_access` 即视为管理员，
 * 不依赖 JWT claim（JWT 不携带 is_admin）。
 *
 * 注入旧 HTTP 观测上下文。新业务用例必须从显式 UserActor 参数取得身份；
 * ALS 只保留 IP/日志关联兼容。
 */
export async function adminMiddleware(
  c: Context,
  next: Next,
): Promise<Response | void> {
  const userId = c.get("userId") as string | undefined;
  if (!userId || !(await isCurrentUserAdmin(c))) {
    throw new ForbiddenError("需要管理员权限");
  }

  return runWithContext(
    {
      actor: c.get("actor"),
      actorId: c.get("userId"),
      actorIp: getClientIp(c),
      actorRole: c.get("userRole"),
    },
    () => next(),
  );
}
