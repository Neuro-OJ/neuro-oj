// 队列健康度：从 PostgreSQL `judge_task_leases` 聚合各池深度，并探测 Redis 状态。
import { getRedis } from "../../../../shared/mq/connection.ts";
import { readLeasePoolHealth } from "../../../../features/judge-nodes/index.ts";
import { getLogger } from "@logtape/logtape";
import type { QueueHealthResponse } from "../../types/queue.ts";

const logger = getLogger(["noj", "submission"]);

/**
 * 获取评测租约队列与基础设施的健康状态（管理端/运维用）。
 */
export async function getQueueHealth(): Promise<QueueHealthResponse> {
  const redis = getRedis();
  let redisOk = false;
  try {
    if (redis.status !== "ready") {
      await redis.connect();
    }
    await redis.ping();
    redisOk = true;
  } catch {
    redisOk = false;
  }

  let judge = { queue_length: -1, processing_length: -1, dead_length: -1 };
  let pools = {
    "oi-native": { queue_length: -1, processing_length: -1, dead_length: -1 },
    ai: { queue_length: -1, processing_length: -1, dead_length: -1 },
  };
  try {
    const leaseHealth = await readLeasePoolHealth();
    judge = leaseHealth.judge;
    pools = leaseHealth.pools;
  } catch (err) {
    logger.warn("读取评测租约队列健康状态失败", { err });
  }

  return {
    judge,
    // 方案 Y：评测结果直接经 HTTP POST 回传落库，无独立结果积压队列
    result: { queue_length: 0, processing_length: 0, dead_length: 0 },
    pools,
    redis_ok: redisOk,
  };
}
