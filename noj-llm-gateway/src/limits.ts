/**
 * 限流/额度检查与计数。
 *
 * 使用 Redis Lua 脚本原子完成“检查 + 自增”，避免并发下超限。
 * 支持：
 * - 单次评测尝试 calls/tokens
 * - 使用域 / 域内用户 / 实例 / 域内题目 / 域内用户×题目的日/月 calls/tokens/cost
 * - 用户与 IP 的分钟速率窗口
 */
import type { Db } from "./db.ts";
import type { RedisClient } from "./redis.ts";
import type { EvalTokenPayload } from "./crypto.ts";
import {
  assertEvalTokenActive,
  EvalTokenAdmissionError,
  evalTokenRevokedKey,
  TOKEN_REVOCATIONS_READY_KEY,
} from "./revocation.ts";
export { evalTokenRevokedKey } from "./revocation.ts";
import { capDomainQuota, loadCurrentQuotaCaps } from "./quota-policy.ts";

/**
 * 单 token 预算/计数的作用域（版本化后按**评测尝试**隔离）。
 *
 * 协议 v3 强制携带 domain_id 与 attempt_id；重测拥有独立预算。
 */
export function evalTokenScope(
  payload: EvalTokenPayload,
): { kind: "attempt"; id: string } {
  return { kind: "attempt", id: payload.attempt_id };
}

/** 使用域与评测尝试维度额度计数键。 */
export function evalTokenCounterKey(
  payload: EvalTokenPayload,
  field: "calls" | "tokens" | "cost",
): string {
  return `llm:domain:${payload.domain_id}:attempt:${payload.attempt_id}:${field}`;
}

/** 每次评测尝试的多来源 IP 监控键。 */
export function evalTokenIpSetKey(payload: EvalTokenPayload): string {
  return `llm:attempt-ips:${payload.attempt_id}`;
}

export interface QuotaRow {
  max_calls: number | null;
  max_tokens: number | null;
  max_cost: number | null;
}

export interface CounterSpec {
  key: string;
  limit: number;
  inc: number;
  ttl: number;
}

const DEFAULT_DOMAIN_ID = "00000000-0000-4000-8000-000000000001";

interface QuotaTableRow extends QuotaRow {
  domain_id: string;
  scope_type: string;
  scope_id: string;
  window_type: string;
}

interface QuotaBundle {
  userDay: QuotaRow;
  userMonth: QuotaRow;
  globalDay: QuotaRow;
  globalMonth: QuotaRow;
  problemDay: QuotaRow;
  problemMonth: QuotaRow;
  userProblemDay: QuotaRow;
  userProblemMonth: QuotaRow;
  domainDay: QuotaRow;
  domainMonth: QuotaRow;
}

function minNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/**
 * 单次 SQL 批量读取全部 5 个作用域 × 2 个窗口（共 10 组）配额。
 *
 * **解析顺序**（无通配回退，评审 2026-09-25 明确）：
 * 1. `llm_quotas` 中 `(domain_id, scope_type, scope_id, window_type)` **精确匹配**的行
 *    （`domain` 作用域取 `min()` 聚合；其余取 `ORDER BY updated_at DESC, id DESC` 首行）；
 * 2. `fallbackQuota()`：env `NOJ_LLM_DEFAULT_<SCOPE>_<WINDOW>_<FIELD>` → 内置默认值
 *    （仅 `global` 或默认域回退，非默认域缺行视为 `{ null, null, null }`）。
 */
