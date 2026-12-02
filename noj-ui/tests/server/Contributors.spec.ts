import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('server/api/contributors.get.ts 并发合并与缓存头', () => {
  const headers = new Map<string, string>();
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    headers.clear();
    vi.stubGlobal('defineEventHandler', (fn: unknown) => fn);
    vi.stubGlobal('setHeader', (_event: unknown, name: string, value: string) => {
      headers.set(name.toLowerCase(), value);
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it('冷缓存下并发请求合并为单次 GitHub fetch，并设置 Cache-Control', async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify([
          { login: 'alice', avatar_url: 'https://example.com/a.png', contributions: 10 },
          { login: 'dependabot[bot]', avatar_url: 'https://example.com/b.png', contributions: 99 },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const handler = (await import('~/server/api/contributors.get')).default as (event: unknown) => Promise<{
      data: Array<{ login: string }>;
    }>;

    const results = await Promise.all([handler({}), handler({}), handler({})]);
    expect(calls).toBe(1);
    expect(results.every((r) => r.data.length === 1 && r.data[0]?.login === 'alice')).toBe(true);
    expect(headers.get('cache-control')).toBe('public, max-age=3600');
  });
});
