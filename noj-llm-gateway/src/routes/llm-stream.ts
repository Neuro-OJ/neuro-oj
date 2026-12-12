/**
 * SSE 流式响应转发与分片 usage 提取、流结束结算及审计。
 */
import { calcBilledUsage, type UpstreamUsage } from "../billing.ts";
import type { EvalTokenPayload } from "../crypto.ts";
import { settleUsage } from "../limits.ts";
import { logger } from "../logger.ts";
import { inc } from "../metrics.ts";
import type { ProviderSlot } from "../provider-throttle.ts";
import { recordUsage } from "../usage.ts";
import {
  buildSettledUsageEntry,
  type ChatCompletionRequest,
  estimateCost,
  type LlmDeps,
} from "./llm-audit.ts";

/** SSE 分片解析得到的残留行与可选最终用量。 */
interface StreamingUsageResult {
  remainder: string;
  usage?: UpstreamUsage;
}

/** 创建流式响应所需的上游响应与结算参数。 */
export interface StreamingResponseOptions {
  response: Response;
  payload: EvalTokenPayload;
  body: ChatCompletionRequest;
  messagesJson: string;
  getPromptHash: () => Promise<string>;
  callId: string;
  startedAt: number;
  promptTokens: number;
  completionTokens: number;
  estimatedCost: number;
  costPer1kTokens: number;
  upstreamModel: string;
  aliasForAudit?: string;
  providerSlot: ProviderSlot;
  ttlSeconds: number;
  byok: boolean;
  reservedAt: number;
  requestSignal: AbortSignal;
  deps: LlmDeps;
}

/** 单行 SSE 缓冲上限（1 MiB），防止恶意/异常上游不输出换行导致内存持续增长。 */
const MAX_PENDING_SSE_CHARS = 1024 * 1024;

/** 从跨 chunk 的 SSE 文本中提取 OpenAI stream_options.include_usage 结尾块。 */
function extractStreamingUsage(text: string): StreamingUsageResult {
  const lines = text.split(/\r?\n/);
  const remainder = lines.pop() ?? "";
  let usage: UpstreamUsage | undefined;
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      const candidate = parsed.usage;
      if (candidate && typeof candidate === "object") {
        usage = candidate as UpstreamUsage;
      }
    } catch {
      // 非 JSON 的 SSE 注释/增量内容不影响继续转发；最终 usage 块必须可解析。
    }
  }
  return { remainder, ...(usage ? { usage } : {}) };
}

/** 构造透传响应头（移除不确定长度的 content-length 并写入 call id）。 */
function buildStreamingHeaders(
  upstreamHeaders: Headers,
  callId: string,
): Headers {
  const headers = new Headers(upstreamHeaders);
  headers.delete("content-length");
  headers.set("x-noj-call-id", callId);
  return headers;
}