async function loadQuotaBundle(
  db: Db,
  domainId: string,
  userId: string,
  problemId: string,
): Promise<QuotaBundle> {
  const userProblemScopeId = `${userId}:${problemId}`;
  const rows = await db<QuotaTableRow[]>`
    SELECT domain_id, scope_type, scope_id, window_type, max_calls, max_tokens, max_cost
    FROM llm_quotas
    WHERE window_type IN ('day', 'month')
      AND (
        (domain_id = '' AND scope_type = 'global' AND scope_id = '')
        OR (domain_id = ${domainId} AND (
          (scope_type = 'domain' AND scope_id = '')
          OR (scope_type = 'user' AND scope_id = ${userId})
          OR (scope_type = 'problem' AND scope_id = ${problemId})
          OR (scope_type = 'user_problem' AND scope_id = ${userProblemScopeId})
        ))
      )
    ORDER BY updated_at DESC, id DESC
  `;

  const domainAgg: Record<"day" | "month", QuotaRow> = {
    day: { max_calls: null, max_tokens: null, max_cost: null },
    month: { max_calls: null, max_tokens: null, max_cost: null },
  };
  const exact = new Map<string, QuotaRow>();

  for (const row of rows) {
    const win = row.window_type;
    if (win !== "day" && win !== "month") continue;
    if (
      row.scope_type === "domain" && row.domain_id === domainId &&
      row.scope_id === ""
    ) {
      const agg = domainAgg[win];
      agg.max_calls = minNullable(agg.max_calls, row.max_calls);
      agg.max_tokens = minNullable(agg.max_tokens, row.max_tokens);
      agg.max_cost = minNullable(agg.max_cost, row.max_cost);
      continue;
    }
    const key = `${row.domain_id}\0${row.scope_type}\0${row.scope_id}\0${win}`;
    if (!exact.has(key)) {
      exact.set(key, {
        max_calls: row.max_calls,
        max_tokens: row.max_tokens,
        max_cost: row.max_cost,
      });
    }
  }

  const pick = (
    scopeType: Exclude<QuotaScope, "domain">,
    scopeId: string,
    windowType: "day" | "month",
  ): QuotaRow => {
    const expectedDomain = scopeType === "global" ? "" : domainId;
    const hit = exact.get(
      `${expectedDomain}\0${scopeType}\0${scopeId}\0${windowType}`,
    );
    if (hit) return hit;
    return scopeType === "global" || domainId === DEFAULT_DOMAIN_ID
      ? fallbackQuota(scopeType, windowType)
      : { max_calls: null, max_tokens: null, max_cost: null };
  };

  return {
    userDay: pick("user", userId, "day"),
    userMonth: pick("user", userId, "month"),
    globalDay: pick("global", "", "day"),
    globalMonth: pick("global", "", "month"),
    problemDay: pick("problem", problemId, "day"),
    problemMonth: pick("problem", problemId, "month"),
    userProblemDay: pick("user_problem", userProblemScopeId, "day"),
    userProblemMonth: pick("user_problem", userProblemScopeId, "month"),
    domainDay: domainAgg.day,
    domainMonth: domainAgg.month,
  };
}

/** 配额 env 名前缀（`NOJ_LLM_DEFAULT_<SCOPE>_<WINDOW>_<FIELD>`） */
export const QUOTA_ENV_PREFIX = "NOJ_LLM_DEFAULT_";

/** 配额窗口类型（与下方 defaults 表一致） */
export const QUOTA_WINDOWS = ["day", "month"] as const;
/** 通过环境变量暴露默认兜底的配额作用域类型 */
export const QUOTA_SCOPES = ["global", "user"] as const;
/** 配额作用域联合类型（含 DB 持久配额支持的 domain / problem / user_problem） */
export type QuotaScope =
  | typeof QUOTA_SCOPES[number]
  | "problem"
  | "user_problem"
  | "domain";
/** 通过环境变量暴露默认兜底的配额字段 */
export const QUOTA_FIELDS = ["CALLS", "TOKENS"] as const;

/**
 * 本模块实际读取的全部配额 env 名（2 scope × 2 window × 2 field = 8 个）。
 *
 * 显式枚举出来，供 `src/config-registry.ts` 的声明与测试比对，
 * 使「声明 ↔ 读取点」保持一致（issue #497）。
 */
export const QUOTA_ENV_KEYS: string[] = (() => {
  const keys: string[] = [];
  for (const scope of QUOTA_SCOPES) {
    for (const window of QUOTA_WINDOWS) {
      for (const field of QUOTA_FIELDS) {
        keys.push(
          `${QUOTA_ENV_PREFIX}${scope.toUpperCase()}_${window.toUpperCase()}_${field}`,
        );
      }
    }
  }
  return keys;
})();

