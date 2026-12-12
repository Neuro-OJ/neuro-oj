/**
 * 统一题目包共享编译层（纯函数，noj-core 与 noj-cli 共用）。
 *
 * 职责：
 * - 解析 `README.md` YAML frontmatter（单文件题面 + 精简元数据），与经典
 *   `problem.json` + `statement.md` 统一编译为格式 3 manifest；
 * - 推断缺省 `kind`（`ai` / `oi` / `objective`）与 `submission_mode`；
 * - 展开扁平 AI 资源字段（`time_limit_ms` / `call_timeout_ms` / `memory_limit_mb` 等）
 *   到标准 `runtime_config`；
 * - `samples` ↔ `visible.jsonl` 双向派生（单一事实源，互不覆盖）；
 * - 无 `evaluate.py` 时，按声明式 `judge`（或缺省规则）为常规 AI 代码题
 *   （存在 `hidden.jsonl`）与预测题（存在 `hidden_labels.csv`）自动合成
 *   标准 `/workspace/evaluate.py`；
 * - 统一识别并拒绝不该入包的参考解答条目（`submission*` / `submissions/`）。
 *
 * 依赖边界：仅依赖 `yaml` 与同域 `types/` + `BadRequestError`，保证 `noj-cli`
 * 可直接相对路径导入并随 `deno compile` 单二进制打包。
 */

import { parseDocument } from "yaml";
import { BadRequestError } from "../../../shared/base/errors.ts";
import {
  type ProblemSample,
  validateProblemSamples,
} from "./problem-samples.ts";
import {
  BUNDLE_FORMAT_VERSION,
  BUNDLE_KINDS,
  type BundleKind,
  type ProblemBundleManifest,
  upgradeBundleManifest,
  validateBundleManifest,
} from "./problem-bundle.ts";
import { isOiRuntimeConfig } from "./runtime-config.ts";
import { isValidSubmissionMode, SUBMISSION_MODES } from "./problems.ts";

/** Frontmatter YAML 最大字节数（1 MiB，对齐 oi-config-import.ts）。 */
const MAX_FRONTMATTER_BYTES = 1024 * 1024;
/** Python 标识符模式（用于声明式 judge.fn 校验，杜绝代码注入）。 */
const PY_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 样例 id 合法模式（对齐 problem-samples.ts）。 */
const SAMPLE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

const FRONTMATTER_OPEN_RE = /^---[ \t]*\r?\n/;
const FRONTMATTER_CLOSE_RE = /\r?\n---[ \t]*(?:\r?\n|$)/;

/** 常规代码题声明式判分配置。 */
export interface CodeJudgeSpec {
  mode: "code";
  fn: string;
  parse: "json" | "raw";
  compare: "json" | "exact" | "float";
  tol?: number;
}

/** 预测提交题声明式判分配置。 */
export interface PredictionJudgeSpec {
  mode: "prediction";
  metric: "accuracy";
  labels: string;
  id_col: string;
  label_col: string;
  value_col: string;
}

export type NormalizedJudgeSpec = CodeJudgeSpec | PredictionJudgeSpec;

const DEFAULT_CODE_JUDGE: CodeJudgeSpec = {
  mode: "code",
  fn: "solve",
  parse: "json",
  compare: "json",
};

const DEFAULT_PREDICTION_JUDGE: PredictionJudgeSpec = {
  mode: "prediction",
  metric: "accuracy",
  labels: "hidden_labels.csv",
  id_col: "id",
  label_col: "label",
  value_col: "value",
};

const FRONTMATTER_COMMON_KEYS = new Set<string>([
  "title",
  "kind",
  "description",
  "difficulty",
  "number",
  "tags",
  "samples",
]);

const FRONTMATTER_AI_KEYS = new Set<string>([
  "runtime_config",
  "submission_mode",
  "mode",
  "template",
  "artifact_max_size_mb",
  "llm",
  "time_limit_ms",
  "call_timeout_ms",
  "memory_limit_mb",
  "evaluator_image",
  "solution_image",
  "workspace_size_mb",
  "judge",
]);

const FRONTMATTER_OI_KEYS = new Set<string>(["runtime_config"]);

