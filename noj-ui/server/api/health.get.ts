/**
 * 轻量容器存活探针端点。
 *
 * 供 Docker HEALTHCHECK（每 30s）探测进程存活，避免访问 `/` 触发 302 跳转
 * 与完整的 SSR + BFF 并发扇出，降低空载时的 V8 堆抖动与上游压力。
 */
export default defineEventHandler(() => ({ status: 'ok' }));