/**
 * 无配额记录时的安全 fallback。
 *
 * 默认值与 noj-core 初始化种子一致；global 与 user 的 calls/tokens 可通过
 * 8 个 `NOJ_LLM_DEFAULT_{GLOBAL,USER}_{DAY,MONTH}_{CALLS,TOKENS}` 环境变量覆盖。
 * 缺失配额 MUST NOT 视为无限。
 */
export function fallbackQuota(
  scopeType: string,
  windowType: string,
): QuotaRow {
  if (scopeType === "domain") {
    return { max_calls: null, max_tokens: null, max_cost: null };
  }
  const defaults: Record<
    string,
    { max_calls: number; max_tokens: number; max_cost: number }
  > = {
    "global/day": { max_calls: 10000, max_tokens: 1_000_000, max_cost: 1000 },
    "global/month": {
      max_calls: 100_000,
      max_tokens: 10_000_000,
      max_cost: 10_000,
    },
    "user/day": { max_calls: 1000, max_tokens: 100_000, max_cost: 100 },
    "user/month": { max_calls: 10_000, max_tokens: 1_000_000, max_cost: 1000 },
    "problem/day": { max_calls: 5000, max_tokens: 500_000, max_cost: 500 },
    "problem/month": {
      max_calls: 50_000,
      max_tokens: 5_000_000,
      max_cost: 5000,
    },
    // F-06：单用户对单题的累计预算，防止一名选手反复提交打满**全选手共享**的
    // problem 日桶，把他人 LLM 题评测冻在 0 分（关门攻击）。
    "user_problem/day": {
      max_calls: 500,
      max_tokens: 50_000,
      max_cost: 50,
    },
    "user_problem/month": {
      max_calls: 5_000,
      max_tokens: 500_000,
      max_cost: 500,
    },
  };
  const d = defaults[`${scopeType}/${windowType}`] ?? {
    max_calls: 1000,
    max_tokens: 100_000,
    max_cost: 100,
  };

  if (scopeType !== "global" && scopeType !== "user") {
    return d;
  }

  const prefix =
    `${QUOTA_ENV_PREFIX}${scopeType.toUpperCase()}_${windowType.toUpperCase()}`;
  const num = (key: string, fallback: number): number => {
    const raw = Deno.env.get(key);
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  };

  return {
    max_calls: num(`${prefix}_CALLS`, d.max_calls),
    max_tokens: num(`${prefix}_TOKENS`, d.max_tokens),
    max_cost: d.max_cost,
  };
}

function dayKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function monthKey(date = new Date()): string {
  return date.toISOString().slice(0, 7);
}

function minuteKey(date = new Date()): string {
  return date.toISOString().slice(0, 16);
}

function dayEndMs(now: number): number {
  const d = new Date(now);
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
}

function monthEndMs(now: number): number {
  const date = new Date(now);
  const d = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
  );
  return d.getTime();
}

function scopePrefix(
  domainId: string,
  scopeType: QuotaScope,
  scopeId: string,
): string {
  if (scopeType === "global") return "llm:global";
  if (scopeType === "user_problem") {
    // scopeId 形如 `<userId>:<problemId>`；用单独前缀避免与 user/problem 冲突
    return `llm:domain:${domainId}:user_problem:${scopeId}`;
  }
  return `llm:domain:${domainId}:${scopeType}:${scopeId}`;
}

/**
 * IP 维度分钟限流的 key 前缀（F-10）。
 *
 * 有真实客户端 IP 时按 IP 分桶；缺失（Evaluator 容器内直连、无 XFF）时
 * **不再共用 `ip:unknown` 桶**——否则所有评测流量挤在同一个 60/min 桶里，
 * 少量高吞吐提交会让他人的 LLM 评测随机 429。改按 submission 隔离，
 * 使限流只约束单个评测任务自身。
 */
export function ipRatePrefix(ip: string, submissionId: string): string {
  const trimmed = ip.trim();
  return trimmed && trimmed !== "unknown"
    ? `llm:rate:ip:${trimmed}`
    : `llm:rate:sub:${submissionId}`;
}

