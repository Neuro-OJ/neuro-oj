/**
 * `/v1/chat/completions` 准入与路由解析：
 * eval_token 鉴权/吊销校验、多来源 IP 监控、模型别名解析、Provider 凭据与 SSRF 校验。
 */
import type { Context } from "hono";
import { type EvalTokenPayload, verifyEvalToken } from "../crypto.ts";
import { evalTokenIpSetKey } from "../limits.ts";
import { logger } from "../logger.ts";
import { inc } from "../metrics.ts";
import { getProviderSecret } from "../providers.ts";
import type { RedisClient } from "../redis.ts";
import {
  assertEvalTokenActive,
  EvalTokenAdmissionError,
} from "../revocation.ts";
import {
  type PublicResolution,
  resolvePublicUpstream,
  UPSTREAM_BLOCKED,
} from "../upstream-guard.ts";
import {
  byokProviderId,
  getUserProviderSecret,
  isByokProviderId,
  resolveByokUpstream,
} from "../user-providers.ts";
import {
  type ChatCompletionRequest,
  type LlmDeps,
  type ProviderSecretContext,
} from "./llm-audit.ts";

/** 准备阶段单步执行结果。 */
export type AdmissionStepResult<T> =
  | ({ ok: true } & T)
  | { ok: false; response: Response };

/** 监控同一 submission/attempt 是否从多个来源 IP 调用（只记告警不阻断）。 */
async function trackAttemptIpUsage(
  redis: RedisClient,
  payload: EvalTokenPayload,
  clientIp: string,
  ttlSeconds: number,
): Promise<void> {
  try {
    const ipKey = evalTokenIpSetKey(payload);
    let ipCount = 0;
    if (redis.trackAttemptIp) {
      ipCount = await redis.trackAttemptIp(ipKey, clientIp, ttlSeconds);
    } else {
      const added = await redis.sadd(ipKey, clientIp);
      if (added === 0) {
        ipCount = await redis.scard(ipKey);
      } else {
        await redis.expire(ipKey, ttlSeconds);
      }
    }
    if (ipCount > 1) {
      // 走结构化 logger 而非 console.warn：submission_id / client_ip
      // 由统一脱敏层处理（生产截断 *_id、隐藏 client_ip），
      // 手写模板字符串会绕过脱敏把明文 id 与 IP 写进日志文件。
      logger.warn(
        "eval_token 多来源 IP 调用: submission={submission_id} ip={client_ip} ips={ips}",
        {
          domain_id: payload.domain_id,
          submission_id: payload.submission_id,
          attempt_id: payload.attempt_id ?? null,
          problem_version_id: payload.problem_version_id ?? null,
          client_ip: clientIp,
          ips: ipCount,
        },
      );
    }
  } catch {
    // 监控失败不阻断 LLM 调用
  }
}

/** 校验 Bearer eval_token、吊销状态并记录多来源 IP 监控。 */
export async function admitEvalToken(
  c: Context,
  deps: LlmDeps,
): Promise<
  AdmissionStepResult<{
    payload: EvalTokenPayload;
    clientIp: string;
    ttlSeconds: number;
  }>
> {
  const auth = c.req.header("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) {
    return { ok: false, response: c.json({ error: "missing_token" }, 401) };
  }

  let payload: EvalTokenPayload;
  try {
    payload = await verifyEvalToken(token, deps.config.serviceToken);
  } catch {
    return { ok: false, response: c.json({ error: "invalid_token" }, 401) };
  }

  // 校验 eval_token 是否已被吊销（决策 7 · AR-08 · 单次生命周期绑定）。
  // 版本化后按**评测尝试**吊销：同一提交的重测不受旧尝试吊销影响；
  // 旧 core（token 无 attempt_id）继续读提交维度的旧键。
  try {
    await assertEvalTokenActive(deps.redis, payload);
  } catch (error) {
    if (!(error instanceof EvalTokenAdmissionError)) throw error;
    return {
      ok: false,
      response: c.json(
        { error: error.code },
        error.code === "revocations_unavailable" ? 503 : 401,
      ),
    };
  }

  const ttlSeconds = Math.max(60, Math.floor(payload.exp - payload.iat));
  // 评测容器在 noj-eval-net 内直连网关，绝不信任客户端可伪造的 X-Forwarded-For；
  // 仅取 Deno.serve 透传的内核对端 TCP 地址，缺失时（如单测）回退 "unknown"（由 ipRatePrefix 按 submission 隔离）。
  const remoteHost = (
    c.env as { remoteAddr?: { hostname?: unknown } } | undefined
  )?.remoteAddr?.hostname;
  const clientIp = typeof remoteHost === "string" && remoteHost.trim()
    ? remoteHost.trim()
    : "unknown";
  if (clientIp !== "unknown") {
    await trackAttemptIpUsage(deps.redis, payload, clientIp, ttlSeconds);
  }
  return { ok: true, payload, clientIp, ttlSeconds };
}

