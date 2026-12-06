const HOP_BY_HOP_HEADERS = new Set([
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
]);

/** 仅抽取 SSE 断连取消所需的最小节点事件接口，方便 Deno 单测直接覆盖。 */
export interface SseProxyEventLike {
  method: string;
  path: string;
  headers: Headers;
  node?: {
    req?: {
      once?(event: string, listener: () => void): void;
      removeListener?(event: string, listener: () => void): void;
    };
    res?: {
      once?(event: string, listener: () => void): void;
      removeListener?(event: string, listener: () => void): void;
    };
  };
}

/**
 * 判断是否为 SSE 流式请求：仅匹配 GET 请求（EventSource 规范），且路径以 /events 结尾
 * 或客户端显式要求 text/event-stream。
 *
 * 非 GET 请求（如符合 MCP Streamable HTTP 规范、携带
 * `Accept: application/json, text/event-stream` 的 `POST /api/v1/mcp`）
 * 必须走常规 `proxyRequest` 以完整透传请求体。
 */
export function isSseRequest(event: {
  method?: string;
  path: string;
  headers: Headers;
}): boolean {
  if ((event.method ?? 'GET').toUpperCase() !== 'GET') return false;
  if (event.path.endsWith('/events')) return true;
  const accept = event.headers.get('accept') ?? '';
  return accept.includes('text/event-stream');
}

/**
 * SSE 专用转发：直接返回 Web 标准的流式 Response。
 *
 * h3 的 proxyRequest/sendProxy 在 Deno 运行时下通过 event.node.res.write()
 * 转发流式响应，但 Deno 的 Node 兼容层不会在 handler 结束前真正 flush 响应头，
 * 导致 EventSource 一直等不到 open 事件而超时降级为轮询。
 * 这里改用 fetch + Response(body stream)，让 Nitro 按 Web Stream 方式透传 SSE，
 * 并把客户端断连信号透传到上游 fetch，避免浏览器关闭标签后泄漏上游 SSE 连接。
 */
export async function proxySseRequest(
  event: SseProxyEventLike,
  target: string,
  token: string | undefined,
  clientNetworkHeaders: Record<string, string>,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of event.headers.entries()) {
    const lower = name.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) || lower === 'host' ||
      lower === 'accept-encoding'
    ) {
      continue;
    }
    headers.set(name, value);
  }
  if (token) {
    headers.set('authorization', `Bearer ${token}`);
  }
  for (const [name, value] of Object.entries(clientNetworkHeaders)) {
    headers.set(name, value);
  }

  const controller = new AbortController();
  const onDisconnect = () => {
    controller.abort();
  };
  const cleanupListeners = () => {
    event.node?.res?.removeListener?.('close', onDisconnect);
    event.node?.req?.removeListener?.('aborted', onDisconnect);
  };
  // 注意：Node/Deno HTTP 兼容层在 GET 请求体读取完毕时就会触发 req 'close'（此时响应流仍在打开），
  // 因此不能监听 req 'close'；仅监听 res 'close'、req 'aborted' 与 Web ReadableStream cancel。
  event.node?.res?.once?.('close', onDisconnect);
  event.node?.req?.once?.('aborted', onDisconnect);

  let upstream: Response;
  try {
    upstream = await fetcher(target, {
      method: event.method,
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (err) {
    cleanupListeners();
    throw err;
  }

  const responseHeaders = new Headers();
  for (const [name, value] of upstream.headers.entries()) {
    const lower = name.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'content-length' ||
      lower === 'content-encoding'
    ) {
      continue;
    }
    responseHeaders.set(name, value);
  }

  if (!upstream.body) {
    cleanupListeners();
    return new Response(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  }

  const reader = upstream.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(streamController) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          cleanupListeners();
          streamController.close();
          return;
        }
        streamController.enqueue(value);
      } catch (err) {
        cleanupListeners();
        if (controller.signal.aborted) {
          streamController.close();
          return;
        }
        streamController.error(err);
      }
    },
    cancel(reason) {
      cleanupListeners();
      controller.abort();
      return reader.cancel(reason).catch(() => {});
    },
  });

  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}