/** 每次只构造指定窗口的计数器，避免日/月额度混用和重复扣算。 */
function scopeCounters(
  domainId: string,
  scopeType: QuotaScope,
  scopeId: string,
  window: typeof QUOTA_WINDOWS[number],
  quota: QuotaRow | null,
  tokens: number,
  cost: number,
  now: number,
  includeCalls = true,
): CounterSpec[] {
  const date = new Date(now);
  const windowKey = window === "day" ? dayKey(date) : monthKey(date);
  const prefix = `${
    scopePrefix(domainId, scopeType, scopeId)
  }:${window}:${windowKey}`;
  const effective = quota ?? fallbackQuota(scopeType, window);
  const maxCalls = effective.max_calls;
  const maxTokens = effective.max_tokens;
  const maxCost = effective.max_cost;
  const end = window === "day" ? dayEndMs(now) : monthEndMs(now);
  const ttl = Math.max(1, Math.ceil((end - now) / 1000));
  const out: CounterSpec[] = [];
  if (includeCalls) {
    out.push(
      {
        key: `${prefix}:calls`,
        limit: maxCalls ?? -1,
        inc: 1,
        ttl,
      },
    );
  }
  out.push(
    {
      key: `${prefix}:tokens`,
      limit: maxTokens ?? -1,
      inc: tokens,
      ttl,
    },
    {
      key: `${prefix}:cost`,
      limit: maxCost ?? -1,
      inc: cost,
      ttl,
    },
  );
  return out;
}

/** 配额拒绝的内部诊断；只保留维度与数值，不暴露 Redis 键或用户 ID。 */
export class QuotaLimitError extends Error {
  constructor(
    public readonly diagnostics: {
      scope: string;
      window: string;
      metric: string;
      current: number;
      requested: number;
      limit: number;
    },
  ) {
    super("limit_exceeded");
  }
}

function checkLimitResult(result: string, counters: CounterSpec[]): void {
  if (result === "ok") return;
  if (
    result === "token_revoked" || result === "invalid_token" ||
    result === "revocations_unavailable"
  ) {
    throw new EvalTokenAdmissionError(result);
  }
  if (result.startsWith("{")) {
    const detail = JSON.parse(result);
    const counter = counters[detail.counter - 1];
    if (counter && detail.code === "limit_exceeded") {
      const parts = counter.key.split(":");
      throw new QuotaLimitError({
        scope: parts[1] === "global"
          ? "global"
          : ["attempt", "sub"].includes(parts[3])
          ? "evaluation"
          : parts[3],
        window: parts.includes("day")
          ? "day"
          : parts.includes("month")
          ? "month"
          : "evaluation",
        metric: parts.at(-1)!,
        current: detail.current,
        requested: detail.requested,
        limit: detail.limit,
      });
    }
  }
  throw new Error(result);
}

const LIMIT_SCRIPT = `
local user_rate_limit = tonumber(ARGV[1])
local ip_rate_limit = tonumber(ARGV[2])
local rate_ttl = tonumber(ARGV[3])
local meta = cjson.decode(ARGV[4])
local limits = meta.limits
local incs = meta.incs
local ttls = meta.ttls
local count = #KEYS - (meta.auth and 2 or 0)
if meta.auth then
  local epoch = string.match(redis.call('INFO', 'server'), 'run_id:([%w]+)')
  if not epoch or redis.call('GET', KEYS[count + 2]) ~= epoch then return 'revocations_unavailable' end
  if redis.call('EXISTS', KEYS[count + 1]) == 1 then return 'token_revoked' end
  if tonumber(redis.call('TIME')[1]) >= meta.auth.exp then return 'invalid_token' end
end

local function bump(key, amount, ttl)
  local new = redis.call('INCRBY', key, amount)
  if new == amount then
    redis.call('EXPIRE', key, ttl)
  end
  return new
end

local r1 = bump(KEYS[1], 1, rate_ttl)
if r1 > user_rate_limit then
  return 'rate_limit_exceeded'
end
local r2 = bump(KEYS[2], 1, rate_ttl)
if r2 > ip_rate_limit then
  return 'rate_limit_exceeded'
end

for i = 3, count do
  local j = i - 2
  local limit = tonumber(limits[j])
  local inc = tonumber(incs[j])
  local cur = tonumber(redis.call('GET', KEYS[i]) or '0')
  if limit == 0 or (limit > 0 and cur + inc > limit) then
    return cjson.encode({code='limit_exceeded', counter=j, current=cur, requested=inc, limit=limit})
  end
end

for i = 3, count do
  local j = i - 2
  bump(KEYS[i], tonumber(incs[j]), tonumber(ttls[j]))
end

return 'ok'
`;

