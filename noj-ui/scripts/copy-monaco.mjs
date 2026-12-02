#!/usr/bin/env node
// postinstall hook：仅复制 Monaco 自托管运行时实际需要的 worker 产物到 public/monaco/assets，
// 并写入 public/monaco/workers.json 给前端运行时读取。
// 相比整目录复制 min/vs（~25MB，含未使用的 AMD language/nls 文件），仅保留 worker 可减少 ~16MB 产物体积。
// 解决国内网络下 unpkg.com 不可达问题（issue #82）。
import { copyFile, rm, mkdir, readdir, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const src = join(root, "node_modules/monaco-editor/min/vs")
const srcAssetsDir = join(src, "assets")
const dst = join(root, "public/monaco")
const dstAssetsDir = join(dst, "assets")
const manifestPath = join(dst, "workers.json")

if (!existsSync(srcAssetsDir)) {
  console.warn("[copy-monaco] node_modules/monaco-editor/min/vs/assets 不存在，跳过")
  process.exit(0)
}

// 扫描真实 worker 文件名（monaco 0.55+ worker 路径带 hash，参见 editor.main.js）
let editorWorker = null
let tsWorker = null
let jsonWorker = null
let cssWorker = null
let htmlWorker = null
const workerFiles = []
try {
  const files = await readdir(srcAssetsDir)
  for (const f of files) {
    if (/^editor\.worker-[\w-]+\.js$/.test(f)) {
      editorWorker = `assets/${f}`
      workerFiles.push(f)
    } else if (/^ts\.worker-[\w-]+\.js$/.test(f)) {
      tsWorker = `assets/${f}`
      workerFiles.push(f)
    } else if (/^json\.worker-[\w-]+\.js$/.test(f)) {
      jsonWorker = `assets/${f}`
      workerFiles.push(f)
    } else if (/^css\.worker-[\w-]+\.js$/.test(f)) {
      cssWorker = `assets/${f}`
      workerFiles.push(f)
    } else if (/^html\.worker-[\w-]+\.js$/.test(f)) {
      htmlWorker = `assets/${f}`
      workerFiles.push(f)
    }
  }
} catch (err) {
  console.warn("[copy-monaco] 扫描 assets/ 失败:", err.message)
}

// sanity check：editor worker 是必要项，缺失说明 monaco 包结构变动
if (!editorWorker) {
  console.error("[copy-monaco] 致命：未在 assets/ 找到 editor.worker-*，请检查 monaco-editor 版本或包结构")
  process.exit(1)
}

await rm(dst, { recursive: true, force: true })
await mkdir(dstAssetsDir, { recursive: true })
await Promise.all(
  workerFiles.map((f) => copyFile(join(srcAssetsDir, f), join(dstAssetsDir, f))),
)
console.log(`[copy-monaco] 已复制 ${workerFiles.length} 个 worker -> ${dstAssetsDir}`)

const manifest = {
  version: "0.55.1",
  editor: editorWorker,
  workers: {
    typescript: tsWorker,
    javascript: tsWorker, // monaco 把 JS 复用 TS worker
    json: jsonWorker,
    css: cssWorker,
    html: htmlWorker,
    // python / 其他基础语言：使用通用 editor worker 即可
  },
}
await writeFile(manifestPath, JSON.stringify(manifest, null, 2))
console.log(`[copy-monaco] worker manifest 写入 ${manifestPath}`)
console.log(`[copy-monaco] editor worker: ${editorWorker}`)
