/**
 * 评测队列健康服务单元测试（方案 Y：PostgreSQL `judge_task_leases` 队列深度 + Redis 健康探针）。
 */
import { assertEquals, assertExists } from "jsr:@std/assert@^1";
import { eq } from "drizzle-orm";
import {
  connectRedis,
  resetRedisForTest,
} from "../../../../shared/mq/connection.ts";
import { getDb } from "../../../../shared/db/connection.ts";
import { judgeTaskLeases } from "../../../../shared/db/schema.ts";
import { DEFAULT_DOMAIN_ID } from "../../../../shared/workspace/types.ts";
import { getQueueHealth } from "../../index.ts";

resetRedisForTest();
await connectRedis();

Deno.test({
  name: "queue health: getQueueHealth 返回完整结构",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const health = await getQueueHealth();
    assertExists(health.judge);
    assertExists(health.result);
    assertEquals(typeof health.redis_ok, "boolean");
    assertEquals(health.redis_ok, true);

    for (const entry of [health.judge, health.result]) {
      assertEquals(typeof entry.queue_length, "number");
      assertEquals(typeof entry.processing_length, "number");
      assertEquals(typeof entry.dead_length, "number");
      assertEquals(entry.queue_length >= 0, true);
      assertEquals(entry.processing_length >= 0, true);
      assertEquals(entry.dead_length >= 0, true);
    }
  },
});

Deno.test({
  name: "queue health: 主队列存在待领取租约时长度 > 0",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const db = getDb();
    const leaseId = crypto.randomUUID();
    const before = await getQueueHealth();
    const beforeLen = before.judge.queue_length;

    await db.insert(judgeTaskLeases).values({
      id: leaseId,
      domain_id: DEFAULT_DOMAIN_ID,
      task_kind: "submission",
      submission_id: "queue-health-test",
      run_id: leaseId,
      user_id: "queue-health-user",
      resource_pool: "ai",
      required_images: [],
      requires_llm_network: false,
      priority_rank: 2,
      routing_mode: "platform_only",
      allow_global_external_nodes: false,
      status: "queued",
      task_payload: { submission_id: "queue-health-test" },
      created_at: new Date().toISOString(),
    });

    try {
      const after = await getQueueHealth();
      assertEquals(after.judge.queue_length, beforeLen + 1);
    } finally {
      await db.delete(judgeTaskLeases).where(eq(judgeTaskLeases.id, leaseId));
    }
  },
});