const SETTLE_SCRIPT = `
local meta = cjson.decode(ARGV[1])
local limits = meta.limits
local incs = meta.incs
local ttls = meta.ttls

for i = 1, #KEYS do
  local inc = tonumber(incs[i])
  local ttl = tonumber(ttls[i])
  local new = redis.call('INCRBY', KEYS[i], inc)
  if new < 0 then
    redis.call('SET', KEYS[i], '0', 'EX', ttl)
  elseif new == inc or redis.call('TTL', KEYS[i]) == -1 then
    redis.call('EXPIRE', KEYS[i], ttl)
  end
end

for i = 1, #KEYS do
  local limit = tonumber(limits[i])
  local cur = tonumber(redis.call('GET', KEYS[i]) or '0')
  if limit == 0 or (limit > 0 and cur > limit) then
    return cjson.encode({code='limit_exceeded', counter=i, current=cur, requested=tonumber(incs[i]), limit=limit})
  end
end

return 'ok'
`;

async function runLimitScript(
  redis: RedisClient,
  rateKeys: [string, string],
  counters: CounterSpec[],
  userRateLimit: number,
  ipRateLimit: number,
  rateTtl: number,
  payload?: EvalTokenPayload,
): Promise<string> {
  const keys = [
    rateKeys[0],
    rateKeys[1],
    ...counters.map((c) => c.key),
    ...(payload
      ? [evalTokenRevokedKey(payload), TOKEN_REVOCATIONS_READY_KEY]
      : []),
  ];
  const meta = {
    limits: counters.map((c) => c.limit),
    incs: counters.map((c) => c.inc),
    ttls: counters.map((c) => c.ttl),
    ...(payload ? { auth: { exp: payload.exp } } : {}),
  };
  const result = await redis.eval(LIMIT_SCRIPT, keys, [
    userRateLimit,
    ipRateLimit,
    rateTtl,
    JSON.stringify(meta),
  ]);
  return String(result ?? "ok");
}

async function runSettleScript(
  redis: RedisClient,
  counters: CounterSpec[],
): Promise<string> {
  const meta = {
    limits: counters.map((c) => c.limit),
    incs: counters.map((c) => c.inc),
    ttls: counters.map((c) => c.ttl),
  };
  const result = await redis.eval(
    SETTLE_SCRIPT,
    counters.map((c) => c.key),
    [JSON.stringify(meta)],
  );
  return String(result ?? "ok");
}

/**
 * 转发前原子检查并累加调用次数、估计 token/费用。
 * 任一限制超限时抛出错误；否则所有计数已原子自增。
 */
