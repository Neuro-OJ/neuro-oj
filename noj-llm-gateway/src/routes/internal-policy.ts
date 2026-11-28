/**
 * Gateway 实例政策内部路由。
 *
 * 挂载在内部管理路由下（`createInternalRouter`），沿用服务间 Bearer Token 鉴权。
 *
 * - `GET /internal/policy`：当前政策 + revision
 * - `PUT /internal/policy`：乐观 revision CAS 更新政策；兼容 `If-Match` 与
 *   `X-Noj-Expected-Revision`，接受并忽略可选的 `Idempotency-Key` /
 *   `X-Noj-Operation-Id` / `operation_id`。
 */
import { Hono } from "hono";
import type { Db } from "../db.ts";
import {
  POLICY_ERRORS,
  type PolicyCapsInput,
  readCurrentPolicy,
  updatePolicy,
  validateCaps,
} from "../quota-policy.ts";

export interface InternalPolicyDeps {
  db: Db;
}

/** 创建政策路由；调用方负责挂载与鉴权中间件。 */
export function createInternalPolicyRouter(deps: InternalPolicyDeps): Hono {
  const app = new Hono();

  app.get("/internal/policy", async (c) => {
    const policy = await readCurrentPolicy(deps.db);
    c.header("Cache-Control", "no-store");
    return c.json({
      data: {
        revision: policy.revision,
        day: policy.day,
        month: policy.month,
        updated_at: policy.updated_at,
      },
    });
  });

  app.put("/internal/policy", async (c) => {
    const rawHeader = c.req.header("If-Match") ??
      c.req.header("X-Noj-Expected-Revision");
    if (rawHeader === undefined) {
      return c.json({ error: "expected_revision_required" }, 428);
    }
    const rawRevision = rawHeader.replace(/^"|"$/g, "");
    const expectedRevision = Number(rawRevision);
    if (
      !/^\d+$/.test(rawRevision) || !Number.isSafeInteger(expectedRevision)
    ) {
      return c.json({ error: "invalid_expected_revision" }, 400);
    }

    // 接受并忽略可选幂等头（Idempotency-Key / X-Noj-Operation-Id）与 body.operation_id。
    let caps: PolicyCapsInput;
    try {
      caps = validateCaps(await c.req.json());
    } catch {
      return c.json({ error: POLICY_ERRORS.invalidCaps }, 400);
    }

    const result = await updatePolicy(deps.db, expectedRevision, caps);
    if (!result.ok) {
      return c.json({
        error: POLICY_ERRORS.revisionConflict,
        revision: result.revision,
      }, 409);
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      data: {
        ...result.policy,
        status: "applied",
      },
    });
  });

  return app;
}