/** 解析请求 JSON 并验证模型白名单与别名映射。 */
export async function parseAndValidateRequest(
  c: Context,
  payload: EvalTokenPayload,
): Promise<
  AdmissionStepResult<{
    body: ChatCompletionRequest;
    model: string;
    upstreamModel: string;
    aliasForAudit?: string;
  }>
> {
  const body = await c.req.json<ChatCompletionRequest>().catch(() => null);
  if (!body || !Array.isArray(body.messages)) {
    return { ok: false, response: c.json({ error: "invalid_request" }, 400) };
  }
  const model = body.model ?? "";
  if (!payload.allowed_models.includes(model)) {
    return { ok: false, response: c.json({ error: "model_not_allowed" }, 403) };
  }
  // 模型别名：token 携带 model_map 时，评测代码请求里的 model 是别名，
  // 转发前改写为上游真实模型名；无 model_map 时行为不变。
  let upstreamModel = model;
  if (payload.model_map) {
    const mapped = Object.hasOwn(payload.model_map, model)
      ? payload.model_map[model]
      : undefined;
    if (typeof mapped !== "string" || !mapped) {
      return {
        ok: false,
        response: c.json({ error: "model_not_allowed" }, 403),
      };
    }
    upstreamModel = mapped;
  }
  const aliasForAudit = upstreamModel === model ? undefined : model;
  return {
    ok: true,
    body,
    model,
    upstreamModel,
    ...(aliasForAudit === undefined ? {} : { aliasForAudit }),
  };
}

/** 读取 BYOK 或域内 Provider 凭据并执行出站 SSRF 地址校验。 */
export async function resolveProviderAndUpstream(
  c: Context,
  deps: LlmDeps,
  payload: EvalTokenPayload,
): Promise<
  AdmissionStepResult<{
    byok: boolean;
    providerSecret: ProviderSecretContext;
    upstreamResolution: PublicResolution;
  }>
> {
  // 上游 Provider：平台/域 Provider，或 token 绑定的用户自带模型（BYOK）。
  // BYOK 的 provider_id 由 core 以 `byok:<user_id>` 签进 AEAD token，这里再核对
  // 与 token 内 user_id 一致，杜绝跨用户借用 Key。
  const byok = isByokProviderId(payload.provider_id);
  let providerSecret: ProviderSecretContext;
  try {
    if (byok) {
      if (payload.provider_id !== byokProviderId(payload.user_id)) {
        throw new Error("provider_not_found");
      }
      const secret = await getUserProviderSecret(
        deps.db,
        payload.user_id,
        deps.config.storeKey,
      );
      // 用户自付费：不计平台成本，不做平台 Provider 级 RPM/TPM 排队
      providerSecret = {
        provider: {
          base_url: secret.provider.base_url,
          enabled: secret.provider.enabled,
          cost_per_1k_tokens: 0,
        },
        apiKey: secret.apiKey,
      };
    } else {
      providerSecret = await getProviderSecret(
        deps.db,
        payload.provider_id,
        deps.config.storeKey,
        payload.domain_id,
      );
    }
  } catch {
    return {
      ok: false,
      response: c.json({ error: "provider_not_found" }, 400),
    };
  }
  if (!providerSecret.provider.enabled) {
    return { ok: false, response: c.json({ error: "provider_disabled" }, 403) };
  }

  // 出站目标校验（G-03）：调用前解析 DNS，目标落在内网即拒绝（白名单除外）。
  // 放在额度扣减之前，被拦截的调用不消耗配额。
  let upstreamResolution: PublicResolution;
  try {
    // 校验与连接绑定（审计 R1）：这里拿到**已验证地址**，下面用 fetchPinned
    // 把连接钉在这批地址上，避免校验后再次解析（DNS rebinding / TOCTOU）。
    // BYOK 走精确主机白名单，且永不放行内网地址。
    upstreamResolution = byok
      ? await resolveByokUpstream(
        providerSecret.provider.base_url,
        deps.config.byokAllowedHosts,
        deps.resolveDns,
      )
      : await resolvePublicUpstream(
        providerSecret.provider.base_url,
        deps.config.upstreamAllowedHosts,
        deps.resolveDns,
      );
  } catch {
    inc("noj_llm_provider_errors_total");
    logger.warn(
      "Provider 上游地址被出站校验拦截: provider={provider_id}",
      { provider_id: payload.provider_id },
    );
    return { ok: false, response: c.json({ error: UPSTREAM_BLOCKED }, 502) };
  }

  return { ok: true, byok, providerSecret, upstreamResolution };
}
