/**
 * 上游请求转发、响应体上限读取与非流式结算/审计。
 */
import type { Context } from "hono";
import { calcBilledUsage, type UpstreamUsage } from "../billing.ts";
import { settleUsage } from "../limits.ts";
import { logger } from "../logger.ts";
import { inc } from "../metrics.ts";
import { fetchPinned } from "../upstream-guard.ts";
import { recordUsage } from "../usage.ts";
import {
  buildSettledUsageEntry,
  type ChatCompletionRequest,
  estimateCost,
  extractErrorDiagnostics,
  type LlmDeps,
  openAiLimitError,
  type PreparedLlmCall,
  recordFailedUsage,
} from "./llm-audit.ts";

/** 上游非流式响应体大小上限（10MB），防止超大返回引发 OOM（GW-01）。 */
export const MAX_UPSTREAM_BODY_BYTES = 10 * 1024 * 1024;

/** 上游请求超时时间（毫秒）。 */
const UPSTREAM_REQUEST_TIMEOUT_MS = 120_000;

/** 上游转发阶段结果。 */
export type UpstreamForwardResult =
  | { ok: true; response: Response }
  | { ok: false; response: Response };

/** 流式截断读取上游响应，防止超大流式内容引发 OOM 崩溃（GW-01）。 */
export async function readUpstreamBodyWithLimit(
  res: Response,
  maxBytes: number,
): Promise<string> {
  const body = res.body;
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("upstream_response_too_large");
        throw new Error("upstream_response_too_large");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    throw err;
  }
}

/** 根据 Provider base_url 拼接 OpenAI 兼容 Chat Completions 地址。 */
export function buildChatUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (base.endsWith("/chat/completions")) return base;
  if (base.endsWith("/v1")) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

/** 给流式上游请求补齐最终 usage 选项，但保留调用方其它 stream_options。 */
function prepareUpstreamRequestBody(
  body: ChatCompletionRequest,
): ChatCompletionRequest {
  if (body.stream !== true) return body;
  const options = body.stream_options;
  const streamOptions = options && typeof options === "object"
    ? options as Record<string, unknown>
    : {};
  return {
    ...body,
    stream_options: { ...streamOptions, include_usage: true },
  };
}

