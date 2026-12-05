/**
 * 构建期知识库索引生成脚本：将 `noj-docs/docs/` 下的公开 Markdown 文档分块，
 * 输出为轻量的 `noj-core/data/support-kb-docs.json`，供 `noj-core` 打包并在管理端一键同步入库。
 *
 * 用法（在 noj-core 目录）：
 *   deno task support:build-kb
 */
import { join, relative, resolve } from "node:path";

export interface BuiltSupportKbChunk {
  source_key: string;
  title: string;
  doc_url: string;
  content: string;
  audience: "all" | "student" | "problemsetter" | "operator";
  tags: string[];
}

export interface BuiltSupportKbBundle {
  version: number;
  generated_from: string;
  chunk_count: number;
  chunks: BuiltSupportKbChunk[];
}

const MAX_CHUNK_CHARS = 1200;
const MIN_CHUNK_CHARS = 40;

function toPosix(p: string): string {
  return p.replaceAll("\\", "/");
}

function audienceForRelPath(
  relPath: string,
): "all" | "student" | "problemsetter" | "operator" {
  const top = relPath.split("/")[0] ?? "";
  if (top === "problemsetters") return "problemsetter";
  if (top === "operators" || top === "system") return "operator";
  if (top === "mechanisms") return "student";
  return "all";
}

function stripFrontmatter(raw: string): { title?: string; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { body: normalized };
  }
  const end = normalized.indexOf("\n---\n", 4);
  if (end === -1) return { body: normalized };
  const fm = normalized.slice(4, end);
  const titleMatch = fm.match(/^title:\s*["']?(.+?)["']?\s*$/m);
  return {
    title: titleMatch?.[1]?.trim(),
    body: normalized.slice(end + 5),
  };
}

function cleanMarkdown(text: string): string {
  // 循环剥离嵌套/重叠 HTML 注释，避免单次正则残留 `<!--` 片段（CodeQL multi-char sanitization）。
  let out = text;
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out.replace(/<!--[\s\S]*?-->/g, "");
  }
  return out
    .replaceAll("<!--", "")
    .replaceAll("-->", "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitLongText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const paragraphs = text.split(/\n{2,}/);
  const parts: string[] = [];
  let current = "";
  for (const para of paragraphs) {
    if (!para.trim()) continue;
    if (current.length + para.length + 2 <= maxChars) {
      current = current ? `${current}\n\n${para}` : para;
      continue;
    }
    if (current) parts.push(current);
    if (para.length <= maxChars) {
      current = para;
    } else {
      for (let i = 0; i < para.length; i += maxChars) {
        parts.push(para.slice(i, i + maxChars));
      }
      current = "";
    }
  }
  if (current) parts.push(current);
  return parts;
}

export function chunkMarkdownDocument(
  relPath: string,
  raw: string,
): BuiltSupportKbChunk[] {
  const { title: fmTitle, body } = stripFrontmatter(raw);
  const lines = body.split("\n");
  let docTitle = fmTitle ?? relPath.replace(/\.md$/, "");
  let currentHeading = "";
  let buffer: string[] = [];
  let inFence = false;

  const sections: { heading: string; text: string }[] = [];
  const flush = () => {
    const cleaned = cleanMarkdown(buffer.join("\n"));
    if (cleaned.length >= MIN_CHUNK_CHARS) {
      sections.push({ heading: currentHeading, text: cleaned });
    }
    buffer = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }
    if (!inFence) {
      const h1 = line.match(/^#\s+(.+?)\s*$/);
      if (h1) {
        docTitle = h1[1].trim();
        continue;
      }
      const h23 = line.match(/^#{2,3}\s+(.+?)\s*$/);
      if (h23) {
        flush();
        currentHeading = h23[1].trim();
        continue;
      }
    }
    buffer.push(line);
  }
  flush();

  const audience = audienceForRelPath(relPath);
  const baseUrl = `/docs/${
    relPath.replace(/\.md$/, "").replace(/\/index$/, "")
  }`;
  const tags = Array.from(
    new Set(
      relPath
        .replace(/\.md$/, "")
        .split(/[/_-]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2 && s !== "index"),
    ),
  );

  const chunks: BuiltSupportKbChunk[] = [];
  let idx = 0;
  for (const section of sections) {
    const pieces = splitLongText(section.text, MAX_CHUNK_CHARS);
    for (let partIdx = 0; partIdx < pieces.length; partIdx++) {
      const piece = pieces[partIdx]!;
      const titleSuffix = section.heading ? ` · ${section.heading}` : "";
      const partSuffix = pieces.length > 1
        ? ` (${partIdx + 1}/${pieces.length})`
        : "";
      chunks.push({
        source_key: `${relPath}#${idx++}`,
        title: `${docTitle}${titleSuffix}${partSuffix}`.slice(0, 200),
        doc_url: baseUrl,
        content: piece,
        audience,
        tags,
      });
    }
  }
  return chunks;
}

async function collectMarkdownFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory) {
      results.push(...await collectMarkdownFiles(full));
    } else if (entry.isFile && entry.name.endsWith(".md")) {
      results.push(full);
    }
  }
  return results.sort();
}

export async function buildSupportKbBundle(
  docsRoot: string,
): Promise<BuiltSupportKbBundle> {
  const files = await collectMarkdownFiles(docsRoot);
  const chunks: BuiltSupportKbChunk[] = [];
  for (const file of files) {
    const relPath = toPosix(relative(docsRoot, file));
    const raw = await Deno.readTextFile(file);
    chunks.push(...chunkMarkdownDocument(relPath, raw));
  }
  return {
    version: 1,
    generated_from: "noj-docs/docs",
    chunk_count: chunks.length,
    chunks,
  };
}

if (import.meta.main) {
  const coreRoot = resolve(import.meta.dirname ?? ".", "..");
  const docsRoot = resolve(coreRoot, "../noj-docs/docs");
  const outPath = resolve(coreRoot, "data/support-kb-docs.json");
  const bundle = await buildSupportKbBundle(docsRoot);
  await Deno.mkdir(resolve(coreRoot, "data"), { recursive: true });
  await Deno.writeTextFile(outPath, `${JSON.stringify(bundle, null, 2)}\n`);
  console.log(
    `[support:build-kb] 已生成 ${bundle.chunk_count} 条知识库分块 -> ${outPath}`,
  );
}
