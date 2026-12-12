<script lang="ts">
import markdownit from 'markdown-it';
import type { HLJSApi, LanguageFn } from 'highlight.js';
import {
  type CodeHighlightFn,
  extractFencedLanguages,
  getServerHighlighter,
  getServerKatex,
  type KatexRenderFn,
  normalizeCodeLanguage,
} from '~/utils/markdown-render';

// 按需动态加载的语言文法表：客户端只在 Markdown 实际包含对应围栏代码块时才下载该语言 chunk。
const CLIENT_LANGUAGE_LOADERS: Readonly<Record<string, () => Promise<{ default: LanguageFn }>>> = {
  bash: () => import('highlight.js/lib/languages/bash'),
  c: () => import('highlight.js/lib/languages/c'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  css: () => import('highlight.js/lib/languages/css'),
  diff: () => import('highlight.js/lib/languages/diff'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  go: () => import('highlight.js/lib/languages/go'),
  http: () => import('highlight.js/lib/languages/http'),
  ini: () => import('highlight.js/lib/languages/ini'),
  java: () => import('highlight.js/lib/languages/java'),
  javascript: () => import('highlight.js/lib/languages/javascript'),
  json: () => import('highlight.js/lib/languages/json'),
  latex: () => import('highlight.js/lib/languages/latex'),
  makefile: () => import('highlight.js/lib/languages/makefile'),
  markdown: () => import('highlight.js/lib/languages/markdown'),
  plaintext: () => import('highlight.js/lib/languages/plaintext'),
  python: () => import('highlight.js/lib/languages/python'),
  r: () => import('highlight.js/lib/languages/r'),
  rust: () => import('highlight.js/lib/languages/rust'),
  shell: () => import('highlight.js/lib/languages/shell'),
  sql: () => import('highlight.js/lib/languages/sql'),
  typescript: () => import('highlight.js/lib/languages/typescript'),
  xml: () => import('highlight.js/lib/languages/xml'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
};

let clientKatexPromise: Promise<KatexRenderFn> | null = null;
let clientHljsPromise: Promise<HLJSApi> | null = null;
const loadedClientLangs = new Set<string>();
const pendingClientLangs = new Map<string, Promise<void>>();

function loadClientKatex(): Promise<KatexRenderFn> {
  if (!clientKatexPromise) {
    clientKatexPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex-swap.min.css'),
    ]).then(([mod]): KatexRenderFn => (math, options) => mod.default.renderToString(math, options)).catch((err) => {
      clientKatexPromise = null;
      throw err;
    });
  }
  return clientKatexPromise;
}

function loadClientHljs(): Promise<HLJSApi> {
  if (!clientHljsPromise) {
    clientHljsPromise = Promise.all([
      import('highlight.js/lib/core'),
      import('highlight.js/styles/github-dark.css'),
    ]).then(([mod]) => mod.default).catch((err) => {
      clientHljsPromise = null;
      throw err;
    });
  }
  return clientHljsPromise;
}

async function ensureClientHighlighter(langs: string[]): Promise<CodeHighlightFn | null> {
  const supported = langs.filter((lang) => lang in CLIENT_LANGUAGE_LOADERS);
  if (supported.length === 0) return null;
  const hljs = await loadClientHljs();
  await Promise.all(
    supported.map((lang) => {
      if (loadedClientLangs.has(lang) || hljs.getLanguage(lang)) {
        loadedClientLangs.add(lang);
        return Promise.resolve();
      }
      let pending = pendingClientLangs.get(lang);
      if (!pending) {
        pending = CLIENT_LANGUAGE_LOADERS[lang]!()
          .then((mod) => {
            if (!hljs.getLanguage(lang)) hljs.registerLanguage(lang, mod.default);
            loadedClientLangs.add(lang);
          })
          .finally(() => {
            pendingClientLangs.delete(lang);
          });
        pendingClientLangs.set(lang, pending);
      }
      return pending;
    }),
  );
  return (code, rawLang) => {
    const normalized = normalizeCodeLanguage(rawLang);
    if (!normalized || !hljs.getLanguage(normalized)) return null;
    return hljs.highlight(code, { language: normalized, ignoreIllegals: true }).value;
  };
}

// 渲染期间的当前高亮回调（同步执行 md.render，不会跨 await 交叉）
let activeHighlighter: CodeHighlightFn | null = null;

// 模块级单例：列表页同时挂载多条评论/公告时避免重复构造 markdown-it 实例
const md = markdownit({
  html: true,
  breaks: true,
  linkify: true,
  highlight(str: string, lang: string): string {
    if (lang && activeHighlighter) {
      try {
        const highlighted = activeHighlighter(str, lang);
        if (highlighted !== null) {
          return `<pre class="hljs"><code>${highlighted}</code></pre>`;
        }
      } catch (_) { /* fall through */ }
    }
    return `<pre class="hljs"><code>${md.utils?.escapeHtml?.(str) ?? str}</code></pre>`;
  },
});

function renderWithHighlighter(text: string, highlighter: CodeHighlightFn | null): string {
  activeHighlighter = highlighter;
  try {
    return md.render(text);
  } finally {
    activeHighlighter = null;
  }
}

/**
 * 渲染 Markdown，并把 LaTeX 公式替换为占位符。
 *
 * KaTeX 依赖内联 style（height / top / vertical-align）定位分式、上下标等，
 * 而 DOMPurify 配置了 FORBID_ATTR: ['style']；若先渲染公式再净化，样式被剥掉，
 * 分式与上下标排版错乱。因此公式以占位符穿过 Markdown 与净化，净化后再回填
 * KaTeX 输出（KaTeX 默认 trust=false，不会产出 \href / \htmlStyle 等可信指令）。
 */
function renderMarkdown(
  src: string,
  katexRender: KatexRenderFn | null,
  highlighter: CodeHighlightFn | null,
): { html: string; formulas: string[]; nonce: string } {
  // 无公式或无 KaTeX 渲染器时直接跳过占位符与 LaTeX 正则扫描
  if (!src.includes('$') || !katexRender) {
    return { html: renderWithHighlighter(src, highlighter), formulas: [], nonce: '' };
  }

  // 占位符只含字母数字（不受 Markdown / linkify 影响），nonce 防止与正文撞车
  const nonce = Math.random().toString(36).slice(2, 10);
  const formulas: string[] = [];
  const placeholder = (html: string) => {
    formulas.push(html);
    return `NOJKATEX${nonce}X${formulas.length - 1}X`;
  };

  // 1. 提取代码块，用占位符替换
  const codeBlocks: string[] = [];
  let text = src.replace(/```[\s\S]*?```/g, (match) => {
    codeBlocks.push(match);
    return `\x00CODEBLOCK${codeBlocks.length - 1}\x00`;
  });

  // 2. 块级 LaTeX $$...$$
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, (_match, math: string) => {
    try {
      return placeholder(katexRender(math.trim(), { displayMode: true, throwOnError: false }));
    } catch {
      return `$$\n${math}\n$$`;
    }
  });

  // 3. 行内 LaTeX $...$
  text = text.replace(/(?<!\$)(?<!\\)\$([^$\n]+?)\$(?!\$)(?!\\)/g, (_match, math: string) => {
    try {
      return placeholder(katexRender(math.trim(), { displayMode: false, throwOnError: false }));
    } catch {
      return `$${math}$`;
    }
  });

  // 4. 恢复代码块
  text = text.replace(/\x00CODEBLOCK(\d+)\x00/g, (_match, idx: string) => codeBlocks[Number(idx)] ?? '');

  // 5. 渲染 Markdown
  return { html: renderWithHighlighter(text, highlighter), formulas, nonce };
}

