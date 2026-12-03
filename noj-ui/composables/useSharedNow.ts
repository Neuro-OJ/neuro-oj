import { getCurrentScope, onScopeDispose, type Ref, ref } from 'vue';

interface ClockBucket {
  now: Ref<number>;
  subscribers: number;
  timer: ReturnType<typeof setInterval> | null;
  intervalMs: number;
}

const buckets = new Map<number, ClockBucket>();
let visibilityListening = false;

function startBucket(bucket: ClockBucket) {
  if (bucket.timer || bucket.subscribers <= 0) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  bucket.now.value = Date.now();
  bucket.timer = setInterval(() => {
    bucket.now.value = Date.now();
  }, bucket.intervalMs);
}

function stopBucket(bucket: ClockBucket) {
  if (bucket.timer) {
    clearInterval(bucket.timer);
    bucket.timer = null;
  }
}

function onVisibilityChange() {
  if (typeof document === 'undefined') return;
  for (const bucket of buckets.values()) {
    if (document.hidden) stopBucket(bucket);
    else startBucket(bucket);
  }
}

function ensureVisibilityListener() {
  if (visibilityListening || typeof document === 'undefined') return;
  document.addEventListener('visibilitychange', onVisibilityChange);
  visibilityListening = true;
}

function maybeReleaseVisibilityListener() {
  if (!visibilityListening || buckets.size > 0 || typeof document === 'undefined') return;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  visibilityListening = false;
}

/**
 * 共享客户端时钟（按 intervalMs 引用计数复用单一定时器）。
 *
 * - SSR 阶段不启动定时器，仅返回初始时间戳；
 * - 客户端多个组件（如提交列表中的多条 LiveElapsed）共用同一个 setInterval，
 *   并在标签页隐藏（document.hidden）时自动暂停、恢复可见时立即同步；
 * - 组件/effectScope 销毁时自动减少引用，归零后清理定时器与事件监听。
 */
export function useSharedNow(intervalMs = 1000): Ref<number> {
  if (!import.meta.client) {
    return ref(Date.now());
  }

  let bucket = buckets.get(intervalMs);
  if (!bucket) {
    bucket = {
      now: ref(Date.now()),
      subscribers: 0,
      timer: null,
      intervalMs,
    };
    buckets.set(intervalMs, bucket);
  }

  bucket.subscribers++;
  ensureVisibilityListener();
  startBucket(bucket);

  const activeBucket = bucket;
  if (getCurrentScope()) {
    onScopeDispose(() => {
      activeBucket.subscribers--;
      if (activeBucket.subscribers <= 0) {
        stopBucket(activeBucket);
        buckets.delete(intervalMs);
        maybeReleaseVisibilityListener();
      }
    });
  }

  return activeBucket.now;
}
