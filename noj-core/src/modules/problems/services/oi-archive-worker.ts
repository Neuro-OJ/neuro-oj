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
    if (
      result instanceof Uint8Array &&
      result.buffer instanceof ArrayBuffer &&
      result.byteOffset === 0 &&
      result.byteLength === result.buffer.byteLength
    ) {
      workerScope.postMessage({ ok: true, result }, [result.buffer]);
    } else {
      workerScope.postMessage({ ok: true, result });
    }
  } catch (error) {
    workerScope.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : "题包处理失败",
    });
  }
};
