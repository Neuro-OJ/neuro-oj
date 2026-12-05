/**
 * 封禁申诉单用途短期令牌（严守 NOJ-007）。
 *
 * 与常规会话 JWT（`aud: "noj-ui"`）使用完全隔离的 `aud: "noj-support-appeal"`
 * 与显式 `token_type: "support_appeal"` 声明：
 * - 常规 `verifyToken` / `authMiddleware` 会在密码学 audience 校验阶段直接拒绝；
 * - 仅 `/api/v1/support/appeal/*` 专用中间件认领，有效期 30 分钟，只能针对绑定的
 *   `ban_id` 发起 AI 申诉咨询与提交至多 1 条活跃申诉工单。
 */
import { jwtVerify, SignJWT } from "jose";

const APPEAL_JWT_ISSUER = "noj-core";
const APPEAL_JWT_AUDIENCE = "noj-support-appeal";
const APPEAL_TOKEN_TYPE = "support_appeal";
const APPEAL_TOKEN_TTL = "30m";

export interface SupportAppealTokenPayload {
  sub: string;
  ban_id: string;
  jti: string;
}

function getSecretKey(): Uint8Array {
  const secret = Deno.env.get("JWT_SECRET");
  if (!secret) {
    throw new Error("环境变量 JWT_SECRET 未设置，无法签发申诉令牌");
  }
  return new TextEncoder().encode(secret);
}

/** 签发 30 分钟单用途封禁申诉令牌。 */
export async function signSupportAppealToken(input: {
  sub: string;
  ban_id: string;
}): Promise<string> {
  const secret = getSecretKey();
  const jti = crypto.randomUUID();
  return await new SignJWT({
    token_type: APPEAL_TOKEN_TYPE,
    ban_id: input.ban_id,
    jti,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(APPEAL_JWT_ISSUER)
    .setAudience(APPEAL_JWT_AUDIENCE)
    .setSubject(input.sub)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime(APPEAL_TOKEN_TTL)
    .sign(secret);
}

/** 验证封禁申诉令牌；非本用途或已过期返回 null。 */
export async function verifySupportAppealToken(
  token: string,
): Promise<SupportAppealTokenPayload | null> {
  try {
    const secret = getSecretKey();
    const { payload } = await jwtVerify(token, secret, {
      issuer: APPEAL_JWT_ISSUER,
      audience: APPEAL_JWT_AUDIENCE,
    });
    if (payload.token_type !== APPEAL_TOKEN_TYPE) return null;
    if (typeof payload.sub !== "string" || !payload.sub) return null;
    if (typeof payload.ban_id !== "string" || !payload.ban_id) return null;
    if (typeof payload.jti !== "string" || !payload.jti) return null;
    return {
      sub: payload.sub,
      ban_id: payload.ban_id,
      jti: payload.jti,
    };
  } catch {
    return null;
  }
}
