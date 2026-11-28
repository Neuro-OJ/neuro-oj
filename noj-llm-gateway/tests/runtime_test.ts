/** Gateway 后台任务、真实 socket 排空与资源依赖测试。 */
import { assertEquals, assertFalse, assertRejects } from "jsr:@std/assert@^1";
import type { Db } from "../src/db.ts";
import { startUsageRetention } from "../src/usage.ts";
import type { RedisClient } from "../src/redis.ts";
import { assertGatewayDependencies } from "../src/runtime.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => resolve = res);
  return { promise, resolve };
}

Deno.test("usage retention: stop 后 done 等待在途清理完成", async () => {
  const inFlight = deferred<unknown[]>();
  let dbCalled = false;
  const db = (() => {
    dbCalled = true;
    return inFlight.promise;
  }) as unknown as Db;
  const redis = {
    setNx: () => Promise.resolve(true),
  } as unknown as RedisClient;

  const task = startUsageRetention(db, redis, 90);
  await Promise.resolve();
  assertEquals(dbCalled, true);
  let done = false;
  task.done.then(() => done = true);
  task.stop();
  await Promise.resolve();
  assertEquals(done, false);

  inFlight.resolve([]);
  await task.done;
  assertEquals(done, true);
});

Deno.test("Gateway HTTP: shutdown 停止新连接并排空真实流式 response body", async () => {
  const bodyReleased = deferred<void>();
  const server = Deno.serve({ port: 0 }, () => {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("prefix"));
          bodyReleased.promise.then(() => {
            controller.enqueue(new TextEncoder().encode("suffix"));
            controller.close();
          });
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const port = (server.addr as Deno.NetAddr).port;
  const url = `http://127.0.0.1:${port}/stream`;
  let shutdown: Promise<void> | undefined;
  try {
    const response = await fetch(url);
    const reader = response.body!.getReader();
    const first = await reader.read();
    assertEquals(new TextDecoder().decode(first.value), "prefix");

    let shutdownFinished = false;
    shutdown = server.shutdown().then(() => {
      shutdownFinished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assertFalse(shutdownFinished);

    // shutdown 已停止监听，新连接不会等到旧 stream 排空后才被接受。
    await assertRejects(
      () => fetch(url, { signal: AbortSignal.timeout(500) }),
      Error,
    );

    bodyReleased.resolve();
    await shutdown;
    shutdown = undefined;
    const second = await reader.read();
    assertEquals(new TextDecoder().decode(second.value), "suffix");
    assertEquals((await reader.read()).done, true);
  } finally {
    bodyReleased.resolve();
    if (shutdown) await shutdown.catch(() => {});
    else await server.shutdown().catch(() => {});
  }
});

Deno.test("Gateway 依赖检查：DB/Redis 任一不可用时失败而不是继续监听", async () => {
  const db = (() => Promise.reject(new Error("db refused"))) as unknown as Db;
  const redis = {
    ping: () => Promise.reject(new Error("redis refused")),
  } as unknown as RedisClient;
  await assertRejects(
    () => assertGatewayDependencies(db, redis),
    AggregateError,
    "必需依赖检查失败",
  );
});