/** 流结束时拿到可解析 usage 后的额度结算与审计写入。 */
async function settleAndRecordStreamUsage(
  options: StreamingResponseOptions,
  usage: UpstreamUsage,
): Promise<void> {
  const {
    response,
    payload,
    promptTokens,
    completionTokens,
    estimatedCost,
    costPer1kTokens,
    providerSlot,
    ttlSeconds,
    byok,
    reservedAt,
    deps,
  } = options;
  const billed = calcBilledUsage(usage, promptTokens, 0);
  inc("noj_llm_tokens_total", {}, billed.billedTotalTokens);
  await providerSlot.settle(billed.totalTokens).catch(() => undefined);
  const actualCost = estimateCost(billed.billedTotalTokens, costPer1kTokens);
  let settledStatus: string = response.ok ? "ok" : "error";
  let settledErrorCode: string | null = response.ok
    ? null
    : String(response.status);
  try {
    await settleUsage(deps.db, deps.redis, payload, {
      promptTokens,
      completionTokens,
      estimatedCost,
      actualPromptTokens: billed.promptTokens,
      actualCompletionTokens: billed.completionTokens,
      actualBilledTotalTokens: billed.billedTotalTokens,
      actualCost,
      ip: "unknown",
      ttlSeconds,
      sharedQuotas: !byok,
      reservedAt,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "limit_exceeded";
    if (msg === "limit_exceeded" || msg === "rate_limit_exceeded") {
      inc("noj_llm_quota_exhausted_total");
      settledStatus = "rejected";
      settledErrorCode = msg;
    } else {
      logger.warn("流式调用结算失败: {error}", { error: msg });
    }
  }
  const entry = await buildSettledUsageEntry(options, {
    status: settledStatus,
    errorCode: settledErrorCode,
    billed,
    actualCost,
  });
  await recordUsage(deps.db, entry).catch((error) => {
    logger.warn("流式调用审计写入失败: {error}", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/**
 * 转发 SSE 并把“流结束”作为记账完成边界。
 *
 * 上游响应已经建立后，客户端断开、上游读失败或没有最终 usage 都不能证明未计费，
 * 因而只记 error 审计，不自动重发上游。收到可解析的最终 usage 后按实际用量结算并写入审计。
 */
export async function createStreamingResponse(
  options: StreamingResponseOptions,
): Promise<Response> {
  const {
    response,
    callId,
    promptTokens,
    estimatedCost,
    requestSignal,
    deps,
  } = options;
  const decoder = new TextDecoder();
  let pendingText = "";
  let streamUsage: UpstreamUsage | undefined;
  let closed = false;
  let clientCancelled = false;
  let finalization: Promise<void> | null = null;

  const recordUnknownOutcome = async (errorCode: string): Promise<void> => {
    const billed = calcBilledUsage(undefined, promptTokens, 0);
    if (
      errorCode === "stream_body_missing" ||
      errorCode === "upstream_stream_error"
    ) {
      await options.providerSlot.release().catch(() => undefined);
    } else {
      await options.providerSlot.settle(billed.totalTokens).catch(
        () => undefined,
      );
    }
    const entry = await buildSettledUsageEntry(options, {
      status: "error",
      errorCode,
      billed,
      actualCost: estimatedCost,
    });
    await recordUsage(deps.db, entry).catch((error) => {
      logger.warn("流式 unknown 审计写入失败: {error}", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  const reader = response.body?.getReader();
  if (!reader) {
    // 已经拿到上游 HTTP 响应但没有可读 body，按无法证明实际用量写入错误审计，且绝不重发上游。
    await recordUnknownOutcome("stream_body_missing");
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: buildStreamingHeaders(response.headers, callId),
    });
  }

  const finalize = (
    usage: UpstreamUsage | undefined,
    unknownReason: string,
  ): Promise<void> => {
    if (finalization) return finalization;
    finalization = (async () => {
      if (!usage) {
        await recordUnknownOutcome(unknownReason);
        return;
      }
      await settleAndRecordStreamUsage(options, usage);
    })().catch((error) => {
      logger.warn("流式调用记账失败: {error}", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return finalization;
  };

  const onAbort = () => {
    clientCancelled = true;
    void reader.cancel("client_closed_stream").catch(() => undefined);
    // 若客户端在收到最终 usage / [DONE] 后立即关闭连接，已解析的 streamUsage 不应被丢弃。
    void finalize(streamUsage, "client_closed_stream").then(detachAbort);
  };
  const detachAbort = (): void => {
    requestSignal.removeEventListener("abort", onAbort);
  };
  if (requestSignal.aborted) onAbort();
  else requestSignal.addEventListener("abort", onAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;
      try {
        const result = await reader.read();
        if (result.done) {
          closed = true;
          pendingText += decoder.decode();
          const parsed = extractStreamingUsage(pendingText + "\n");
          if (parsed.usage) streamUsage = parsed.usage;
          await finalize(
            streamUsage,
            clientCancelled || requestSignal.aborted
              ? "client_closed_stream"
              : "stream_usage_unknown",
          );
          detachAbort();
          controller.close();
          return;
        }
        pendingText += decoder.decode(result.value, { stream: true });
        const parsed = extractStreamingUsage(pendingText);
        // 超长单行不可能包含合法 OpenAI usage JSON，截断清空以防 OOM。
        pendingText = parsed.remainder.length > MAX_PENDING_SSE_CHARS
          ? ""
          : parsed.remainder;
        if (parsed.usage) streamUsage = parsed.usage;
        controller.enqueue(result.value);
      } catch (error) {
        closed = true;
        await finalize(
          streamUsage,
          requestSignal.aborted
            ? "client_closed_stream"
            : "upstream_stream_error",
        );
        detachAbort();
        controller.error(error);
      }
    },
    async cancel(reason) {
      closed = true;
      clientCancelled = true;
      await reader.cancel(reason).catch(() => undefined);
      await finalize(streamUsage, "client_closed_stream");
      detachAbort();
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: buildStreamingHeaders(response.headers, callId),
  });
}
