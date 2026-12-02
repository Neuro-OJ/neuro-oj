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

const REGISTERED_LANGUAGES = [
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
] as const;

/**
 * 在 Nitro 启动时注册 SSR 同步 KaTeX 与 highlight.js 渲染器。
 * 客户端 bundle 不会引入本文件；浏览器按正文需求动态加载 KaTeX 与具体语言文法。
 */
export default defineNitroPlugin(() => {
  for (const [name, definition] of REGISTERED_LANGUAGES) {
    if (!hljs.getLanguage(name)) {
      hljs.registerLanguage(name, definition);
    }
  }
  registerServerKatex((math, options) => katex.renderToString(math, options));
  registerServerHighlighter((code, lang) => {
    const normalized = normalizeCodeLanguage(lang);
    if (!normalized || !hljs.getLanguage(normalized)) return null;
    return hljs.highlight(code, { language: normalized, ignoreIllegals: true }).value;
  });
});