const FRONTMATTER_ALL_KEYS = new Set<string>([
  ...FRONTMATTER_COMMON_KEYS,
  ...FRONTMATTER_AI_KEYS,
  ...FRONTMATTER_OI_KEYS,
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/** 判断 Markdown 文本是否以 YAML frontmatter（`--- ... ---`）开头。 */
export function hasFrontmatter(text: string): boolean {
  const clean = stripBom(text);
  const open = FRONTMATTER_OPEN_RE.exec(clean);
  if (!open) return false;
  return FRONTMATTER_CLOSE_RE.test(clean.slice(open[0].length));
}

/**
 * 解析 Markdown 文件的 YAML frontmatter 与正文。
 *
 * 使用 `yaml` 安全文档解析（拒绝重复键与超限别名展开）。
 */
export function parseMarkdownFrontmatter(text: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const clean = stripBom(text);
  const open = FRONTMATTER_OPEN_RE.exec(clean);
  if (!open) {
    throw new BadRequestError(
      "README.md 缺少 YAML frontmatter（需以 --- 开头）",
    );
  }
  const rest = clean.slice(open[0].length);
  const close = FRONTMATTER_CLOSE_RE.exec(rest);
  if (!close) {
    throw new BadRequestError(
      "README.md 的 YAML frontmatter 缺少结束分隔线 ---",
    );
  }
  const yamlText = rest.slice(0, close.index);
  if (new TextEncoder().encode(yamlText).length > MAX_FRONTMATTER_BYTES) {
    throw new BadRequestError("README.md frontmatter 超过 1 MiB 上限");
  }
  let parsed: unknown;
  try {
    const doc = parseDocument(yamlText, { uniqueKeys: true });
    if (doc.errors.length > 0 || doc.warnings.length > 0) {
      const first = doc.errors[0]?.message ?? doc.warnings[0]?.message ??
        "语法非法";
      throw new BadRequestError(`README.md frontmatter YAML 非法：${first}`);
    }
    parsed = doc.toJS({ maxAliasCount: 50 });
  } catch (err) {
    if (err instanceof BadRequestError) throw err;
    throw new BadRequestError(
      `README.md frontmatter 解析失败：${(err as Error).message}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new BadRequestError("README.md frontmatter 必须是 YAML 对象");
  }
  const rawBody = rest.slice(close.index + close[0].length);
  const body = rawBody.replace(/^(?:\r?\n)+/, "");
  return { frontmatter: parsed, body };
}

/** 判断相对路径是否属于禁止进入题目包的参考解答条目（`submission*` / `submissions/`）。 */
export function isForbiddenSubmissionEntry(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  const parts = normalized
    .split("/")
    .filter((seg) => seg !== "" && seg !== ".");
  if (parts.length === 0) return false;
  const first = parts[0]!.toLowerCase();
  const base = parts[parts.length - 1]!.toLowerCase();
  return first.startsWith("submission") || base.startsWith("submission");
}

/** 校验题目包条目中不包含任何参考解答文件/目录。 */
export function assertNoSubmissionEntries(
  entries: Record<string, Uint8Array>,
): void {
  for (const name of Object.keys(entries)) {
    if (isForbiddenSubmissionEntry(name)) {
      throw new BadRequestError(
        `题目包不允许包含参考解答条目（${name}）；` +
          "请通过 noj-cli problem pack 打包以自动排除 submission* 与 submissions/",
      );
    }
  }
}

function isSafeRelativeFile(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") &&
    !/^[A-Za-z]:/.test(value) &&
    value.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function extractLeadingHeading(body: string): string | undefined {
  const m = /^#[ \t]+(.+?)[ \t]*$/m.exec(body);
  return m?.[1]?.trim() || undefined;
}

function coerceSampleText(
  value: unknown,
  field: string,
  index: number,
): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value !== null && typeof value === "object") {
    return JSON.stringify(value);
  }
  throw new BadRequestError(
    `frontmatter.samples[${index}].${field} 必须是字符串、标量或 JSON 值`,
  );
}

/** 规范化 frontmatter 中的 samples（缺省 id 自动补 v1/v2…，YAML 标量转字符串）。 */
function normalizeFrontmatterSamples(raw: unknown): ProblemSample[] {
  if (!Array.isArray(raw)) {
    throw new BadRequestError("frontmatter.samples 必须是数组");
  }
  const used = new Set<string>();
  const normalized: ProblemSample[] = raw.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new BadRequestError(`frontmatter.samples[${idx}] 必须是对象`);
    }
    for (const k of Object.keys(item)) {
      if (
        k !== "id" && k !== "input" && k !== "output" && k !== "explanation"
      ) {
        throw new BadRequestError(
          `frontmatter.samples[${idx}] 不支持字段 ${k}（支持 id/input/output/explanation）`,
        );
      }
    }
    let id: string;
    if (item.id === undefined) {
      let seq = idx + 1;
      while (used.has(`v${seq}`)) seq++;
      id = `v${seq}`;
    } else if (typeof item.id === "number") {
      id = String(item.id);
    } else if (typeof item.id === "string") {
      id = item.id;
    } else {
      throw new BadRequestError(`frontmatter.samples[${idx}].id 必须是字符串`);
    }
    used.add(id);
    const input = coerceSampleText(item.input, "input", idx);
    const output = coerceSampleText(item.output, "output", idx);
    const sample: ProblemSample = { id, input, output };
    if (item.explanation !== undefined) {
      if (typeof item.explanation !== "string") {
        throw new BadRequestError(
          `frontmatter.samples[${idx}].explanation 必须是字符串`,
        );
      }
      sample.explanation = item.explanation;
    }
    return sample;
  });
  validateProblemSamples(normalized);
  return normalized;
}

/** 校验并规范化声明式 `judge` 配置。 */
function parseJudgeConfig(
  raw: unknown,
  mode: string,
  hasLlm: boolean,
): NormalizedJudgeSpec {
  if (!isPlainObject(raw)) {
    throw new BadRequestError("frontmatter.judge 必须是对象");
  }
  if (hasLlm || mode === "ui" || mode === "artifact") {
    throw new BadRequestError(
      `${hasLlm ? "llm" : mode} 题型不支持声明式 judge，请直接编写 evaluate.py`,
    );
  }
  if (mode === "prediction") {
    const allowed = new Set([
      "metric",
      "labels",
      "id_col",
      "label_col",
      "value_col",
    ]);
    for (const k of Object.keys(raw)) {
      if (!allowed.has(k)) {
        throw new BadRequestError(
          `prediction 题型 judge 不支持字段 ${k}（支持：metric, labels, id_col, label_col, value_col）`,
        );
      }
    }
    const metric = raw.metric ?? DEFAULT_PREDICTION_JUDGE.metric;
    if (metric !== "accuracy") {
      throw new BadRequestError(
        `prediction 题型 judge.metric 仅支持 accuracy，收到 ${String(metric)}`,
      );
    }
    const labels = raw.labels ?? DEFAULT_PREDICTION_JUDGE.labels;
    if (!isSafeRelativeFile(labels)) {
      throw new BadRequestError(
        `judge.labels 必须是安全的相对路径，收到 ${String(labels)}`,
      );
    }
    const cols: Record<string, string> = {};
    for (const field of ["id_col", "label_col", "value_col"] as const) {
      const v = raw[field] ?? DEFAULT_PREDICTION_JUDGE[field];
      if (
        typeof v !== "string" || !v.trim() || v.length > 64 ||
        /[\r\n\0]/.test(v)
      ) {
        throw new BadRequestError(
          `judge.${field} 必须是 1-64 字符且不含换行/空字节的非空字符串`,
        );
      }
      cols[field] = v;
    }
    return {
      mode: "prediction",
      metric: "accuracy",
      labels,
      id_col: cols.id_col!,
      label_col: cols.label_col!,
      value_col: cols.value_col!,
    };
  }

  const allowed = new Set(["fn", "parse", "compare", "tol"]);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) {
      throw new BadRequestError(
        `code 题型 judge 不支持字段 ${k}（支持：fn, parse, compare, tol）`,
      );
    }
  }
  const fn = raw.fn ?? DEFAULT_CODE_JUDGE.fn;
  if (typeof fn !== "string" || fn.length > 64 || !PY_IDENTIFIER_RE.test(fn)) {
    throw new BadRequestError(
      `judge.fn 必须是合法的 Python 函数名，收到 ${String(fn)}`,
    );
  }
  const parse = raw.parse ?? DEFAULT_CODE_JUDGE.parse;
  if (parse !== "json" && parse !== "raw") {
    throw new BadRequestError(
      `judge.parse 仅支持 json / raw，收到 ${String(parse)}`,
    );
  }
  const compare = raw.compare ?? DEFAULT_CODE_JUDGE.compare;
  if (compare !== "json" && compare !== "exact" && compare !== "float") {
    throw new BadRequestError(
      `judge.compare 仅支持 json / exact / float，收到 ${String(compare)}`,
    );
  }
  let tol: number | undefined;
  if (raw.tol !== undefined) {
    if (compare !== "float") {
      throw new BadRequestError("judge.tol 仅在 compare=float 时有效");
    }
    if (
      typeof raw.tol !== "number" || !Number.isFinite(raw.tol) || raw.tol < 0
    ) {
      throw new BadRequestError("judge.tol 必须是非负有限数字");
    }
    tol = raw.tol;
  } else if (compare === "float") {
    tol = 1e-6;
  }
  return {
    mode: "code",
    fn,
    parse,
    compare,
    ...(tol !== undefined ? { tol } : {}),
  };
}

/** 校验 `hidden.jsonl` 可被自动合成的 `evaluate.py` 安全加载与评分。 */
export function validateSynthesizedHiddenJsonl(bytes: Uint8Array): void {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new BadRequestError("hidden.jsonl 必须是合法的 UTF-8 文本");
  }
  const lines = text.split(/\r?\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    let row: unknown;
    try {
      row = JSON.parse(trimmed);
    } catch (err) {
      throw new BadRequestError(
        `hidden.jsonl 第 ${i + 1} 行不是合法 JSON：${(err as Error).message}`,
      );
    }
    if (!isPlainObject(row)) {
      throw new BadRequestError(`hidden.jsonl 第 ${i + 1} 行必须是 JSON 对象`);
    }
    if (!("input" in row) && !("args" in row)) {
      throw new BadRequestError(
        `hidden.jsonl 第 ${i + 1} 行缺少 input 或 args 字段`,
      );
    }
    if ("args" in row && !Array.isArray(row.args)) {
      throw new BadRequestError(
        `hidden.jsonl 第 ${i + 1} 行的 args 必须是数组`,
      );
    }
    if (!("expected" in row) && !("output" in row)) {
      throw new BadRequestError(
        `hidden.jsonl 第 ${i + 1} 行缺少 expected 或 output 字段`,
      );
    }
    count++;
  }
  if (count === 0) {
    throw new BadRequestError("hidden.jsonl 不能为空（至少需要 1 条隐藏用例）");
  }
}

/** 按声明式代码题配置合成标准 `/workspace/evaluate.py`。 */
export function synthesizeCodeEvaluator(spec: CodeJudgeSpec): string {
  const args = [
    `        fn=${JSON.stringify(spec.fn)},`,
    `        parse=${JSON.stringify(spec.parse)},`,
    `        compare=${JSON.stringify(spec.compare)},`,
  ];
  if (spec.compare === "float" && spec.tol !== undefined) {
    args.push(`        tol=${Number(spec.tol)},`);
  }
  args.push("        base_dir=Path(__file__).resolve().parent,");
  return [
    "#!/usr/bin/env python3",
    '"""Auto-generated by NOJ bundle compiler."""',
    "",
    "from pathlib import Path",
    "from noj_evaluator_sdk import run_case_suite",
    "",
    'if __name__ == "__main__":',
    "    run_case_suite(",
    ...args,
    "    )",
    "",
  ].join("\n");
}

/** 按声明式预测题配置合成标准 `/workspace/evaluate.py`。 */
export function synthesizePredictionEvaluator(
  spec: PredictionJudgeSpec,
): string {
  const labels = JSON.stringify(spec.labels);
  const idCol = JSON.stringify(spec.id_col);
  const labelCol = JSON.stringify(spec.label_col);
  const valueCol = JSON.stringify(spec.value_col);
  const metric = JSON.stringify(spec.metric);
  return [
    "#!/usr/bin/env python3",
    '"""Auto-generated by NOJ bundle compiler."""',
    "",
    "import csv",
    "import sys",
    "from pathlib import Path",
    "",
    "from noj_evaluator_sdk import (",
    "    assert_id_alignment,",
    "    configure_logging,",
    "    emit_case_scores,",
    "    load_predictions,",
    "    result,",
    ")",
    "",
    "configure_logging()",
    "",
    `LABELS_PATH = Path(__file__).resolve().parent / ${labels}`,
    `ID_COL = ${idCol}`,
    `LABEL_COL = ${labelCol}`,
    `VALUE_COL = ${valueCol}`,
    "",
    "",
    "def main() -> None:",
    '    with LABELS_PATH.open(encoding="utf-8", newline="") as fh:',
    "        gold = {row[ID_COL]: row[LABEL_COL] for row in csv.DictReader(fh)}",
    "    if not gold:",
    `        raise RuntimeError(f"{LABELS_PATH.name} 为空，无法评分")`,
    "    try:",
    "        preds = load_predictions()",
    "        if VALUE_COL not in preds.columns:",
    '            raise ValueError(f"缺少 {VALUE_COL!r} 列（实际列：{preds.columns}）")',
    '        if ID_COL != "id" and ID_COL not in preds.columns:',
    '            raise ValueError(f"缺少 {ID_COL!r} 列（实际列：{preds.columns}）")',
    '        if ID_COL != "id" or VALUE_COL != "value":',
    "            preds.rows = [",
    "                {",
    "                    **row,",
    '                    **({"id": row[ID_COL]} if ID_COL != "id" else {}),',
    '                    **({"value": row[VALUE_COL]} if VALUE_COL != "value" else {}),',
    "                }",
    "                for row in preds.rows",
    "            ]",
    "        assert_id_alignment(preds, list(gold.keys()))",
    "    except (ValueError, UnicodeDecodeError) as exc:",
    '        print(f"预测文件不合法: {exc}", file=sys.stderr)',
    '        result.accept(0.0, details={"summary": f"预测文件不合法：{exc}"})',
    "        return",
    `    emit_case_scores(preds, gold, metric=${metric})`,
    "",
    "",
    'if __name__ == "__main__":',
    "    main()",
    "",
  ].join("\n");
}

/** 由 `manifest.samples` 生成 `visible.jsonl` 文本。 */
export function samplesToVisibleJsonl(
  samples: ProblemSample[],
  judge: CodeJudgeSpec = DEFAULT_CODE_JUDGE,
): string {
  const lines = samples.map((sample) => {
    let expected: unknown = sample.output;
    if (judge.parse === "raw" && judge.compare === "exact") {
      expected = sample.output;
    } else if (judge.parse === "raw" && judge.compare === "float") {
      const trimmed = sample.output.trim();
      const num = trimmed === "" ? NaN : Number(trimmed);
      expected = Number.isFinite(num) ? num : sample.output;
    } else {
      try {
        expected = JSON.parse(sample.output);
      } catch {
        expected = sample.output;
      }
    }
    return JSON.stringify({
      id: sample.id,
      input: sample.input,
      expected,
    });
  });
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/**
 * 尝试从 `visible.jsonl` 派生标准 `ProblemSample[]`。
 *
 * 仅当所有非空行均为含 `input`/`args` 与 `expected`/`output` 的标准 JSON 对象，
 * 且整体满足 `validateProblemSamples` 约束时返回；自定义 schema（例如 LLM 题的
 * `message` 字段）静默返回 `undefined`，不干扰自定义 `evaluate.py`。
 */
export function deriveSamplesFromVisibleJsonl(
  bytes: Uint8Array,
): ProblemSample[] | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 100) return undefined;

  const samples: ProblemSample[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]!);
    } catch {
      return undefined;
    }
    if (!isPlainObject(parsed)) return undefined;
    const hasInput = "input" in parsed || "args" in parsed;
    const hasExpected = "expected" in parsed || "output" in parsed;
    if (!hasInput || !hasExpected) return undefined;

    const rawId = parsed.id !== undefined ? String(parsed.id) : "";
    let id = SAMPLE_ID_RE.test(rawId) && !usedIds.has(rawId)
      ? rawId
      : `v${i + 1}`;
    while (usedIds.has(id)) id = `${id}_${i + 1}`;
    if (!SAMPLE_ID_RE.test(id)) return undefined;
    usedIds.add(id);

    const rawIn = "input" in parsed ? parsed.input : parsed.args;
    const rawOut = "expected" in parsed ? parsed.expected : parsed.output;
    const input = typeof rawIn === "string" ? rawIn : JSON.stringify(rawIn);
    const output = typeof rawOut === "string" ? rawOut : JSON.stringify(rawOut);
    const sample: ProblemSample = { id, input, output };
    if (typeof parsed.explanation === "string") {
      sample.explanation = parsed.explanation;
    }
    samples.push(sample);
  }
  try {
    validateProblemSamples(samples);
    return samples;
  } catch {
    return undefined;
  }
}

function inferKind(
  frontmatter: Record<string, unknown>,
  entries: Record<string, Uint8Array>,
): BundleKind {
  if (frontmatter.kind !== undefined) {
    if (!BUNDLE_KINDS.includes(frontmatter.kind as BundleKind)) {
      throw new BadRequestError(
        `frontmatter.kind 必须是 ${BUNDLE_KINDS.join(" / ")} 之一`,
      );
    }
    return frontmatter.kind as BundleKind;
  }
  if (Object.hasOwn(entries, "questions.json")) return "objective";
  if (
    isOiRuntimeConfig(frontmatter.runtime_config) ||
    Object.hasOwn(entries, "config.yaml") ||
    Object.hasOwn(entries, "config.yml") ||
    Object.keys(entries).some((p) => p.startsWith("testdata/"))
  ) {
    return "oi";
  }
  return "ai";
}

function setLeafNoConflict(
  section: Record<string, unknown>,
  sectionName: string,
  field: string,
  value: unknown,
  shorthandName: string,
): void {
  if (section[field] !== undefined) {
    throw new BadRequestError(
      `不能同时声明 ${shorthandName} 与 runtime_config.${sectionName}.${field}`,
    );
  }
  section[field] = value;
}

function expandFrontmatterToManifest(
  frontmatter: Record<string, unknown>,
  body: string,
  entries: Record<string, Uint8Array>,
): {
  rawManifest: Record<string, unknown>;
  judgeSpec: NormalizedJudgeSpec | null;
} {
  for (const key of Object.keys(frontmatter)) {
    if (!FRONTMATTER_ALL_KEYS.has(key)) {
      throw new BadRequestError(`README.md frontmatter 不支持字段 ${key}`);
    }
  }
  const kind = inferKind(frontmatter, entries);
  for (const key of Object.keys(frontmatter)) {
    if (FRONTMATTER_COMMON_KEYS.has(key)) continue;
    if (kind === "ai" && FRONTMATTER_AI_KEYS.has(key)) continue;
    if (kind === "oi" && FRONTMATTER_OI_KEYS.has(key)) continue;
    throw new BadRequestError(
      `kind=${kind} 的 README.md frontmatter 不支持字段 ${key}`,
    );
  }

  const title = frontmatter.title ?? extractLeadingHeading(body);
  const rawManifest: Record<string, unknown> = {
    format_version: BUNDLE_FORMAT_VERSION,
    kind,
    ...(title !== undefined ? { title } : {}),
  };
  for (const key of ["description", "difficulty", "number", "tags"] as const) {
    if (frontmatter[key] !== undefined) rawManifest[key] = frontmatter[key];
  }
  if (frontmatter.samples !== undefined) {
    rawManifest.samples = normalizeFrontmatterSamples(frontmatter.samples);
  }

  if (kind === "objective") {
    return { rawManifest, judgeSpec: null };
  }
  if (kind === "oi") {
    if (frontmatter.runtime_config !== undefined) {
      rawManifest.runtime_config = structuredClone(frontmatter.runtime_config);
    }
    return { rawManifest, judgeSpec: null };
  }

  // kind === "ai"
  if (
    frontmatter.mode !== undefined && frontmatter.submission_mode !== undefined
  ) {
    throw new BadRequestError("不能同时声明 mode 与 submission_mode");
  }
  let submissionMode = frontmatter.submission_mode ?? frontmatter.mode;
  if (submissionMode !== undefined) {
    if (
      typeof submissionMode !== "string" ||
      !isValidSubmissionMode(submissionMode)
    ) {
      throw new BadRequestError(
        `非法提交模式：${String(submissionMode)}，仅允许 ${
          SUBMISSION_MODES.join(" / ")
        }`,
      );
    }
  } else if (Object.hasOwn(entries, "ui.html")) {
    submissionMode = "ui";
  } else if (
    Object.hasOwn(entries, "hidden_labels.csv") &&
    !Object.hasOwn(entries, "hidden.jsonl") &&
    !Object.hasOwn(entries, "template.py")
  ) {
    submissionMode = "prediction";
  }
  const effectiveMode = (submissionMode as string | undefined) ?? "code";
  if (submissionMode !== undefined) {
    rawManifest.submission_mode = submissionMode;
  }

  for (const key of ["template", "artifact_max_size_mb", "llm"] as const) {
    if (frontmatter[key] !== undefined) rawManifest[key] = frontmatter[key];
  }

  // 展开扁平 AI 运行时快捷字段
  const hasFlatRuntime = frontmatter.time_limit_ms !== undefined ||
    frontmatter.call_timeout_ms !== undefined ||
    frontmatter.memory_limit_mb !== undefined ||
    frontmatter.evaluator_image !== undefined ||
    frontmatter.solution_image !== undefined ||
    frontmatter.workspace_size_mb !== undefined;

  if (frontmatter.runtime_config !== undefined || hasFlatRuntime) {
    if (
      frontmatter.runtime_config !== undefined &&
      !isPlainObject(frontmatter.runtime_config)
    ) {
      throw new BadRequestError("frontmatter.runtime_config 必须是对象");
    }
    const rc = structuredClone(
      frontmatter.runtime_config ?? {},
    ) as Record<string, unknown>;
    if (rc.evaluator !== undefined && !isPlainObject(rc.evaluator)) {
      throw new BadRequestError("runtime_config.evaluator 必须是对象");
    }
    if (rc.solution !== undefined && !isPlainObject(rc.solution)) {
      throw new BadRequestError("runtime_config.solution 必须是对象");
    }
    const evaluator: Record<string, unknown> = {
      ...((rc.evaluator as Record<string, unknown> | undefined) ?? {}),
    };
    const solution: Record<string, unknown> = {
      ...((rc.solution as Record<string, unknown> | undefined) ?? {}),
    };

    if (frontmatter.time_limit_ms !== undefined) {
      setLeafNoConflict(
        evaluator,
        "evaluator",
        "time_limit_ms",
        frontmatter.time_limit_ms,
        "time_limit_ms",
      );
    }
    if (frontmatter.evaluator_image !== undefined) {
      setLeafNoConflict(
        evaluator,
        "evaluator",
        "image",
        frontmatter.evaluator_image,
        "evaluator_image",
      );
    }
    if (frontmatter.workspace_size_mb !== undefined) {
      setLeafNoConflict(
        evaluator,
        "evaluator",
        "workspace_size_mb",
        frontmatter.workspace_size_mb,
        "workspace_size_mb",
      );
    }
    if (frontmatter.memory_limit_mb !== undefined) {
      setLeafNoConflict(
        evaluator,
        "evaluator",
        "memory_limit_mb",
        frontmatter.memory_limit_mb,
        "memory_limit_mb",
      );
      if (effectiveMode !== "prediction") {
        setLeafNoConflict(
          solution,
          "solution",
          "memory_limit_mb",
          frontmatter.memory_limit_mb,
          "memory_limit_mb",
        );
      }
    }
    if (frontmatter.call_timeout_ms !== undefined) {
      if (effectiveMode === "prediction") {
        throw new BadRequestError("prediction 题型不支持 call_timeout_ms");
      }
      setLeafNoConflict(
        solution,
        "solution",
        "call_timeout_ms",
        frontmatter.call_timeout_ms,
        "call_timeout_ms",
      );
    }
    if (frontmatter.solution_image !== undefined) {
      if (effectiveMode === "prediction") {
        throw new BadRequestError("prediction 题型不支持 solution_image");
      }
      setLeafNoConflict(
        solution,
        "solution",
        "image",
        frontmatter.solution_image,
        "solution_image",
      );
    }
    if (Object.keys(evaluator).length > 0) rc.evaluator = evaluator;
    if (Object.keys(solution).length > 0) rc.solution = solution;
    rawManifest.runtime_config = rc;
  }

  const hasLlm = rawManifest.llm !== undefined && rawManifest.llm !== null;
  const judgeSpec = frontmatter.judge !== undefined
    ? parseJudgeConfig(frontmatter.judge, effectiveMode, hasLlm)
    : null;

  return { rawManifest, judgeSpec };
}

/** 题目包编译入参。 */
export interface CompileBundleInput {
  /** 题目包条目（相对路径 → 字节）。 */
  entries: Record<string, Uint8Array>;
  /** 补全官方评测镜像的仓库前缀（部署配置 `JUDGE_IMAGE_BASE`）。 */
  imageBase?: string;
  /** 是否拒绝包内出现 `submission*` / `submissions/`（服务端 zip 导入必为 true）。 */
  forbidSubmissions?: boolean;
  /** 是否在编译末尾直接执行 `validateBundleManifest`（默认 true）。 */
  validateManifest?: boolean;
}

/** 题目包编译结果。 */
export interface CompiledProblemBundle {
  sourceKind: "problem_json" | "readme_frontmatter";
  /** 升级/展开后的格式 3 原始 manifest（未注入平台缺省值）。 */
  rawManifest: Record<string, unknown>;
  /** 经 `validateBundleManifest` 校验并补全缺省值后的 manifest（`validateManifest=false` 时为 null）。 */
  manifest: ProblemBundleManifest | null;
  warnings: string[];
  statement: string | null;
  /** 编译后条目（含自动合成的 `evaluate.py` / `visible.jsonl`）。 */
  entries: Record<string, Uint8Array>;
  /** 本次编译自动合成的文件路径列表。 */
  synthesizedFiles: string[];
  /** 解析出的声明式 judge 规格（仅在 frontmatter 显式声明时非空）。 */
  judgeSpec: NormalizedJudgeSpec | null;
}

/**
 * 编译统一题目包（支持经典 `problem.json` 与极简 `README.md` frontmatter）。
 */
export function compileProblemBundle(
  input: CompileBundleInput,
): CompiledProblemBundle {
  const {
    entries,
    imageBase = "",
    forbidSubmissions = false,
    validateManifest = true,
  } = input;

  if (forbidSubmissions) {
    assertNoSubmissionEntries(entries);
  }

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const warnings: string[] = [];
  const synthesizedFiles: string[] = [];
  const compiledEntries: Record<string, Uint8Array> = { ...entries };

  let sourceKind: "problem_json" | "readme_frontmatter";
  let rawManifest: Record<string, unknown>;
  let statement: string | null;
  let judgeSpec: NormalizedJudgeSpec | null = null;

  if (Object.hasOwn(entries, "problem.json")) {
    sourceKind = "problem_json";
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(entries["problem.json"]!));
      if (!isPlainObject(parsed)) throw new Error();
    } catch {
      throw new BadRequestError("problem.json 不是合法的 JSON 对象");
    }
    const upgraded = upgradeBundleManifest(parsed);
    rawManifest = upgraded.manifest;
    warnings.push(...upgraded.warnings);
    statement = Object.hasOwn(entries, "statement.md")
      ? decoder.decode(entries["statement.md"]!)
      : null;
  } else if (Object.hasOwn(entries, "README.md")) {
    const readmeText = decoder.decode(entries["README.md"]!);
    if (!hasFrontmatter(readmeText)) {
      throw new BadRequestError(
        "zip 根级缺少 problem.json（或以 YAML frontmatter 开头的 README.md）",
      );
    }
    sourceKind = "readme_frontmatter";
    const { frontmatter, body } = parseMarkdownFrontmatter(readmeText);
    const expanded = expandFrontmatterToManifest(frontmatter, body, entries);
    rawManifest = expanded.rawManifest;
    judgeSpec = expanded.judgeSpec;
    statement = Object.hasOwn(entries, "statement.md")
      ? decoder.decode(entries["statement.md"]!)
      : (body.trim() ? body : null);
  } else {
    throw new BadRequestError(
      "zip 根级缺少 problem.json、带 frontmatter 的 README.md 或 Hydro problem.yaml",
    );
  }

  const kind = rawManifest.kind as BundleKind;
  const effectiveMode = (rawManifest.submission_mode as string | undefined) ??
    "code";
  const hasLlm = rawManifest.llm !== undefined && rawManifest.llm !== null;

  // 1. samples ↔ visible.jsonl 双向派生（单一事实源，互不覆盖）
  if (rawManifest.samples !== undefined) {
    validateProblemSamples(rawManifest.samples);
    if (
      kind === "ai" &&
      !Object.hasOwn(compiledEntries, "visible.jsonl") &&
      (rawManifest.samples as ProblemSample[]).length > 0
    ) {
      const codeSpec = judgeSpec?.mode === "code"
        ? judgeSpec
        : DEFAULT_CODE_JUDGE;
      const visibleContent = samplesToVisibleJsonl(
        rawManifest.samples as ProblemSample[],
        codeSpec,
      );
      compiledEntries["visible.jsonl"] = encoder.encode(visibleContent);
      synthesizedFiles.push("visible.jsonl");
    }
  } else if (Object.hasOwn(compiledEntries, "visible.jsonl")) {
    const derived = deriveSamplesFromVisibleJsonl(
      compiledEntries["visible.jsonl"]!,
    );
    if (derived && derived.length > 0) {
      rawManifest.samples = derived;
    }
  }

  // 2. 无 evaluate.py 时自动合成标准 /workspace/evaluate.py
  const hasEvaluatePy = Object.hasOwn(compiledEntries, "evaluate.py");
  if (hasEvaluatePy) {
    if (judgeSpec !== null) {
      warnings.push(
        "已存在自定义 evaluate.py，README.md frontmatter 中的 judge 配置已忽略",
      );
    }
  } else if (kind === "ai") {
    if (
      effectiveMode === "code" && !hasLlm &&
      Object.hasOwn(compiledEntries, "hidden.jsonl")
    ) {
      validateSynthesizedHiddenJsonl(compiledEntries["hidden.jsonl"]!);
      const codeSpec = judgeSpec?.mode === "code"
        ? judgeSpec
        : DEFAULT_CODE_JUDGE;
      compiledEntries["evaluate.py"] = encoder.encode(
        synthesizeCodeEvaluator(codeSpec),
      );
      synthesizedFiles.push("evaluate.py");
    } else if (effectiveMode === "prediction") {
      const predSpec = judgeSpec?.mode === "prediction"
        ? judgeSpec
        : DEFAULT_PREDICTION_JUDGE;
      if (Object.hasOwn(compiledEntries, predSpec.labels)) {
        compiledEntries["evaluate.py"] = encoder.encode(
          synthesizePredictionEvaluator(predSpec),
        );
        synthesizedFiles.push("evaluate.py");
      }
    }
  }

  const manifest = validateManifest
    ? validateBundleManifest(rawManifest, { imageBase })
    : null;

  return {
    sourceKind,
    rawManifest,
    manifest,
    warnings,
    statement,
    entries: compiledEntries,
    synthesizedFiles,
    judgeSpec,
  };
}