/** 将已解析且校验通过的请求通过钉死地址转发给上游 Provider。 */
export async function forwardUpstreamRequest(
  call: PreparedLlmCall,
  requestSignal: AbortSignal,
  deps: LlmDeps,
): Promise<UpstreamForwardResult> {
  const upstreamUrl = buildChatUrl(call.providerSecret.provider.base_url);
  // 客户端取消必须一路终止到上游，避免评测结束后继续占用请求。
  const upstreamSignal = AbortSignal.any([
    requestSignal,
    AbortSignal.timeout(UPSTREAM_REQUEST_TIMEOUT_MS),
  ]);
  try {
    const response = await fetchPinned(upstreamUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${call.providerSecret.apiKey}`,
      },
      body: JSON.stringify(
        prepareUpstreamRequestBody(
          call.upstreamModel === call.model
            ? call.body
            : { ...call.body, model: call.upstreamModel },
        ),
      ),
      signal: upstreamSignal,
    }, call.upstreamResolution);
    return { ok: true, response };
  } catch (err) {
    const errorCode = requestSignal.aborted
      ? "client_closed_request"
      : upstreamSignal.aborted
      ? "upstream_timeout"
      : "upstream_error";
    await call.providerSlot.release().catch(() => undefined);
    logger.warn("LLM 上游请求失败", {
      submission_id: call.payload.submission_id,
      attempt_id: call.payload.attempt_id ?? null,
      error_code: errorCode,
      ...extractErrorDiagnostics(err),
      latency_ms: Date.now() - call.startedAt,
    });
    inc("noj_llm_provider_errors_total");
    await recordFailedUsage(deps.db, call, errorCode);
    return {
      ok: false,
      response: new Response(JSON.stringify({ error: errorCode }), {
        status: errorCode === "client_closed_request"
          ? 499
          : errorCode === "upstream_timeout"
          ? 504
          : 502,
        headers: { "content-type": "application/json" },
      }),
    };
  }
}

/** 读取非流式上游响应、执行实际用量结算与审计写入并返回客户端响应。 */
export async function handleNonStreamingResponse(
  c: Context,
  call: PreparedLlmCall,
  upstreamRes: Response,
  deps: LlmDeps,
): Promise<Response> {
  let upstreamText = "";
  try {
    upstreamText = await readUpstreamBodyWithLimit(
      upstreamRes,
      MAX_UPSTREAM_BODY_BYTES,
    );
  } catch (readErr) {
    await call.providerSlot.release().catch(() => undefined);
    inc("noj_llm_provider_errors_total");
    const errCode = readErr instanceof Error &&
        readErr.message === "upstream_response_too_large"
      ? "upstream_response_too_large"
      : "upstream_error";
    logger.warn("LLM 上游响应读取失败", {
      submission_id: call.payload.submission_id,
      attempt_id: call.payload.attempt_id ?? null,
      error_code: errCode,
      ...extractErrorDiagnostics(readErr),
      latency_ms: Date.now() - call.startedAt,
    });
    await recordFailedUsage(deps.db, call, errCode);
    return c.json({ error: errCode }, 502);
  }

  let upstreamBody: Record<string, unknown> | null = null;
  try {
    upstreamBody = JSON.parse(upstreamText);
  } catch {
    // 上游返回畸形 JSON 时按空 body 处理，不使代理 500
    upstreamBody = null;
  }
  const latency = Date.now() - call.startedAt;
  const usage = upstreamBody?.usage as UpstreamUsage | undefined;
  const billedUsage = calcBilledUsage(usage, call.promptTokens, 0);
  inc("noj_llm_tokens_total", {}, billedUsage.billedTotalTokens);
  // 上游 TPM 按实际总 token 计：用真实用量修正预占（失败不影响响应）
  if (usage) {
    await call.providerSlot.settle(billedUsage.totalTokens).catch(
      () => undefined,
    );
  }
  const actualCost = estimateCost(
    billedUsage.billedTotalTokens,
    call.providerSecret.provider.cost_per_1k_tokens,
  );

  let settledStatus = upstreamRes.ok ? "ok" : "error";
  let settledErrorCode: string | null = upstreamRes.ok
    ? null
    : String(upstreamRes.status);
  let limitExceededReason: string | null = null;
  try {
    await settleUsage(deps.db, deps.redis, call.payload, {
      promptTokens: call.promptTokens,
      completionTokens: call.completionTokens,
      estimatedCost: call.estimatedCost,
      actualPromptTokens: billedUsage.promptTokens,
      actualCompletionTokens: billedUsage.completionTokens,
      actualBilledTotalTokens: billedUsage.billedTotalTokens,
      actualCost,
      ip: call.clientIp,
      ttlSeconds: call.ttlSeconds,
      sharedQuotas: !call.byok,
      reservedAt: call.reservedAt,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "limit_exceeded";
    if (msg === "limit_exceeded" || msg === "rate_limit_exceeded") {
      limitExceededReason = msg;
      settledStatus = "rejected";
      settledErrorCode = msg;
      inc("noj_llm_quota_exhausted_total");
    } else {
      logger.warn("LLM 结算失败（不阻塞响应返回）: {error}", { error: msg });
    }
  }

  const entry = await buildSettledUsageEntry(call, {
    status: settledStatus,
    errorCode: settledErrorCode,
    billed: billedUsage,
    actualCost,
    latencyMs: latency,
  });
  await recordUsage(deps.db, entry).catch((err) => {
    logger.warn("LLM 用量审计写入失败: {error}", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  if (limitExceededReason) {
    return openAiLimitError(limitExceededReason);
  }

  if (!upstreamRes.ok) {
    inc("noj_llm_provider_errors_total");
    return new Response(
      JSON.stringify({
        error: "upstream_error",
        status: upstreamRes.status,
      }),
      {
        status: upstreamRes.status,
        headers: { "content-type": "application/json" },
      },
    );
  }
  if (upstreamBody !== null) {
    // 直接透传已验证为合法 JSON 的上游响应文本，避免 JSON.parse 后再 JSON.stringify。
    return new Response(upstreamText, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "x-noj-call-id": call.callId,
      },
    });
  }
  return c.json(upstreamBody);
}
