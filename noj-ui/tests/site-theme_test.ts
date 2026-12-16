// deno-lint-ignore no-import-prefix -- 复用仓库既有断言依赖，不引入新版本。
import { assert, assertEquals } from 'jsr:@std/assert@^1';
import { DEFAULT_SITE_THEME, normalizeSiteTheme, SITE_THEMES } from '../utils/site-theme.ts';

Deno.test('site-theme：已知主题原样返回', () => {
  for (const theme of SITE_THEMES) assertEquals(normalizeSiteTheme(theme), theme);
});

Deno.test('site-theme：未知或非字符串值回退默认暗色', () => {
  assertEquals(DEFAULT_SITE_THEME, 'dark');
  for (const value of [undefined, null, '', 'modern', 'DARK', 1, {}]) {
    assertEquals(normalizeSiteTheme(value), 'dark');
  }
});

function hexLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const channels = [0, 2, 4].map((i) => {
    const c = parseInt(clean.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function contrastRatio(fg: string, bg: string): number {
  const a = hexLuminance(fg);
  const b = hexLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

Deno.test('site-theme：浅色模式全部文字与状态 token 满足 WCAG AA (≥ 4.5:1)', async () => {
  const appVue = await Deno.readTextFile(new URL('../app.vue', import.meta.url));
  const css = await Deno.readTextFile(new URL('../assets/css/main.css', import.meta.url));
  const lightBlock = appVue.match(
    /html\[data-theme="light"\],\s*\.editor-light\s*\{([^}]+)\}/,
  );
  assert(lightBlock, 'app.vue 缺少 html[data-theme="light"] 区块');

  const tokens = new Map<string, string>();
  for (const match of lightBlock[1]!.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\b/g)) {
    tokens.set(match[1]!, match[2]!);
  }

  const surfaces = ['--c-bg-panel', '--c-bg-page', '--c-bg-sunken'];
  const fgTokens = [
    '--c-text',
    '--c-text-secondary',
    '--c-text-muted',
    '--c-primary',
    '--c-primary-text',
    '--c-signal',
    '--c-signal-deep',
    '--c-success-text',
    '--c-info-text',
    '--c-warning-text',
    '--c-error-text',
    '--c-verdict-accepted',
    '--c-verdict-partial',
    '--c-verdict-wrong',
    '--c-verdict-limit',
    '--c-verdict-judging',
    '--c-verdict-pending',
    '--c-diff-easy',
    '--c-diff-medium',
    '--c-diff-hard',
  ];

  for (const surface of surfaces) {
    const bg = tokens.get(surface);
    assert(bg, `缺少浅色背景 token ${surface}`);
    for (const fgToken of fgTokens) {
      const fg = tokens.get(fgToken);
      assert(fg, `缺少浅色前景 token ${fgToken}`);
      const ratio = contrastRatio(fg, bg);
      assert(
        ratio >= 4.5,
        `浅色模式 ${fgToken} (${fg}) 在 ${surface} (${bg}) 上对比度为 ${ratio.toFixed(2)}:1，低于 4.5:1`,
      );
    }
  }

  // Nuxt UI 语义状态色必须映射到主题变量，避免浅色下回退到默认 500 档（如 yellow-500）
  for (
    const mapping of [
      '--ui-primary: var(--c-primary)',
      '--ui-success: var(--c-success-text)',
      '--ui-info: var(--c-info-text)',
      '--ui-warning: var(--c-warning-text)',
      '--ui-error: var(--c-error-text)',
    ]
  ) {
    assert(css.includes(mapping), `main.css 缺少 Nuxt UI 映射：${mapping}`);
  }
});
