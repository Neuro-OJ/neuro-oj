/**
 * 评测机节点认证（Bearer `noj_jn_...`）与单任务租约令牌工具。
 *
 * - 数据库只存 SHA-256 十六进制哈希，绝不落明文令牌；
 * - 节点认证独立于浏览器用户 JWT，供 `/api/v1/judge-agent/*` 使用。
 */
import type { Context, MiddlewareHandler, Next } from "hono";
import { eq } from "drizzle-orm";
import { sha256 } from "npm:@noble/hashes@2.2.0/sha2.js";
import { getDb } from "../../shared/db/connection.ts";
import { judgeNodes } from "../../shared/db/schema.ts";
import { ForbiddenError, UnauthorizedError } from "../../shared/base/errors.ts";

export const NODE_TOKEN_PREFIX = "noj_jn_";
export const LEASE_TOKEN_PREFIX = "noj_jl_";

export type JudgeNodeRow = typeof judgeNodes.$inferSelect;

const JUDGE_NODE_CTX_KEY = Symbol.for("noj.judgeNode");

interface JudgeNodeCarrier {
  [JUDGE_NODE_CTX_KEY]?: JudgeNodeRow;
}

/** 计算 UTF-8 字符串的 SHA-256 十六进制摘要。 */
export function hashToken(token: string): string {
  const bytes = sha256(new TextEncoder().encode(token));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 生成高熵 URL 安全令牌及其哈希与展示前缀。 */
export function generateOpaqueToken(prefix: string): {
  token: string;
  tokenHash: string;
  tokenPrefix: string;
} {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const encoded = btoa(String.fromCharCode(...raw))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const token = `${prefix}${encoded}`;
  return {
    token,
    tokenHash: hashToken(token),
    tokenPrefix: token.slice(0, prefix.length + 8),
  };
}

/** 常量时间比较两个十六进制哈希串，防止时序侧信道。 */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** 从请求头提取 Bearer 节点令牌。 */
export function extractBearerToken(c: Context): string | null {
  const auth = c.req.header("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = auth.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

/** 读取已通过 `judgeNodeAuthMiddleware` 认证的节点行。 */
export function getAuthedJudgeNode(c: Context): JudgeNodeRow {
  const node = (c as unknown as JudgeNodeCarrier)[JUDGE_NODE_CTX_KEY];
  if (!node) {
    throw new UnauthorizedError("未认证的评测机节点");
  }
  return node;
}

/**
 * 评测机 Agent Bearer Token 认证中间件。
 *
 * - 令牌缺失/无效 → 401；
 * - 节点已被吊销（`revoked`）→ 403。
 */
export const judgeNodeAuthMiddleware: MiddlewareHandler = async (
  c: Context,
  next: Next,
) => {
  const token = extractBearerToken(c);
  if (!token) {
    throw new UnauthorizedError("缺少评测机认证令牌");
  }
  const tokenHash = hashToken(token);
  const [node] = await getDb()
    .select()
    .from(judgeNodes)
    .where(eq(judgeNodes.token_hash, tokenHash))
    .limit(1);
  if (!node) {
    throw new UnauthorizedError("评测机认证令牌无效");
  }
  if (node.status === "revoked") {
    throw new ForbiddenError("该评测机已被吊销，请重新签发令牌或联系管理员");
  }
  (c as unknown as JudgeNodeCarrier)[JUDGE_NODE_CTX_KEY] = node;
  await next();
};
