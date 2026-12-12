/**
 * OpenAI 兼容代理端点。
 */
import { Hono } from "hono";
import { inc, observe } from "../metrics.ts";
import type { LlmDeps } from "./llm-audit.ts";
import { prepareLlmCall } from "./llm-request.ts";
import { createStreamingResponse } from "./llm-stream.ts";
import {
  forwardUpstreamRequest,
  handleNonStreamingResponse,
} from "./llm-upstream.ts";

export type { LlmDeps } from "./llm-audit.ts";
export { estimateCost, estimateTokens } from "./llm-audit.ts";
export {
  buildChatUrl,
  MAX_UPSTREAM_BODY_BYTES,
  readUpstreamBodyWithLimit,
} from "./llm-upstream.ts";

/** 创建 OpenAI 兼容代理路由：校验 eval_token → 限流 → 转发 → 真实用量结算/审计。 */
export function createLlmRouter(deps: LlmDeps): Hono {
  const app = new Hono();

  // 契约指标：请求计数与耗时覆盖所有进入 chat/completions 的调用（含鉴权失败）。
  app.use("/v1/chat/completions", async (_c, next) => {
    inc("noj_llm_requests_total");
    const startedAt = Date.now();
    try {
      await next();
    } finally {
      observe(
        "noj_llm_request_duration_seconds",
        Math.max(0, Date.now() - startedAt) / 1000,
      );
    }
  });

  app.post("/v1/chat/completions", async (c) => {
    const prepared = await prepareLlmCall(c, deps);
    if (!prepared.ok) return prepared.response;

    const { call } = prepared;
    const forwarded = await forwardUpstreamRequest(
      call,
      c.req.raw.signal,
      deps,
    );
    if (!forwarded.ok) return forwarded.response;

    if (call.body.stream === true && forwarded.response.ok) {
      return createStreamingResponse({
        response: forwarded.response,
        payload: call.payload,
        body: call.body,
        messagesJson: call.messagesJson,
        getPromptHash: call.getPromptHash,
        callId: call.callId,
        startedAt: call.startedAt,
        promptTokens: call.promptTokens,
        completionTokens: call.completionTokens,
        estimatedCost: call.estimatedCost,
        costPer1kTokens: call.providerSecret.provider.cost_per_1k_tokens,
        upstreamModel: call.upstreamModel,
        ...(call.aliasForAudit === undefined
          ? {}
          : { aliasForAudit: call.aliasForAudit }),
        providerSlot: call.providerSlot,
        ttlSeconds: call.ttlSeconds,
        byok: call.byok,
        reservedAt: call.reservedAt,
        requestSignal: c.req.raw.signal,
        deps,
      });
    }

    return handleNonStreamingResponse(c, call, forwarded.response, deps);
  });

  return app;
}
