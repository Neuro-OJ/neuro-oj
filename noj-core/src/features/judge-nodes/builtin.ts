/**
 * 官方内置兜底评测机节点的启动期注册与占位令牌校验。
 */
import { getDb } from "../../shared/db/connection.ts";
import { judgeNodes } from "../../shared/db/schema.ts";
import { hashToken } from "./auth.ts";
import { BUILTIN_JUDGE_NODE_ID } from "./types.ts";

const BUILTIN_TOKEN_PLACEHOLDER_MARKERS = [
  "change-me",
  "change-this",
  "changeme",
  "placeholder",
  "replace-me",
  "your-",
  "example",
] as const;

export function isBuiltinJudgeTokenPlaceholder(token: string): boolean {
  const lower = token.trim().toLowerCase();
  if (!lower || lower === "test" || lower.startsWith("xxx")) return true;
  return BUILTIN_TOKEN_PLACEHOLDER_MARKERS.some((marker) =>
    lower.includes(marker)
  );
}

/**
 * 启动期幂等同步官方内置兜底评测机节点（基于环境变量 `NOJ_BUILTIN_JUDGE_TOKEN`）。
 *
 * 方案 Y 下官方 `noj-judge` 也走内网 HTTP Agent 协议，配置相同 Token 后开箱即用。
 */
export async function ensureBuiltinJudgeNode(): Promise<void> {
  const token = Deno.env.get("NOJ_BUILTIN_JUDGE_TOKEN")?.trim();
  if (!token) return;
  if (isBuiltinJudgeTokenPlaceholder(token)) {
    throw new Error(
      "NOJ_BUILTIN_JUDGE_TOKEN 不能使用公开占位值，请生成高熵随机令牌（如 noj_jn_<48位十六进制>）",
    );
  }
  const tokenHash = hashToken(token);
  const tokenPrefix = token.slice(0, Math.min(token.length, 15));
  const now = new Date().toISOString();
  await getDb()
    .insert(judgeNodes)
    .values({
      id: BUILTIN_JUDGE_NODE_ID,
      slug: "official-builtin",
      name: "官方兜底评测机",
      description: "主站内网自动接入的官方全平台通用评测节点",
      owner_type: "platform",
      owner_domain_id: null,
      created_by: null,
      scope: "global",
      status: "active",
      token_hash: tokenHash,
      token_prefix: tokenPrefix,
      reported_capabilities: {},
      runtime_overrides: {},
      created_at: now,
      updated_at: now,
    })
    .onConflictDoUpdate({
      target: judgeNodes.id,
      set: {
        token_hash: tokenHash,
        token_prefix: tokenPrefix,
        scope: "global",
        status: "active",
        updated_at: now,
      },
    });
}
