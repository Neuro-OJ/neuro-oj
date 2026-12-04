/** 大题包的同步压缩/解压只在每次操作独立的 Worker 中执行。 */
import { zipSync } from "fflate";
import {
  parseBundleZip,
  readEvaluationEntries,
  stripMetadataEntries,
} from "./bundle-parser.ts";

type ArchiveRequest = { operation: "zip"; data: Record<string, Uint8Array> } | {
  operation: "read" | "parse" | "strip";
  data: Uint8Array;
};
const workerScope = self as unknown as {
  onmessage: ((event: { data: ArchiveRequest }) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};
/** 收集结果对象中的底层 ArrayBuffer 作为 Transferable，避免 Worker→主线程的二次大内存拷贝。 */
function collectTransferables(
  value: unknown,
  out = new Set<ArrayBuffer>(),
): Transferable[] {
  if (value instanceof Uint8Array) {
    if (value.buffer instanceof ArrayBuffer) out.add(value.buffer);
  } else if (Array.isArray(value)) {
    for (const item of value) collectTransferables(item, out);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectTransferables(item, out);
    }
  }
  return Array.from(out);
}

workerScope.onmessage = (event) => {
  try {
    const { operation, data } = event.data;
    const result = operation === "zip"
      ? zipSync(data, { level: 1 })
      : operation === "parse"
      ? parseBundleZip(data)
      : operation === "strip"
      ? stripMetadataEntries(data)
      : readEvaluationEntries(data);
    workerScope.postMessage({ ok: true, result }, collectTransferables(result));
  } catch (error) {
    workerScope.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : "题包处理失败",
    });
  }
};