export async function enforceAndCount(
  db: Db,
  redis: RedisClient,
  payload: EvalTokenPayload,
  opts: {
    model: string;
    promptTokens: number;
    completionTokens: number;
    estimatedCost: number;
    ip: string;
    ttlSeconds: number;
    userRateLimitPerMinute: number;
    ipRateLimitPerMinute: number;
    callId?: string;
    /**
     * 是否计入域/用户/全局/题目共享额度（默认 true）。
     * 用户自带模型（BYOK）为 false：只保留单次评测预算与分钟限流。
     */
    sharedQuotas?: boolean;
    /** 预占时间戳（ms，缺省为当前时间；供跨日/跨月边界单测注入）。 */
    now?: number;
  },
): Promise<{ reservedAt: number }> {
  const now = opts.now ?? Date.now();
  const sharedQuotas = opts.sharedQuotas ?? true;
  const tokens = opts.promptTokens + opts.completionTokens;
  const cost = opts.estimatedCost;

  const userProblemScopeId = `${payload.user_id}:${payload.problem_id}`;
  /** 单次评测预算：始终生效（含 BYOK）。 */
  const attemptCounters: CounterSpec[] = [
    {
      key: evalTokenCounterKey(payload, "calls"),
      limit: payload.max_calls,
      inc: 1,
      ttl: opts.ttlSeconds,
    },
    {
      key: evalTokenCounterKey(payload, "tokens"),
      limit: payload.max_tokens,
      inc: tokens,
      ttl: opts.ttlSeconds,
    },
    {
      key: evalTokenCounterKey(payload, "cost"),
      limit: -1,
      inc: cost,
      ttl: opts.ttlSeconds,
    },
  ];

  let reservedCounters: CounterSpec[];
  if (sharedQuotas) {
    // 排队后在发起共享配额/政策查询的同时复核吊销状态，单轮并发减少 RTT。
    const [quotas, domainCaps] = await Promise.all([
      loadQuotaBundle(
        db,
        payload.domain_id,
        payload.user_id,
        payload.problem_id,
      ),
      loadCurrentQuotaCaps(db),
      ...(opts.callId ? [assertEvalTokenActive(redis, payload)] : []),
    ]);
    reservedCounters = [
      ...attemptCounters,
      ...scopeCounters(
        payload.domain_id,
        "domain",
        "",
        "day",
        capDomainQuota(quotas.domainDay, domainCaps.day),
        tokens,
        cost,
        now,
        true,
      ),
      ...scopeCounters(
        payload.domain_id,
        "domain",
        "",
        "month",
        capDomainQuota(quotas.domainMonth, domainCaps.month),
        tokens,
        cost,
        now,
        true,
      ),
      ...scopeCounters(
        payload.domain_id,
        "user",
        payload.user_id,
        "day",
        quotas.userDay,
        tokens,
        cost,
        now,
        true,
      ),
      ...scopeCounters(
        payload.domain_id,
        "user",
        payload.user_id,
        "month",
        quotas.userMonth,
        tokens,
        cost,
        now,
        true,
      ),
      ...scopeCounters(
        payload.domain_id,
        "global",
        "",
        "day",
        quotas.globalDay,
        tokens,
        cost,
        now,
        true,
      ),
      ...scopeCounters(
        payload.domain_id,
        "global",
        "",
        "month",
        quotas.globalMonth,
        tokens,
        cost,
        now,
        true,
      ),
      ...scopeCounters(
        payload.domain_id,
        "problem",
        payload.problem_id,
        "day",
        quotas.problemDay,
        tokens,
        cost,
        now,
        true,
      ),
      ...scopeCounters(
        payload.domain_id,
        "problem",
        payload.problem_id,
        "month",
        quotas.problemMonth,
        tokens,
        cost,
        now,
        true,
      ),
      // F-06：用户×题目组合维度，防止单用户打满共享 problem 桶
      ...scopeCounters(
        payload.domain_id,
        "user_problem",
        userProblemScopeId,
        "day",
        quotas.userProblemDay,
        tokens,
        cost,
        now,
        true,
      ),
      ...scopeCounters(
        payload.domain_id,
        "user_problem",
        userProblemScopeId,
        "month",
        quotas.userProblemMonth,
        tokens,
        cost,
        now,
        true,
      ),
    ];
  } else {
    // BYOK（sharedQuotas=false）只扣单次评测预算，跳过共享配额与实例政策 DB 查询。
    if (opts.callId) {
      await assertEvalTokenActive(redis, payload);
    }
    reservedCounters = attemptCounters;
  }
  const result = await runLimitScript(
    redis,
    [
      `llm:rate:domain:${payload.domain_id}:user:${payload.user_id}:${minuteKey()}`,
      // F-10：Evaluator 侧不经边缘代理、无 X-Forwarded-For 时，此前全部落到
      // 共享的 `ip:unknown` 桶（默认 60/min），少量高吞吐提交即可让他人 LLM
      // 评测随机 429。无真实 IP 时改用 submission 维度隔离，避免互相挤兑。
      `${ipRatePrefix(opts.ip, payload.submission_id)}:${minuteKey()}`,
    ],
    reservedCounters,
    opts.userRateLimitPerMinute,
    opts.ipRateLimitPerMinute,
    60,
    opts.callId ? payload : undefined,
  );
  checkLimitResult(result, reservedCounters);
  return { reservedAt: now };
}

