import type { Db } from "./db.ts";
import type { QuotaRow } from "./limits.ts";

/** 单行政策的固定主键。 */
export const INSTANCE_POLICY_ID = "instance";

export interface DomainQuotaCaps {
  day: QuotaRow;
  month: QuotaRow;
}

/** 实例政策快照（含乐观锁 revision）。 */
export interface InstancePolicy {
  readonly revision: number;
  readonly day: QuotaRow;
  readonly month: QuotaRow;
  readonly updated_at: string;
}

/** 政策写入输入；所有上限可空表示"不额外限制"。 */
export interface PolicyCapsInput {
  readonly day: QuotaRow;
  readonly month: QuotaRow;
}

/** 稳定错误码。 */
export const POLICY_ERRORS = {
  revisionConflict: "POLICY_REVISION_CONFLICT",
  invalidCaps: "INVALID_POLICY_CAPS",
} as const;

/** 默认空政策（无额外限制）。 */
export function emptyPolicyCaps(): PolicyCapsInput {
  return {
    day: { max_calls: null, max_tokens: null, max_cost: null },
    month: { max_calls: null, max_tokens: null, max_cost: null },
  };
}

/** 校验上限值：必须是 null 或非负安全整数。 */
export function validateCaps(input: unknown): PolicyCapsInput {
  const windows = ["day", "month"] as const;
  const fields = ["max_calls", "max_tokens", "max_cost"] as const;
  if (typeof input !== "object" || input === null) {
    throw new Error(POLICY_ERRORS.invalidCaps);
  }
  const record = input as Record<string, unknown>;
  const out: Record<string, QuotaRow> = {};
  for (const window of windows) {
    const raw = record[window];
    if (typeof raw !== "object" || raw === null) {
      throw new Error(POLICY_ERRORS.invalidCaps);
    }
    const row = raw as Record<string, unknown>;
    const value: Record<string, number | null> = {};
    for (const field of fields) {
      const candidate = row[field];
      if (candidate === undefined || candidate === null) {
        value[field] = null;
        continue;
      }
      if (
        typeof candidate !== "number" || !Number.isSafeInteger(candidate) ||
        candidate < 0
      ) {
        throw new Error(POLICY_ERRORS.invalidCaps);
      }
      value[field] = candidate;
    }
    out[window] = value as unknown as QuotaRow;
  }
  return { day: out.day, month: out.month };
}

interface PolicyDbRow {
  revision: number;
  day_max_calls: number | null;
  day_max_tokens: number | null;
  day_max_cost: number | null;
  month_max_calls: number | null;
  month_max_tokens: number | null;
  month_max_cost: number | null;
  updated_at: string;
}

function rowToPolicy(row: PolicyDbRow): InstancePolicy {
  return {
    revision: row.revision,
    day: {
      max_calls: row.day_max_calls,
      max_tokens: row.day_max_tokens,
      max_cost: row.day_max_cost,
    },
    month: {
      max_calls: row.month_max_calls,
      max_tokens: row.month_max_tokens,
      max_cost: row.month_max_cost,
    },
    updated_at: row.updated_at,
  };
}

/** 读取当前实例政策；行不存在时返回空政策（revision 0），不隐式写入。 */
export async function readCurrentPolicy(db: Db): Promise<InstancePolicy> {
  const rows = await db<PolicyDbRow[]>`
    SELECT revision, day_max_calls, day_max_tokens, day_max_cost,
           month_max_calls, month_max_tokens, month_max_cost, updated_at
    FROM llm_policy WHERE id = ${INSTANCE_POLICY_ID}
  `;
  if (rows.length === 0) {
    return {
      revision: 0,
      ...emptyPolicyCaps(),
      updated_at: new Date(0).toISOString(),
    };
  }
  return rowToPolicy(rows[0]!);
}

/**
 * 原子更新实例政策（PostgreSQL 乐观 revision CAS，无 advisory lock）。
 */
export async function updatePolicy(
  db: Db,
  expectedRevision: number,
  caps: PolicyCapsInput,
): Promise<
  { ok: true; policy: InstancePolicy } | { ok: false; revision: number }
> {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new Error("invalid_expected_revision");
  }
  const now = new Date().toISOString();
  if (expectedRevision === 0) {
    await db`
      INSERT INTO llm_policy (id, revision, updated_at)
      VALUES (${INSTANCE_POLICY_ID}, 0, ${now})
      ON CONFLICT (id) DO NOTHING
    `;
  }
  const rows = await db<PolicyDbRow[]>`
    UPDATE llm_policy SET
      revision = revision + 1,
      day_max_calls = ${caps.day.max_calls},
      day_max_tokens = ${caps.day.max_tokens},
      day_max_cost = ${caps.day.max_cost},
      month_max_calls = ${caps.month.max_calls},
      month_max_tokens = ${caps.month.max_tokens},
      month_max_cost = ${caps.month.max_cost},
      updated_at = ${now}
    WHERE id = ${INSTANCE_POLICY_ID} AND revision = ${expectedRevision}
    RETURNING revision, day_max_calls, day_max_tokens, day_max_cost,
              month_max_calls, month_max_tokens, month_max_cost, updated_at
  `;
  if (rows.length === 0) {
    const current = await readCurrentPolicy(db);
    return { ok: false, revision: current.revision };
  }
  return { ok: true, policy: rowToPolicy(rows[0]!) };
}

/**
 * 读取实例政策上限（Gateway 本地 `llm_policy` 单行）。
 *
 * 行不存在时返回空政策，表示"不额外限制"。
 */
export async function loadCurrentQuotaCaps(db: Db): Promise<DomainQuotaCaps> {
  const policy = await readCurrentPolicy(db);
  return { day: policy.day, month: policy.month };
}

/** null 不能解除另一层数值限制。 */
export function capDomainQuota(
  quota: QuotaRow | null,
  cap?: QuotaRow,
): QuotaRow | null {
  if (!cap) return quota;
  const min = (local: number | null | undefined, upper: number | null) =>
    local == null ? upper : upper === null ? local : Math.min(local, upper);
  return {
    max_calls: min(quota?.max_calls, cap.max_calls),
    max_tokens: min(quota?.max_tokens, cap.max_tokens),
    max_cost: min(quota?.max_cost, cap.max_cost),
  };
}
