/**
 * OpenAI 兼容代理的公共类型、错误响应、用量估算与审计日志辅助。
 */
import type { BilledUsage } from "../billing.ts";
import type { GatewayConfig } from "../config.ts";
import type { EvalTokenPayload } from "../crypto.ts";
import type { Db } from "../db.ts";
import { logger } from "../logger.ts";
import type { ProviderSlot } from "../provider-throttle.ts";
import type { RedisClient } from "../redis.ts";
import type { PublicResolution, ResolveFn } from "../upstream-guard.ts";
import { recordRejectedUsage, recordUsage, type UsageEntry } from "../usage.ts";

/** OpenAI 兼容代理路由依赖。 */
export interface LlmDeps {
  config: GatewayConfig;
  db: Db;
  redis: RedisClient;
  /** DNS 解析（测试注入）；缺省使用 Deno.resolveDns。 */
  resolveDns?: ResolveFn;
}

/** Chat Completions 请求体结构。 */
export interface ChatCompletionRequest {
  model?: string;
  messages?: unknown[];
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  [key: string]: unknown;
}

/** 上游 Provider 凭据与费率/限流上下文。 */
export interface ProviderSecretContext {
  provider: {
    base_url: string;
    enabled: boolean;
    cost_per_1k_tokens: number;
    rpm_limit?: number;
    tpm_limit?: number;
  };
  apiKey: string;
}

/** 构造审计条目所需的调用上下文。 */
export interface UsageAuditContext {
  payload: EvalTokenPayload;
  body: ChatCompletionRequest;
  messagesJson: string;
  getPromptHash: () => Promise<string>;
  callId: string;
  startedAt: number;
  promptTokens: number;
  upstreamModel: string;
  aliasForAudit?: string;
}

/** 完成鉴权、模型解析、SSRF 校验与额度预占后的完整调用上下文。 */
export interface PreparedLlmCall extends UsageAuditContext {
  model: string;
  clientIp: string;
  ttlSeconds: number;
  byok: boolean;
  providerSecret: ProviderSecretContext;
  upstreamResolution: PublicResolution;
  completionTokens: number;
  estimatedCost: number;
  providerSlot: ProviderSlot;
  reservedAt: number;
}

/** 已结算审计条目的变体参数。 */
export interface SettledUsageEntryOptions {
  status: string;
  errorCode: string | null;
  billed: BilledUsage;
  actualCost: number;
  latencyMs?: number;
}

const textEncoder = new TextEncoder();

/** 粗略估算 prompt token：按 JSON 字符数 /4 向上取整。 */
export function estimateTokens(messages: unknown[]): number {
  try {
    return Math.ceil(JSON.stringify(messages).length / 4);
  } catch {
    return 0;
  }
}

/** 按单价（每 1k tokens）估算费用，结果取整。 */
export function estimateCost(totalTokens: number, costPer1k: number): number {
  if (!costPer1k || totalTokens <= 0) return 0;
  return Math.round((totalTokens / 1000) * costPer1k);
}

/** 从请求体中挑选需要审计的关键参数（排除 messages 等大字段）。 */
export function pickParams(
  body: ChatCompletionRequest,
  alias?: string,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (
    const key of [
      "model",
      "max_tokens",
      "temperature",
      "top_p",
      "top_k",
      "stop",
      "enable_thinking",
    ]
  ) {
    if (body[key] !== undefined) params[key] = body[key];
  }
  // 请求里的 model 是别名时（alias 非空），保留别名便于对账（usage.model 记录真实模型名）
  if (alias !== undefined) params.model_alias = alias;
  return params;
}

/** 计算字符串 SHA-256 的十六进制摘要，用于用量审计的 prompt 哈希。 */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(input),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** 提取非敏感传输诊断字段（仅错误类名与系统错误码，不记录消息文本与 URL）。 */
export function extractErrorDiagnostics(err: unknown): {
  error_name: string;
  transport_error_code?: string;
} {
  const error_name = err instanceof Error ? err.name : typeof err;
  const directCode = err && typeof err === "object" && "code" in err &&
      typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
  const cause = err && typeof err === "object" && "cause" in err
    ? (err as { cause?: unknown }).cause
    : undefined;
  const causeCode = cause && typeof cause === "object" && "code" in cause &&
      typeof (cause as { code?: unknown }).code === "string"
    ? (cause as { code: string }).code
    : undefined;
  const code = directCode ?? causeCode;
  return code !== undefined
    ? { error_name, transport_error_code: code }
    : { error_name };
}