/**
 * 上游返回后按真实 token/费用结算，并再次检查配额是否超限。
 * 如果超限抛出错误，调用方应记录 rejected 并返回 429。
 */
export async function settleUsage(
  db: Db,
  redis: RedisClient,
  payload: EvalTokenPayload,
  opts: {
    promptTokens: number;
    completionTokens: number;
    estimatedCost: number;
    actualPromptTokens: number;
    actualCompletionTokens: number;
    actualBilledTotalTokens: number;
    actualCost: number;
    ip: string;
    ttlSeconds: number;
    sharedQuotas?: boolean;
    /** 原始预占时间戳（ms），跨 UTC 零点/跨月时确保结算落回原始窗口。 */
    reservedAt?: number;
  },
): Promise<void> {
  const counters = await prepareSettlementCounters(db, payload, opts);
  const result = await runSettleScript(redis, counters);
  checkLimitResult(result, counters);
}

/** 固定窗口、额度及 delta。 */
export async function prepareSettlementCounters(
  db: Db,
  payload: EvalTokenPayload,
  opts: {
    promptTokens: number;
    completionTokens: number;
    estimatedCost: number;
    actualBilledTotalTokens: number;
    actualCost: number;
    ttlSeconds: number;
    sharedQuotas?: boolean;
    reservedAt?: number;
  },
): Promise<CounterSpec[]> {
  const now = opts.reservedAt ?? Date.now();
  const sharedQuotas = opts.sharedQuotas ?? true;
  const deltaTokens = opts.actualBilledTotalTokens -
    (opts.promptTokens + opts.completionTokens);
  const deltaCost = opts.actualCost - opts.estimatedCost;

  const attemptSettlementCounters: CounterSpec[] = [
    {
      key: evalTokenCounterKey(payload, "tokens"),
      limit: payload.max_tokens,
      inc: deltaTokens,
      ttl: opts.ttlSeconds,
    },
    {
      key: evalTokenCounterKey(payload, "cost"),
      limit: -1,
      inc: deltaCost,
      ttl: opts.ttlSeconds,
    },
  ];
  if (!sharedQuotas) return attemptSettlementCounters;

  const userProblemScopeId = `${payload.user_id}:${payload.problem_id}`;
  const [quotas, domainCaps] = await Promise.all([
    loadQuotaBundle(db, payload.domain_id, payload.user_id, payload.problem_id),
    loadCurrentQuotaCaps(db),
  ]);
  const counters: CounterSpec[] = [
    ...scopeCounters(
      payload.domain_id,
      "domain",
      "",
      "day",
      capDomainQuota(quotas.domainDay, domainCaps.day),
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    ...scopeCounters(
      payload.domain_id,
      "domain",
      "",
      "month",
      capDomainQuota(quotas.domainMonth, domainCaps.month),
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    ...attemptSettlementCounters,
    ...scopeCounters(
      payload.domain_id,
      "user",
      payload.user_id,
      "day",
      quotas.userDay,
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    ...scopeCounters(
      payload.domain_id,
      "user",
      payload.user_id,
      "month",
      quotas.userMonth,
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    ...scopeCounters(
      payload.domain_id,
      "global",
      "",
      "day",
      quotas.globalDay,
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    ...scopeCounters(
      payload.domain_id,
      "global",
      "",
      "month",
      quotas.globalMonth,
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    ...scopeCounters(
      payload.domain_id,
      "problem",
      payload.problem_id,
      "day",
      quotas.problemDay,
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    ...scopeCounters(
      payload.domain_id,
      "problem",
      payload.problem_id,
      "month",
      quotas.problemMonth,
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    // F-06：用户×题目组合维度结算
    ...scopeCounters(
      payload.domain_id,
      "user_problem",
      userProblemScopeId,
      "day",
      quotas.userProblemDay,
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
    ...scopeCounters(
      payload.domain_id,
      "user_problem",
      userProblemScopeId,
      "month",
      quotas.userProblemMonth,
      deltaTokens,
      deltaCost,
      now,
      false,
    ),
  ];

  return counters;
}
