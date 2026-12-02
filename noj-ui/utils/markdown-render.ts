/**
 * Markdown 渲染器服务端同步钩子注册中心（纯 TS，无第三方运行时依赖）。
 *
 * 与 `utils/sanitize.ts` 的 `registerServerSanitizer` 同构：
 * - 服务端（SSR）通过 `server/plugins/markdown-renderers.ts` 在 Nitro 启动时同步注册
 *   KaTeX 与 highlight.js，首屏 HTML 同步产出完整公式与语法高亮，零闪烁；
 * - 客户端（浏览器）不静态引入 KaTeX 与 24 种语言文法，改由 `MarkdownRenderer.vue`
 *   按正文实际出现的 `$` 公式和围栏代码块语言动态 `import()`。
 */

export type KatexRenderFn = (math: string, options: { displayMode: boolean; throwOnError: boolean }) => string;
export type CodeHighlightFn = (code: string, lang: string) => string | null;

let serverKatex: KatexRenderFn | null = null;
let serverHighlighter: CodeHighlightFn | null = null;

/** 注册服务端同步 KaTeX 渲染器（仅由 Nitro 启动插件调用）。 */
export function registerServerKatex(fn: KatexRenderFn): void {
  serverKatex = fn;
}

/** 注册服务端同步代码高亮器（仅由 Nitro 启动插件调用）。 */
export function registerServerHighlighter(fn: CodeHighlightFn): void {
  serverHighlighter = fn;
}

export function getServerKatex(): KatexRenderFn | null {
  return serverKatex;
}

export function getServerHighlighter(): CodeHighlightFn | null {
  return serverHighlighter;
}

/** 将常见代码块语言别名归一化到按需注册的规范名。 */
export const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  sh: 'bash',
  zsh: 'bash',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  h: 'c',
  docker: 'dockerfile',
  golang: 'go',
  toml: 'ini',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  tex: 'latex',
  mk: 'makefile',
  md: 'markdown',
  txt: 'plaintext',
  text: 'plaintext',
  py: 'python',
  python3: 'python',
  py3: 'python',
  rs: 'rust',
  ts: 'typescript',
  tsx: 'typescript',
  html: 'xml',
  xhtml: 'xml',
  svg: 'xml',
  yml: 'yaml',
};

export function normalizeCodeLanguage(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return LANGUAGE_ALIASES[lower] ?? lower;
}

/** 从 Markdown 源文本中提取去重后的围栏代码块语言标识（供客户端按需动态加载）。 */
export function extractFencedLanguages(src: string): string[] {
  if (!src.includes('```') && !src.includes('~~~')) return [];
  const langs = new Set<string>();
  const pattern = /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*([a-zA-Z0-9_+#-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(src)) !== null) {
    const lang = match[1];
    if (lang) langs.add(normalizeCodeLanguage(lang));
  }
  return [...langs];
}
