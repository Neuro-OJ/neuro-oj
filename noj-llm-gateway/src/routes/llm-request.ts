/**
 * `/v1/chat/completions` 调用准备编排：token/费用估算、Provider RPM/TPM 排队与额度预占。
 */
import type { Context } from "hono";
import type { EvalTokenPayload } from "../crypto.ts";
import { enforceAndCount, QuotaLimitError } from "../limits.ts";
import { logger } from "../logger.ts";
import { inc, observe } from "../metrics.ts";
import {
  acquireProviderSlot,
  ProviderQueueAbortedError,
  ProviderQueueTimeoutError,
  type ProviderSlot,
} from "../provider-throttle.ts";
import { EvalTokenAdmissionError } from "../revocation.ts";
import {
  type AdmissionStepResult,
  admitEvalToken,
  parseAndValidateRequest,
  resolveProviderAndUpstream,
} from "./llm-admission.ts";
import {
  type ChatCompletionRequest,
  estimateCost,
  type LlmDeps,
  openAiLimitError,
  type PreparedLlmCall,
  providerQueueTimeoutError,
  type ProviderSecretContext,
  recordRejectedAudit,
  sha256Hex,
  type UsageAuditContext,
} from "./llm-audit.ts";

/** 请求准备阶段返回结果。 */
export type PrepareLlmCallResult =
  | { ok: true; call: PreparedLlmCall }
  | { ok: false; response: Response };

/** 构造审计上下文并完成 token/费用估算。 */
function createAuditContext(
  payload: EvalTokenPayload,
  body: ChatCompletionRequest,
  upstreamModel: string,
  aliasForAudit: string | undefined,
  costPer1kTokens: number,
): {
  auditCtx: UsageAuditContext;
  completionTokens: number;
  estimatedCost: number;
} {
  const startedAt = Date.now();
  const callId = crypto.randomUUID();
  // 单次序列化 body.messages，供 token 估算、prompt_hash 与审计存储复用，避免重复 JSON.stringify。
  let messagesJson = "[]";
  let promptTokens = 0;
  try {
    messagesJson = JSON.stringify(body.messages);
    promptTokens = Math.ceil(messagesJson.length / 4);
  } catch {
    messagesJson = "[]";
    promptTokens = 0;
  }
  let promptHashPromise: Promise<string> | null = null;
  const getPromptHash = (): Promise<string> =>
    promptHashPromise ??= sha256Hex(messagesJson);
  const completionTokens = typeof body.max_tokens === "number"
    ? Math.floor(Math.max(0, body.max_tokens))
    : 0;
  const estimatedCost = estimateCost(
    promptTokens + completionTokens,
    costPer1kTokens,
  );
  return {
    auditCtx: {
      payload,
      body,
      messagesJson,
      getPromptHash,
      callId,
      startedAt,
      promptTokens,
      upstreamModel,
      ...(aliasForAudit === undefined ? {} : { aliasForAudit }),
    },
    completionTokens,
    estimatedCost,
  };
}

/** 申请 Provider 级 RPM/TPM 排队槽位（排队超时不消耗用户/题目配额）。 */
async function acquireThrottleSlot(
  deps: LlmDeps,
  auditCtx: UsageAuditContext,
  providerSecret: ProviderSecretContext,
  completionTokens: number,
  signal: AbortSignal,
): Promise<AdmissionStepResult<{ providerSlot: ProviderSlot }>> {
  let providerSlot: ProviderSlot;
  try {
    providerSlot = await acquireProviderSlot(deps.redis, {
      providerId: auditCtx.payload.provider_id,
      rpmLimit: providerSecret.provider.rpm_limit ?? 0,
      tpmLimit: providerSecret.provider.tpm_limit ?? 0,
      tokens: auditCtx.promptTokens + completionTokens,
      timeoutMs: deps.config.providerQueueTimeoutMs,
      signal,
    });
  } catch (err) {
    if (err instanceof ProviderQueueAbortedError) {
      // 客户端已断开：不再转发，也无需记录用量
      return {
        ok: false,
        response: new Response(
          JSON.stringify({ error: "client_closed_request" }),
          { status: 499, headers: { "content-type": "application/json" } },
        ),
      };
    }
    if (err instanceof ProviderQueueTimeoutError) {
      inc("noj_llm_provider_queue_timeouts_total");
      observe(
        "noj_llm_provider_queue_wait_seconds",
        Math.max(0, Date.now() - auditCtx.startedAt) / 1000,
      );
      logger.warn(
        "Provider 限流排队超时: provider={provider_id}",
        { provider_id: auditCtx.payload.provider_id },
      );
      await recordRejectedAudit(
        deps.db,
        deps.redis,
        auditCtx,
        "provider_queue_timeout",
      );
      return {
        ok: false,
        response: providerQueueTimeoutError(err.retryAfterSeconds),
      };
    }
    // Redis 故障时放行（fail-open）：节流只为保护上游，上游自身仍会 429
    logger.warn(
      "Provider 限流不可用，直接放行: provider={provider_id}",
      { provider_id: auditCtx.payload.provider_id },
    );
    providerSlot = {
      waitedMs: 0,
      release: () => Promise.resolve(),
      settle: () => Promise.resolve(),
    };
  }
  if (providerSlot.waitedMs > 0) {
    observe(
      "noj_llm_provider_queue_wait_seconds",
      providerSlot.waitedMs / 1000,
    );
  }
  return { ok: true, providerSlot };
}

