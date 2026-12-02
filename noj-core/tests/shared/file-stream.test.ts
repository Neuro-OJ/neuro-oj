import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { Readable } from "node:stream";
import { createFileStream } from "../../src/shared/http/file-stream.ts";
import { BadRequestError } from "../../src/shared/base/errors.ts";

async function listDirEntries(dir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    names.push(entry.name);
  }
  return names;
}

async function waitForEmptyDir(
  dir: string,
  timeoutMs = 2000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = await listDirEntries(dir);
    if (entries.length === 0) return entries;
    await new Promise((r) => setTimeout(r, 20));
  }
  return await listDirEntries(dir);
}

async function withIsolatedTmpDir(
  fn: (tmpDir: string) => Promise<void>,
): Promise<void> {
  const tmpDir = await Deno.makeTempDir({ prefix: "noj-file-stream-test-" });
  const prevTmp = Deno.env.get("TMPDIR");
  Deno.env.set("TMPDIR", tmpDir);
  try {
    await fn(tmpDir);
  } finally {
    if (prevTmp === undefined) Deno.env.delete("TMPDIR");
    else Deno.env.set("TMPDIR", prevTmp);
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

Deno.test("file-stream: 正常流式读取完整字节并在 EOF 后清理临时文件", async () => {
  await withIsolatedTmpDir(async (tmpDir) => {
    const payload = new Uint8Array(128 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    const readable = Readable.from([
      payload.subarray(0, 40 * 1024),
      payload.subarray(40 * 1024, 90 * 1024),
      payload.subarray(90 * 1024),
    ]);

    const stream = createFileStream(readable, 256 * 1024);
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      combined.set(c, offset);
      offset += c.byteLength;
    }
    assertEquals(combined, payload);
    assertEquals(await waitForEmptyDir(tmpDir), []);
  });
});

Deno.test("file-stream: 超过 maxSizeBytes 抛 BadRequestError 并清理临时文件", async () => {
  await withIsolatedTmpDir(async (tmpDir) => {
    const readable = Readable.from([
      new Uint8Array(600),
      new Uint8Array(600),
    ]);
    const stream = createFileStream(readable, 1024);
    const reader = stream.getReader();

    await assertRejects(
      async () => {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      },
      BadRequestError,
      "超过大小限制",
    );
    assertEquals(await waitForEmptyDir(tmpDir), []);
  });
});

Deno.test("file-stream: 未调用 pull 前取消上传流仍清理临时文件", async () => {
  await withIsolatedTmpDir(async (tmpDir) => {
    const readable = Readable.from([new Uint8Array(4096)]);
    const stream = createFileStream(readable, 64 * 1024);
    // 等待 spool 完成落盘后再取消（模拟缺必填字段时 parseArtifactMultipart 直接 cancel）
    await new Promise((r) => setTimeout(r, 50));
    await stream.cancel();
    assertEquals(await waitForEmptyDir(tmpDir), []);
  });
});
