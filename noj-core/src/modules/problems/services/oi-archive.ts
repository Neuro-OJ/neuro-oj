import { BadRequestError } from "../../../shared/base/errors.ts";
import type { ParsedProblemBundle } from "./bundle-parser.ts";

const DEFAULT_MAX_ARCHIVE_WORKERS = 2;
let activeArchiveWorkers = 0;
const archiveWorkerWaiters: Array<() => void> = [];

function maxArchiveWorkers(): number {
  const raw = Number(Deno.env.get("OI_ARCHIVE_WORKER_CONCURRENCY"));
  if (Number.isFinite(raw) && raw >= 1) return Math.min(Math.floor(raw), 8);
  return DEFAULT_MAX_ARCHIVE_WORKERS;
}

async function acquireArchiveWorkerSlot(): Promise<void> {
  if (activeArchiveWorkers < maxArchiveWorkers()) {
    activeArchiveWorkers += 1;
    return;
  }
  await new Promise<void>((resolve) => archiveWorkerWaiters.push(resolve));
  activeArchiveWorkers += 1;
}

function releaseArchiveWorkerSlot(): void {
  activeArchiveWorkers = Math.max(0, activeArchiveWorkers - 1);
  const next = archiveWorkerWaiters.shift();
  if (next) next();
}

function collectInputTransferables(data: unknown): Transferable[] {
  const out = new Set<ArrayBuffer>();
  if (data instanceof Uint8Array) {
    if (
      data.buffer instanceof ArrayBuffer &&
      data.byteOffset === 0 &&
      data.byteLength === data.buffer.byteLength
    ) {
      out.add(data.buffer);
    }
  } else if (data && typeof data === "object") {
    for (const item of Object.values(data as Record<string, unknown>)) {
      if (
        item instanceof Uint8Array &&
        item.buffer instanceof ArrayBuffer &&
        item.byteOffset === 0 &&
        item.byteLength === item.buffer.byteLength
      ) {
        out.add(item.buffer);
      }
    }
  }
  return Array.from(out);
}

export interface OiArchiveOptions {
  /** 为 true 时把输入 Uint8Array 的底层 ArrayBuffer 转移给 Worker（调用方之后不得再读取该缓冲区）。 */
  transfer?: boolean;
}

/** 每次操作拥有自己的 Worker（受并发槽位限流）；结束或异常后立即回收，不维护长驻缓存。 */
async function processArchive<T>(
  operation: string,
  data: unknown,
  options?: OiArchiveOptions,
): Promise<T> {
  await acquireArchiveWorkerSlot();
  let worker: Worker | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const activeWorker = new Worker(
      new URL("./oi-archive-worker.ts", import.meta.url).href,
      { type: "module" },
    );
    worker = activeWorker;
    return await new Promise<T>((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new BadRequestError("题包处理超时，请减少数据量后重试")),
        120_000,
      );
      activeWorker.onmessage = (event) => {
        if (event.data.ok) resolve(event.data.result);
        else reject(new BadRequestError(event.data.error));
      };
      activeWorker.onerror = (event) => {
        event.preventDefault();
        reject(new Error(`题包 Worker 失败：${event.message}`));
      };
      const transferables = options?.transfer
        ? collectInputTransferables(data)
        : [];
      activeWorker.postMessage({ operation, data }, transferables);
    });
  } finally {
    clearTimeout(timeout);
    worker?.terminate();
    releaseArchiveWorkerSlot();
  }
}

/** 已发布旧题包的安全解压，不阻塞 HTTP 主线程。 */
export function readOiArchive(
  data: Uint8Array,
  options?: OiArchiveOptions,
): Promise<Record<string, Uint8Array>> {
  return processArchive("read", data, options);
}

/** 导入预览也在独立 Worker 内完成路径、大小及 manifest 校验。 */
export function parseOiArchive(
  data: Uint8Array,
  options?: OiArchiveOptions,
): Promise<ParsedProblemBundle> {
  return processArchive("parse", data, options);
}

/** 低压缩等级用于派生评测包，内容不变，CPU 开销更低。 */
export function buildOiArchive(
  data: Record<string, Uint8Array>,
  options?: OiArchiveOptions,
): Promise<Uint8Array> {
  return processArchive("zip", data, options);
}

/** 剥离题包元数据并在独立 Worker 内重打包，避免阻塞 HTTP 主线程。 */
export function stripBundleArchive(
  data: Uint8Array,
  options?: OiArchiveOptions,
): Promise<Uint8Array> {
  return processArchive("strip", data, options);
}