/** 预占评测/用户/域配额并校验吊销复查；失败时归还 Provider 槽位。 */
async function reserveQuotaBudget(
  c: Context,
  deps: LlmDeps,
  auditCtx: UsageAuditContext,
  options: {
    model: string;
    completionTokens: number;
    estimatedCost: number;
    clientIp: string;
    ttlSeconds: number;
    byok: boolean;
    providerSlot: ProviderSlot;
  },
): Promise<AdmissionStepResult<{ reservedAt: number }>> {
  let reservedAt = auditCtx.startedAt;
  try {
    ({ reservedAt } = await enforceAndCount(
      deps.db,
      deps.redis,
      auditCtx.payload,
      {
        callId: auditCtx.callId,
        model: options.model,
        promptTokens: auditCtx.promptTokens,
        completionTokens: options.completionTokens,
        estimatedCost: options.estimatedCost,
        ip: options.clientIp,
        ttlSeconds: options.ttlSeconds,
        userRateLimitPerMinute: deps.config.userRateLimitPerMinute,
        ipRateLimitPerMinute: deps.config.ipRateLimitPerMinute,
        // BYOK：只受单次评测预算与分钟限流约束，不占用域/用户/题目共享额度
        sharedQuotas: !options.byok,
      },
    ));
  } catch (err) {
    const message = err instanceof Error ? err.message : "limit_exceeded";
    // 请求未发往上游：包括配额服务失败也归还 Provider 窗口额度。
    await options.providerSlot.release().catch(() => undefined);
    if (err instanceof EvalTokenAdmissionError) {
      return {
        ok: false,
        response: c.json(
          { error: err.code },
          err.code === "revocations_unavailable" ? 503 : 401,
        ),
      };
    }
    if (message !== "limit_exceeded" && message !== "rate_limit_exceeded") {
      return {
        ok: false,
        response: c.json({ error: "quota_unavailable" }, 503),
      };
    }
    inc("noj_llm_rate_limited_total");
    // 调用前拒绝：不存原文 + 按提交去重（G-04），见 recordRejectedUsage
    await recordRejectedAudit(
      deps.db,
      deps.redis,
      auditCtx,
      message,
      err instanceof QuotaLimitError
        ? { quota_limit: err.diagnostics }
        : undefined,
    );
    return { ok: false, response: openAiLimitError(message) };
  }
  return { ok: true, reservedAt };
}

/**
 * 执行 `/v1/chat/completions` 全链路准入与资源预占：
 * 鉴权/吊销 → 请求体与别名校验 → Provider/SSRF 校验 → 排队 → 额度预占。
 */
export async function prepareLlmCall(
  c: Context,
  deps: LlmDeps,
): Promise<PrepareLlmCallResult> {
  const admission = await admitEvalToken(c, deps);
  if (!admission.ok) return admission;

  const parsed = await parseAndValidateRequest(c, admission.payload);
  if (!parsed.ok) return parsed;

  const provider = await resolveProviderAndUpstream(
    c,
    deps,
    admission.payload,
  );
  if (!provider.ok) return provider;

  const { auditCtx, completionTokens, estimatedCost } = createAuditContext(
    admission.payload,
    parsed.body,
    parsed.upstreamModel,
    parsed.aliasForAudit,
    provider.providerSecret.provider.cost_per_1k_tokens,
  );
  c.header("X-Noj-Call-Id", auditCtx.callId);

  // 政策读取发生在预占步骤（enforceAndCount 内），
  // 不在 Provider 排队之前读一份：排队期间提交的降额对本次新预占生效。
  // 持久政策不可读时预占步骤抛错，由下方 reserveQuotaBudget 映射为 503 quota_unavailable；
  // 请求不会发往上游，也不消耗 Provider 窗口额度。
  //
  // Provider 级 RPM / TPM：超限时排队等待（多副本共享 Redis 队列），放在额度
  // 扣减之前——排队超时的请求不消耗用户/题目配额。
  const throttle = await acquireThrottleSlot(
    deps,
    auditCtx,
    provider.providerSecret,
    completionTokens,
    c.req.raw.signal,
  );
  if (!throttle.ok) return throttle;

  const reservation = await reserveQuotaBudget(c, deps, auditCtx, {
    model: parsed.model,
    completionTokens,
    estimatedCost,
    clientIp: admission.clientIp,
    ttlSeconds: admission.ttlSeconds,
    byok: provider.byok,
    providerSlot: throttle.providerSlot,
  });
  if (!reservation.ok) return reservation;

  return {
    ok: true,
    call: {
      ...auditCtx,
      model: parsed.model,
      clientIp: admission.clientIp,
      ttlSeconds: admission.ttlSeconds,
      byok: provider.byok,
      providerSecret: provider.providerSecret,
      upstreamResolution: provider.upstreamResolution,
      completionTokens,
      estimatedCost,
      providerSlot: throttle.providerSlot,
      reservedAt: reservation.reservedAt,
    },
  };
}
