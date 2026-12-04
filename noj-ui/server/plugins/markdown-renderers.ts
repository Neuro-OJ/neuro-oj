import katex from 'katex';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import http from 'highlight.js/lib/languages/http';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import latex from 'highlight.js/lib/languages/latex';
import makefile from 'highlight.js/lib/languages/makefile';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import r from 'highlight.js/lib/languages/r';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { normalizeCodeLanguage, registerServerHighlighter, registerServerKatex } from '../../utils/markdown-render';

const REGISTERED_LANGUAGES = new Map<string, Parameters<typeof hljs.registerLanguage>[1]>([
  ['bash', bash],
  ['c', c],
  ['cpp', cpp],
  ['css', css],
  ['diff', diff],
  ['dockerfile', dockerfile],
  ['go', go],
  ['http', http],
  ['ini', ini],
  ['java', java],
  ['javascript', javascript],
  ['json', json],
  ['latex', latex],
  ['makefile', makefile],
  ['markdown', markdown],
  ['plaintext', plaintext],
  ['python', python],
  ['r', r],
  ['rust', rust],
  ['shell', shell],
  ['sql', sql],
  ['typescript', typescript],
  ['xml', xml],
  ['yaml', yaml],
]);

/**
 * 在 Nitro 启动时注册 SSR 同步 KaTeX 与 highlight.js 渲染器。
 * 客户端 bundle 不会引入本文件；浏览器按正文需求动态加载 KaTeX 与具体语言文法。
 *
 * 语言文法采用按需惰性注册（首次命中该语言时才调用 `hljs.registerLanguage`），
 * 避免待机零流量时在 V8 堆中提前构建全部 24 套语言文法对象与别名表。
 */
export default defineNitroPlugin(() => {
  registerServerKatex((math, options) => katex.renderToString(math, options));
  registerServerHighlighter((code, lang) => {
    const normalized = normalizeCodeLanguage(lang);
    if (!normalized) return null;
    if (!hljs.getLanguage(normalized)) {
      const definition = REGISTERED_LANGUAGES.get(normalized);
      if (!definition) return null;
      hljs.registerLanguage(normalized, definition);
    }
    return hljs.highlight(code, { language: normalized, ignoreIllegals: true }).value;
  });
});