/**
 * 使用引号感知的状态机切分 HTML 标签与文本段（服务端 SSR 降级回退用）。
 *
 * 相比正则 `/<[^>]*>/`，不会在 `title=">"` 等属性值内部的 `>` 处提前截断标签，
 * 避免属性逃逸 XSS。
 */
function restoreFormulasInHtmlString(html: string, formulas: string[], pattern: RegExp): string {
  const out: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < html.length) {
    if (html[i] !== '<') {
      i++;
      continue;
    }
    if (i > cursor) {
      out.push(
        html.slice(cursor, i).replace(pattern, (_match, idx: string) => formulas[Number(idx)] ?? ''),
      );
    }
    // 扫描完整标签，忽略单/双引号属性值内部的 '>'
    let j = i + 1;
    let quote: string | null = null;
    while (j < html.length) {
      const ch = html[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        j++;
        break;
      }
      j++;
    }
    // 落在标签/属性内的占位符一律丢弃，绝不把 KaTeX HTML 写入属性
    out.push(html.slice(i, j).replace(pattern, ''));
    cursor = j;
    i = j;
  }
  if (cursor < html.length) {
    out.push(
      html.slice(cursor).replace(pattern, (_match, idx: string) => formulas[Number(idx)] ?? ''),
    );
  }
  return out.join('');
}

