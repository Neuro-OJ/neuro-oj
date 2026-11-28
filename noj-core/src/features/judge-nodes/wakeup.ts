/**
 * 长轮询唤醒器：进程内事件 + 可选 Redis Pub/Sub 跨副本广播。
 *
 * Redis 不可用时自动退化为纯进程内唤醒 + 短超时轮询，不影响评测可用性。
 */
import { getRedis } from "../../shared/mq/connection.ts";

const WAKEUP_CHANNEL = "noj:judge-agent:wakeup";
const listeners = new Set<() => void>();

/** 通知正在 `/poll` 长轮询中的评测机有新任务可领取。 */
export async function notifyJudgeTaskAvailable(
  domainId: string,
  pool: string,
): Promise<void> {
  // 1. 立即唤醒同进程所有等待中的 poll 请求
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
  // 2. 尝试通过 Redis Pub/Sub 通知其他副本（best-effort）
  try {
    const redis = getRedis();
    if (redis.status === "ready") {
      await redis.publish(WAKEUP_CHANNEL, `${domainId}:${pool}`);
    }
  } catch {
    // Redis 抖动时忽略，长轮询超时会自动重试
  }
}

/**
 * 等待新任务唤醒或超时（毫秒）。返回 `true` 表示被新任务唤醒，`false` 表示超时或中止。
 */
export function waitForJudgeTaskWakeup(
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (woken: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      listeners.delete(onWake);
      signal?.removeEventListener("abort", onAbort);
      resolve(woken);
    };
    const onWake = () => finish(true);
    const onAbort = () => finish(false);
    listeners.add(onWake);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish(false), Math.max(100, timeoutMs));
  });
}
