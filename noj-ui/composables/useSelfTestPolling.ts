/**
 * 单个自测的实时状态轮询 composable
 *
 * 与 useSubmissionPolling 类似，但走 /api/v1/self-tests/:id，
 * 状态为 pending / judging / finished / error。
 */
import type { SelfTestStatus } from '~/utils/generated/core-domain-contracts';
import { extractApiError } from '~/utils/server/apiError';

export type { SelfTestStatus };

export interface PolledSelfTest {
  progress?: {
    phase: string;
    active_cases: { case_id: string; subtask_id: string }[];
    completed_cases: Record<string, unknown>[];
    total_cases: number;
  } | null;
  id: string;
  status: SelfTestStatus;
  result_status: string | null;
  score: number;
  language: string;
  created_at: string;
  time_ms?: number | null;
  memory_kb?: number | null;
  output?: string | null;
  details?: Record<string, unknown> | null;
}

const TERMINAL_STATUSES: SelfTestStatus[] = ['finished', 'error', 'cancelled'];
const POLL_INTERVAL_MS = 1500;

export function useSelfTestPolling(selfTestIdRef: Ref<string | null>) {
  const { api } = useApi();
  const selfTest = ref<PolledSelfTest | null>(null);
  const isPolling = ref(false);
  const error = ref<string | null>(null);

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;

  function clearTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function stop() {
    clearTimer();
    isPolling.value = false;
  }

  async function fetchOnce() {
    const id = selfTestIdRef.value;
    if (!id || inFlight) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    inFlight = true;
    try {
      const res = await api.get<{ data: PolledSelfTest }>(
        `/api/v1/self-tests/${id}`,
        { silent: true },
      );
      selfTest.value = res.data;
      error.value = null;
      if (TERMINAL_STATUSES.includes(res.data.status)) {
        stop();
      }
    } catch (e) {
      error.value = extractApiError(e).message;
      // 避免无限 spinner：轮询出错时停止，错误信息由页面展示
      stop();
    } finally {
      inFlight = false;
    }
  }

  function scheduleTimer() {
    clearTimer();
    if (!isPolling.value) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    timer = setInterval(() => {
      void fetchOnce();
    }, POLL_INTERVAL_MS);
  }

  function onVisibilityChange() {
    if (typeof document === 'undefined' || !isPolling.value) return;
    if (document.hidden) {
      clearTimer();
    } else {
      void fetchOnce();
      scheduleTimer();
    }
  }

  function start(id: string) {
    stop();
    selfTest.value = null;
    error.value = null;
    isPolling.value = true;
    selfTestIdRef.value = id;
    void fetchOnce();
    scheduleTimer();
  }

  if (import.meta.client && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  onUnmounted(() => {
    if (import.meta.client && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    stop();
  });

  return {
    selfTest,
    isPolling,
    error,
    start,
    stop,
  };
}
