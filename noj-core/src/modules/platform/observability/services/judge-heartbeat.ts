/**
 * Judge TTL 心跳协议与聚合（core 侧，方案 Y）。
 *
 * 评测节点每 ~10s 向 `/api/v1/judge-agent/heartbeat` 上报状态，core 写入
 * Redis 缓存键 `noj:judge_node:hb:<node_id>`（TTL 60s）；此处通过 SCAN 聚合。
 */

import { getRedis } from "../../../../shared/mq/connection.ts";
import type { ObservabilityRegistry } from "../../../../shared/observability/contracts.ts";
import type { JudgeSnapshot } from "../types.ts";

const JUDGE_HEARTBEAT_PREFIX = "noj:judge_node:hb:";

interface JudgeHeartbeat {
  judge_version?: string;
  active_tasks?: number;
  max_concurrent?: number;
  max_concurrent_tasks?: number;
  completed_tasks_total?: number;
  failed_tasks_total?: number;
  result_push_failures_total?: number;
  orphan_containers?: number;
  cache_items?: number;
  cache_bytes?: number;
  work_dir_bytes?: number;
  updated_at_ms?: number;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/** 空心跳快照；Redis 不可用或没有 worker 在线时作为降级值。 */
export function emptyJudgeSnapshot(): JudgeSnapshot {
  return {
    required: Deno.env.get("NOJ_ENV") === "production" &&
      Deno.env.get("JUDGE_ENABLED") !== "false",
    workers: 0,
    active_tasks: 0,
    max_concurrent_tasks: 0,
    completed_tasks_total: 0,
    failed_tasks_total: 0,
    result_push_failures_total: 0,
    orphan_containers: 0,
    cache_items: 0,
    cache_bytes: 0,
    work_dir_bytes: 0,
    last_seen_at: null,
  };
}

/** 单个 Judge Worker 的心跳报告（逐节点展示用的最小投影）。 */
export interface JudgeNodeReport {
  /** 节点 ID，来自 Redis key 的 `noj:judge_node:hb:<node_id>` 后缀。 */
  instance_id: string;
  /** Judge Worker 版本号。 */
  judge_version?: string;
  /** 当前活跃任务数。 */
  active_tasks: number;
  /** 最大并发任务数。 */
  max_concurrent_tasks: number;
  /** 心跳写入时间（毫秒时间戳）。 */
  updated_at_ms?: number;
}

/**
 * 逐节点读取 Judge Worker 心跳报告（不聚合）。
 *
 * 仅由组合根（app.ts）注入给排空状态服务——system 域不得直接 import
 * observability 域（域边界门禁）。
 */
function batchGet(
  redis: ReturnType<typeof getRedis>,
  keys: readonly string[],
): Promise<(string | null)[]> {
  if (keys.length === 0) return Promise.resolve([]);
  if (typeof redis.mget === "function") {
    return redis.mget(...keys);
  }
  return Promise.all(keys.map((key) => redis.get(key)));
}

export async function readJudgeNodeReports(
  redis: ReturnType<typeof getRedis>,
): Promise<JudgeNodeReport[]> {
  const reports: JudgeNodeReport[] = [];
  let cursor = "0";
  let scanned = 0;
  do {
    const [nextCursor, keys] = await redis.scan(
      cursor,
      "MATCH",
      `${JUDGE_HEARTBEAT_PREFIX}*`,
      "COUNT",
      100,
    );
    cursor = nextCursor;
    const batchKeys = keys.slice(0, Math.max(0, 1000 - scanned));
    scanned += batchKeys.length;
    if (batchKeys.length === 0) break;
    const raws = await batchGet(redis, batchKeys);
    for (let i = 0; i < batchKeys.length; i++) {
      const key = batchKeys[i]!;
      const raw = raws[i];
      if (!raw) continue;
      try {
        const hb = JSON.parse(raw) as JudgeHeartbeat;
        reports.push({
          instance_id: key.slice(JUDGE_HEARTBEAT_PREFIX.length),
          ...(typeof hb.judge_version === "string" && hb.judge_version
            ? { judge_version: hb.judge_version }
            : {}),
          active_tasks: numberOrZero(hb.active_tasks),
          max_concurrent_tasks: numberOrZero(
            hb.max_concurrent ?? hb.max_concurrent_tasks,
          ),
          ...(typeof hb.updated_at_ms === "number"
            ? { updated_at_ms: hb.updated_at_ms }
            : {}),
        });
      } catch {
        // malformed 心跳忽略
      }
    }
    if (scanned >= 1000) break;
  } while (cursor !== "0");
  return reports.sort((a, b) => a.instance_id.localeCompare(b.instance_id));
}

export async function readJudgeHeartbeats(
  redis: ReturnType<typeof getRedis>,
): Promise<JudgeSnapshot> {
  const aggregate = emptyJudgeSnapshot();
  let cursor = "0";
  let scanned = 0;
  do {
    const [nextCursor, keys] = await redis.scan(
      cursor,
      "MATCH",
      `${JUDGE_HEARTBEAT_PREFIX}*`,
      "COUNT",
      100,
    );
    cursor = nextCursor;
    const batchKeys = keys.slice(0, Math.max(0, 1000 - scanned));
    scanned += batchKeys.length;
    if (batchKeys.length === 0) break;
    const raws = await batchGet(redis, batchKeys);
    for (const raw of raws) {
      if (!raw) continue;
      try {
        const hb = JSON.parse(raw) as JudgeHeartbeat;
        aggregate.workers += 1;
        aggregate.active_tasks += numberOrZero(hb.active_tasks);
        aggregate.max_concurrent_tasks += numberOrZero(
          hb.max_concurrent ?? hb.max_concurrent_tasks,
        );
        aggregate.completed_tasks_total += numberOrZero(
          hb.completed_tasks_total,
        );
        aggregate.failed_tasks_total += numberOrZero(hb.failed_tasks_total);
        aggregate.result_push_failures_total += numberOrZero(
          hb.result_push_failures_total,
        );
        aggregate.orphan_containers += numberOrZero(hb.orphan_containers);
        aggregate.cache_items += numberOrZero(hb.cache_items);
        aggregate.cache_bytes += numberOrZero(hb.cache_bytes);
        aggregate.work_dir_bytes += numberOrZero(hb.work_dir_bytes);
        if (
          hb.updated_at_ms &&
          (!aggregate.last_seen_at ||
            hb.updated_at_ms > Date.parse(aggregate.last_seen_at))
        ) {
          aggregate.last_seen_at = new Date(hb.updated_at_ms).toISOString();
        }
      } catch {
        // malformed 心跳忽略
      }
    }
    if (scanned >= 1000) break;
  } while (cursor !== "0");
  return aggregate;
}

/**
 * 注册 Judge 心跳 snapshot provider。
 */
export function registerJudgeHeartbeatProvider(
  registry: ObservabilityRegistry,
): void {
  registry.registerSnapshotProvider({
    name: "judge.heartbeat",
    timeoutMs: 500,
    collect: async () => {
      const redis = getRedis();
      if (redis.status !== "ready") {
        return { judge: emptyJudgeSnapshot() };
      }
      return { judge: await readJudgeHeartbeats(redis) };
    },
  });
}