/** 构造 OpenAI 兼容的超限错误响应，供客户端按 code=out_of_usage 识别。 */
export function openAiLimitError(reason: string): Response {
  const rateLimited = reason === "rate_limit_exceeded";
  return new Response(
    JSON.stringify({
      error: {
        message: rateLimited
          ? "Too many requests; retry later"
          : "Out of usage for this evaluation",
        type: "invalid_request_error",
        code: rateLimited ? "rate_limit_exceeded" : "out_of_usage",
      },
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        ...(rateLimited
          ? { "retry-after": String(61 - Math.floor(Date.now() / 1000) % 60) }
          : {}),
      },
    },
  );
}

/** 构造 Provider 排队超时的 OpenAI 兼容 429 响应（SDK 会按 Retry-After 退避重试）。 */
export function providerQueueTimeoutError(retryAfterSeconds: number): Response {
  return new Response(
    JSON.stringify({
      error: {
        message:
          "Provider rate limit reached and the request timed out while queued",
        type: "rate_limit_error",
        code: "provider_queue_timeout",
      },
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": String(Math.max(1, retryAfterSeconds)),
      },
    },
  );
}

/** 构造各审计分支共用的元信息字段。 */
async function buildUsageBase(
  ctx: UsageAuditContext,
  options?: {
    latencyMs?: number;
    extraParams?: Record<string, unknown>;
  },
) {
  const baseParams = pickParams(ctx.body, ctx.aliasForAudit);
  const request_params = options?.extraParams
    ? { ...baseParams, ...options.extraParams }
    : baseParams;
  return {
    domain_id: ctx.payload.domain_id,
    submission_id: ctx.payload.submission_id,
    attempt_id: ctx.payload.attempt_id ?? null,
    problem_version_id: ctx.payload.problem_version_id ?? null,
    problem_id: ctx.payload.problem_id,
    user_id: ctx.payload.user_id,
    provider_id: ctx.payload.provider_id,
    model: ctx.upstreamModel,
    request_messages: ctx.body.messages,
    request_params,
    latency_ms: options?.latencyMs ?? (Date.now() - ctx.startedAt),
    prompt_hash: await ctx.getPromptHash(),
    created_at: new Date().toISOString(),
  };
}

/** 构造流式或非流式结算后的完整审计记录。 */
export async function buildSettledUsageEntry(
  ctx: UsageAuditContext,
  options: SettledUsageEntryOptions,
): Promise<UsageEntry> {
  const base = await buildUsageBase(ctx, { latencyMs: options.latencyMs });
  return {
    id: ctx.callId,
    ...base,
    request_messages_json: ctx.messagesJson,
    prompt_tokens: options.billed.promptTokens,
    completion_tokens: options.billed.completionTokens,
    total_tokens: options.billed.totalTokens,
    cached_prompt_tokens: options.billed.cachedPromptTokens,
    billed_prompt_tokens: options.billed.billedPromptTokens,
    billed_total_tokens: options.billed.billedTotalTokens,
    estimated_cost: options.actualCost,
    status: options.status,
    error_code: options.errorCode,
  };
}

/** 写入上游转发或读取阶段失败的错误审计记录（失败只记告警不抛错）。 */
export async function recordFailedUsage(
  db: Db,
  ctx: UsageAuditContext,
  errorCode: string,
): Promise<void> {
  const base = await buildUsageBase(ctx);
  await recordUsage(db, {
    id: ctx.callId,
    ...base,
    request_messages_json: ctx.messagesJson,
    prompt_tokens: ctx.promptTokens,
    completion_tokens: 0,
    total_tokens: ctx.promptTokens,
    estimated_cost: 0,
    status: "error",
    error_code: errorCode,
  }).catch((err) => {
    logger.warn("LLM 失败审计写入失败: {error}", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/** 写入调用前被排队超时或配额拦截的 rejected 审计记录（按提交去重、不落原文）。 */
export async function recordRejectedAudit(
  db: Db,
  redis: RedisClient,
  ctx: UsageAuditContext,
  errorCode: string,
  extraParams?: Record<string, unknown>,
): Promise<void> {
  const base = await buildUsageBase(ctx, { extraParams });
  await recordRejectedUsage(db, redis, {
    id: crypto.randomUUID(),
    ...base,
    prompt_tokens: ctx.promptTokens,
    completion_tokens: 0,
    total_tokens: ctx.promptTokens,
    estimated_cost: 0,
    status: "rejected",
    error_code: errorCode,
  });
}
