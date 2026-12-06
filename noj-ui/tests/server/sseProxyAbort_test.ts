/// <reference lib="deno.ns" />
// deno-lint-ignore no-import-prefix -- jsr: 前缀由 deno.lock 固定版本
import { assert, assertEquals } from 'jsr:@std/assert@^1';
import { isSseRequest, proxySseRequest, type SseProxyEventLike } from '../../server/utils/sse-proxy.ts';
import { extractFencedLanguages, normalizeCodeLanguage } from '../../utils/markdown-render.ts';

function createNodeEmitter() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    once(event: string, listener: () => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    removeListener(event: string, listener: () => void) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of [...set]) {
        set.delete(fn);
        fn();
      }
    },
    count(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

Deno.test('SSE 代理：客户端断开连接时立即中止上游 fetch 并清理监听', async () => {
  const resEmitter = createNodeEmitter();
  const reqEmitter = createNodeEmitter();
  let capturedSignal: AbortSignal | undefined;
  let capturedRedirect: RequestRedirect | undefined;
  let capturedAuth: string | null = null;

  const event: SseProxyEventLike = {
    method: 'GET',
    path: '/api/v1/submissions/sub-1/events',
    headers: new Headers({ accept: 'text/event-stream', host: 'evil.local' }),
    node: { req: reqEmitter, res: resEmitter },
  };

  const upstreamBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: ok\n\n'));
    },
  });

  const response = await proxySseRequest(
    event,
    'http://core:8000/api/v1/submissions/sub-1/events',
    'secret-jwt',
    { 'x-forwarded-for': '203.0.113.10' },
    ((_input: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      capturedRedirect = init?.redirect;
      capturedAuth = new Headers(init?.headers).get('authorization');
      return Promise.resolve(
        new Response(upstreamBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    }) as typeof fetch,
  );

  assertEquals(capturedRedirect, 'manual');
  assertEquals(capturedAuth, 'Bearer secret-jwt');
  assert(capturedSignal, '必须向上游 fetch 透传 AbortSignal');
  assertEquals(capturedSignal.aborted, false);
  assertEquals(resEmitter.count('close'), 1);
  assertEquals(reqEmitter.count('aborted'), 1);
  assertEquals(reqEmitter.count('close'), 0);

  // GET 请求体完成时触发 req close 不得误中止健康的 SSE 上游连接
  reqEmitter.emit('close');
  assertEquals(capturedSignal.aborted, false);

  // 客户端断连触发 res close -> 上游 AbortSignal 立即置为 aborted
  resEmitter.emit('close');
  assertEquals(capturedSignal.aborted, true);

  await response.body?.cancel();
  assertEquals(resEmitter.count('close'), 0);
  assertEquals(reqEmitter.count('aborted'), 0);
});

Deno.test('SSE 代理：isSseRequest 仅匹配 GET，放行携带 text/event-stream 的 MCP POST 保留请求体', () => {
  assertEquals(
    isSseRequest({
      method: 'GET',
      path: '/api/v1/notifications/events',
      headers: new Headers(),
    }),
    true,
  );
  assertEquals(
    isSseRequest({
      method: 'GET',
      path: '/api/v1/mcp',
      headers: new Headers({ accept: 'text/event-stream' }),
    }),
    true,
  );
  assertEquals(
    isSseRequest({
      method: 'POST',
      path: '/api/v1/mcp',
      headers: new Headers({ accept: 'application/json, text/event-stream' }),
    }),
    false,
  );
  assertEquals(
    isSseRequest({
      method: 'POST',
      path: '/api/v1/notifications/events',
      headers: new Headers({ accept: 'text/event-stream' }),
    }),
    false,
  );
});

Deno.test('SSE 代理：req aborted 时中止上游 fetch 并清理监听', async () => {
  const resEmitter = createNodeEmitter();
  const reqEmitter = createNodeEmitter();
  let capturedSignal: AbortSignal | undefined;

  const event: SseProxyEventLike = {
    method: 'GET',
    path: '/api/v1/domains/main/queue/events',
    headers: new Headers({ accept: 'text/event-stream' }),
    node: { req: reqEmitter, res: resEmitter },
  };

  const upstreamBody = new ReadableStream<Uint8Array>({
    start() {},
  });

  const response = await proxySseRequest(
    event,
    'http://core:8000/api/v1/domains/main/queue/events',
    undefined,
    {},
    ((_input: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return Promise.resolve(
        new Response(upstreamBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    }) as typeof fetch,
  );

  assertEquals(capturedSignal?.aborted, false);
  reqEmitter.emit('aborted');
  assertEquals(capturedSignal?.aborted, true);

  await response.body?.cancel();
  assertEquals(resEmitter.count('close'), 0);
  assertEquals(reqEmitter.count('aborted'), 0);
});

Deno.test('SSE 代理：下游流 cancel 时中止上游并释放上游 reader', async () => {
  const resEmitter = createNodeEmitter();
  let capturedSignal: AbortSignal | undefined;
  let upstreamCancelled = false;

  const event: SseProxyEventLike = {
    method: 'GET',
    path: '/api/v1/notifications/events',
    headers: new Headers({ accept: 'text/event-stream' }),
    node: { res: resEmitter },
  };

  const upstreamBody = new ReadableStream<Uint8Array>({
    cancel() {
      upstreamCancelled = true;
    },
  });

  const response = await proxySseRequest(
    event,
    'http://core:8000/api/v1/notifications/events',
    undefined,
    {},
    ((_input: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return Promise.resolve(
        new Response(upstreamBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    }) as typeof fetch,
  );

  await response.body?.cancel('client-gone');
  assertEquals(capturedSignal?.aborted, true);
  assertEquals(upstreamCancelled, true);
  assertEquals(resEmitter.count('close'), 0);
});

Deno.test('Markdown 围栏语言提取与别名归一化准确去重', () => {
  assertEquals(normalizeCodeLanguage('py'), 'python');
  assertEquals(normalizeCodeLanguage('C++'), 'cpp');
  assertEquals(normalizeCodeLanguage('yml'), 'yaml');
  assertEquals(extractFencedLanguages('纯文本无代码块'), []);
  assertEquals(
    extractFencedLanguages([
      '```py',
      'print(1)',
      '```',
      '~~~C++',
      'int main() {}',
      '~~~',
      '```python',
      'x = 2',
      '```',
    ].join('\n')),
    ['python', 'cpp'],
  );
});
