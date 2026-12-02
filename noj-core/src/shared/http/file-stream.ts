/**
 * multipart 大文件流工具。
 *
 * 将 busboy 的 Node Readable 文件流立即落盘到临时文件，并返回一个从该临时文件
 * 读取的 Web ReadableStream。
 *
 * 这样无论 `problem_id` 字段在文件之前还是之后到达，busboy 都不会因文件流未被消费
 * 而暂停（文件数据被立即写入磁盘），从根本上避免大文件 multipart 死锁；同时内存占用
 * 保持 O(1)（只读临时文件分块）。
 *
 * 落盘阶段同步强制上限（`maxSizeBytes`）并追踪临时文件路径，取消或超限时立即关闭
 * 并删除临时文件，杜绝 `/tmp/*.zip` 泄露或磁盘打满；写入采用循环写全避免短写截断。
 */
import { BadRequestError } from "../base/errors.ts";

async function writeAll(file: Deno.FsFile, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = await file.write(data.subarray(offset));
    if (written <= 0) {
      throw new Error("临时文件写入失败（0 字节）");
    }
    offset += written;
  }
}

export function createFileStream(
  file: import("node:stream").Readable,
  maxSizeBytes?: number,
): ReadableStream<Uint8Array> {
  let createdTmpPath = "";
  let cancelled = false;
  let cleanedUp = false;

  const removeTempFile = () => {
    if (cleanedUp || !createdTmpPath) return;
    cleanedUp = true;
    const pathToRemove = createdTmpPath;
    void Deno.remove(pathToRemove).catch(() => {});
  };

  const spoolPromise = (async () => {
    const tmpPath = await Deno.makeTempFile({ suffix: ".zip" });
    createdTmpPath = tmpPath;
    if (cancelled) {
      removeTempFile();
      throw new Error("上传流已取消");
    }
    const out = await Deno.open(tmpPath, {
      write: true,
      create: true,
      truncate: true,
    });
    let total = 0;
    try {
      for await (const chunk of file) {
        if (cancelled) {
          throw new Error("上传流已取消");
        }
        const bytes = chunk as Uint8Array;
        total += bytes.byteLength;
        if (maxSizeBytes !== undefined && total > maxSizeBytes) {
          file.destroy();
          throw new BadRequestError(`文件超过大小限制（${maxSizeBytes} 字节）`);
        }
        await writeAll(out, bytes);
      }
      if (cancelled) {
        throw new Error("上传流已取消");
      }
    } catch (err) {
      try {
        out.close();
      } catch {
        // ignore close failure
      }
      removeTempFile();
      throw err;
    }
    out.close();
    return tmpPath;
  })();
  // 防止流未消费就被取消或超限时触发 unhandled rejection
  spoolPromise.catch(() => {});

  let handle: Deno.FsFile | null = null;
  let tmpPath = "";
  const closeHandle = () => {
    if (handle) {
      try {
        handle.close();
      } catch {
        // ignore
      }
      handle = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!handle) {
          tmpPath = await spoolPromise;
          if (cancelled) {
            removeTempFile();
            controller.close();
            return;
          }
          handle = await Deno.open(tmpPath, { read: true });
        }
        const buf = new Uint8Array(64 * 1024);
        const n = await handle.read(buf);
        if (n === null) {
          controller.close();
          closeHandle();
          removeTempFile();
        } else {
          controller.enqueue(buf.subarray(0, n));
        }
      } catch (err) {
        controller.error(err);
        closeHandle();
        removeTempFile();
      }
    },
    cancel() {
      cancelled = true;
      closeHandle();
      file.destroy();
      void spoolPromise.then(() => removeTempFile(), () => removeTempFile());
      removeTempFile();
    },
  });
}