/**
 * 净化后回填 KaTeX 公式。
 *
 * 客户端通过原生 `<template>` DOM 解析器仅遍历真实 Text 节点回填，同时剥离元素属性内残留的
 * 占位符；服务端使用引号感知状态机，彻底杜绝 `title=">"` 触发正则标签切分导致的属性逃逸 XSS。
 */
function restoreFormulas(html: string, formulas: string[], nonce: string): string {
  if (formulas.length === 0) return html;
  const pattern = new RegExp(`NOJKATEX${nonce}X(\\d+)X`, 'g');
  const marker = `NOJKATEX${nonce}X`;
  if (typeof document !== 'undefined') {
    const root = document.createElement('div');
    root.innerHTML = html;
    const textNodes: Text[] = [];
    const visit = (node: Node) => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 3) {
          if (child.nodeValue && child.nodeValue.includes(marker)) {
            textNodes.push(child as Text);
          }
        } else if (child.nodeType === 1) {
          const el = child as Element;
          for (const attr of Array.from(el.attributes)) {
            if (attr.value.includes(marker)) {
              el.setAttribute(attr.name, attr.value.replace(pattern, ''));
            }
          }
          visit(el);
        }
      }
    };
    visit(root);
    for (const textNode of textNodes) {
      const value = textNode.nodeValue ?? '';
      pattern.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let lastIndex = 0;
      let match = pattern.exec(value);
      while (match) {
        if (match.index > lastIndex) {
          frag.appendChild(document.createTextNode(value.slice(lastIndex, match.index)));
        }
        const formulaHtml = formulas[Number(match[1])] ?? '';
        if (formulaHtml) {
          const holder = document.createElement('div');
          holder.innerHTML = formulaHtml;
          while (holder.firstChild) {
            frag.appendChild(holder.firstChild);
          }
        }
        lastIndex = match.index + match[0].length;
        match = pattern.exec(value);
      }
      if (lastIndex < value.length) {
        frag.appendChild(document.createTextNode(value.slice(lastIndex)));
      }
      textNode.replaceWith(frag);
    }
    return root.innerHTML;
  }
  return restoreFormulasInHtmlString(html, formulas, pattern);
}
</script>

<script setup lang="ts">
const { content, allowExternalImages = false } = defineProps<{
  content: string;
  allowExternalImages?: boolean;
}>();

// DOMPurify sanitize（防止 v-html XSS）
// 客户端优先使用 DOMPurify，加载失败时使用标签白名单降级
const renderedHtml = ref('');
let renderId = 0;

watch(
  [() => content, () => allowExternalImages],
  async ([source, imagesAllowed]) => {
    const id = ++renderId;
    const sanitizeOptions = { allowExternalImages: imagesAllowed === true };
    if (!import.meta.client) {
      const { html: rendered, formulas, nonce } = renderMarkdown(
        source,
        getServerKatex(),
        getServerHighlighter(),
      );
      const sanitized = sanitizeHtmlSync(rendered, sanitizeOptions);
      const html = restoreFormulas(sanitized, formulas, nonce);
      if (id === renderId) renderedHtml.value = html;
      return;
    }

    const needKatex = source.includes('$');
    const codeLangs = extractFencedLanguages(source);
    const [katexRender, highlighter] = await Promise.all([
      needKatex ? loadClientKatex().catch(() => null) : Promise.resolve(null),
      codeLangs.length > 0 ? ensureClientHighlighter(codeLangs).catch(() => null) : Promise.resolve(null),
    ]);
    if (id !== renderId) return;

    const { html: rendered, formulas, nonce } = renderMarkdown(source, katexRender, highlighter);
    // 图片处置（站内相对保留、非 https 降级为链接、未知协议丢弃）由净化政策的
    // 解析器回调执行 —— 不再用正则重写标签：正则无法可靠复现浏览器的实体与
    // 属性解析规则（2026-11-02 审计 F1）。
    const sanitized = await sanitizeHtmlAsync(rendered, sanitizeOptions);
    const html = restoreFormulas(sanitized, formulas, nonce);
    // 只应用最新的渲染结果，防止 async 完成顺序错乱
    if (id === renderId) renderedHtml.value = html;
  },
  { immediate: true },
);
</script>

<template>
  <div class="prose prose-neuro max-w-none" v-html="renderedHtml" />
</template>
