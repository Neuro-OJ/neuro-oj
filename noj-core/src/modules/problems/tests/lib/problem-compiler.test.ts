/**
 * 统一题目包共享编译层（problem-compiler.ts）单元测试。
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertThrows,
} from "jsr:@std/assert@^1";
import { BadRequestError } from "../../../../shared/base/errors.ts";
import {
  compileProblemBundle,
  hasFrontmatter,
  isForbiddenSubmissionEntry,
  parseMarkdownFrontmatter,
} from "../../types/problem-compiler.ts";
import type { RuntimeConfig } from "../../types/problems.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function entriesOf(files: Record<string, string>): Record<string, Uint8Array> {
  return Object.fromEntries(
    Object.entries(files).map(([k, v]) => [k, enc(v)]),
  );
}

Deno.test("parseMarkdownFrontmatter: 正常解析 YAML 与正文，拒绝非法/缺失分隔线", () => {
  const md =
    "---\ntitle: 两数之和\ndifficulty: easy\n---\n\n# 两数之和\n\n给定两个整数。\n";
  assertEquals(hasFrontmatter(md), true);
  const { frontmatter, body } = parseMarkdownFrontmatter(md);
  assertEquals(frontmatter, { title: "两数之和", difficulty: "easy" });
  assertEquals(body, "# 两数之和\n\n给定两个整数。\n");

  assertEquals(hasFrontmatter("# 普通 README\n没有 frontmatter\n"), false);
  assertThrows(
    () => parseMarkdownFrontmatter("---\ntitle: a\ntitle: b\n---\nbody"),
    BadRequestError,
    "YAML",
  );
});

Deno.test("compileProblemBundle: 极简 3 文件 AI 代码题自动合成 evaluate.py 与 visible.jsonl", () => {
  const compiled = compileProblemBundle({
    entries: entriesOf({
      "README.md": [
        "---",
        "title: 列表求和与最大值",
        "difficulty: easy",
        "time_limit_ms: 30000",
        "call_timeout_ms: 2000",
        "memory_limit_mb: 256",
        "samples:",
        "  - input: '{\"nums\": [3, -1, 4]}'",
        '    output: \'{"sum": 6, "max": 4}\'',
        "judge:",
        "  fn: solve",
        "  parse: json",
        "  compare: json",
        "---",
        "",
        "# 列表求和与最大值",
        "",
        "实现 solve(input_str)。",
      ].join("\n"),
      "template.py": "def solve(input_str):\n    raise NotImplementedError\n",
      "hidden.jsonl":
        '{"id": "h1", "input": "{\\"nums\\": [1, 2]}", "expected": {"sum": 3, "max": 2}}\n',
    }),
    forbidSubmissions: true,
  });

  assertEquals(compiled.sourceKind, "readme_frontmatter");
  assertEquals(compiled.manifest?.kind, "ai");
  assertEquals(compiled.manifest?.title, "列表求和与最大值");
  assertEquals(compiled.manifest?.difficulty, "easy");
  assertEquals(compiled.manifest?.samples, [
    {
      id: "v1",
      input: '{"nums": [3, -1, 4]}',
      output: '{"sum": 6, "max": 4}',
    },
  ]);

  const rc = compiled.manifest?.runtime_config as RuntimeConfig;
  assertEquals(rc.evaluator.time_limit_ms, 30000);
  assertEquals(rc.evaluator.memory_limit_mb, 256);
  assertEquals(rc.evaluator.command, "python3 /workspace/evaluate.py");
  assertEquals(rc.solution?.call_timeout_ms, 2000);
  assertEquals(rc.solution?.memory_limit_mb, 256);

  assertEquals(compiled.synthesizedFiles.sort(), [
    "evaluate.py",
    "visible.jsonl",
  ]);
  const evalPy = dec(compiled.entries["evaluate.py"]!);
  assertMatch(evalPy, /run_case_suite/);
  assertMatch(evalPy, /fn="solve"/);
  assertMatch(evalPy, /parse="json"/);
  assertMatch(evalPy, /compare="json"/);

  const visible = JSON.parse(dec(compiled.entries["visible.jsonl"]!).trim());
  assertEquals(visible, {
    id: "v1",
    input: '{"nums": [3, -1, 4]}',
    expected: { sum: 6, max: 4 },
  });
  assertEquals(
    compiled.statement,
    "# 列表求和与最大值\n\n实现 solve(input_str)。",
  );
});

Deno.test("compileProblemBundle: visible.jsonl 自动反向派生 manifest.samples", () => {
  const compiled = compileProblemBundle({
    entries: entriesOf({
      "README.md": "---\ntitle: 反向派生\n---\n# 反向派生\n",
      "visible.jsonl":
        '{"id": "s1", "input": "1 2", "expected": 3}\n{"id": "s2", "input": "4 5", "expected": 9}\n',
      "hidden.jsonl": '{"id": "h1", "input": "10 20", "expected": 30}\n',
    }),
  });
  assertEquals(compiled.manifest?.samples, [
    { id: "s1", input: "1 2", output: "3" },
    { id: "s2", input: "4 5", output: "9" },
  ]);
  assertEquals(compiled.synthesizedFiles, ["evaluate.py"]);
});

Deno.test("compileProblemBundle: 浮点容差 judge.compare=float 与 tol 合成", () => {
  const compiled = compileProblemBundle({
    entries: entriesOf({
      "README.md": [
        "---",
        "title: 浮点均值",
        "judge:",
        "  fn: mean",
        "  parse: raw",
        "  compare: float",
        "  tol: 0.0001",
        "---",
        "# 浮点均值",
      ].join("\n"),
      "hidden.jsonl": '{"id": "h1", "args": [[1, 2, 3]], "expected": 2.0}\n',
    }),
  });
  const evalPy = dec(compiled.entries["evaluate.py"]!);
  assertMatch(evalPy, /fn="mean"/);
  assertMatch(evalPy, /parse="raw"/);
  assertMatch(evalPy, /compare="float"/);
  assertMatch(evalPy, /tol=0\.0001/);
});

Deno.test("compileProblemBundle: 放回自定义 evaluate.py 时完全接管并告警忽略 judge", () => {
  const custom = "# custom evaluator\nprint('hi')\n";
  const compiled = compileProblemBundle({
    entries: entriesOf({
      "README.md": "---\ntitle: 自定义脚本\njudge:\n  fn: solve\n---\n# 题面\n",
      "evaluate.py": custom,
      "hidden.jsonl": '{"id": "h1", "input": "1", "expected": 1}\n',
    }),
  });
  assertEquals(dec(compiled.entries["evaluate.py"]!), custom);
  assertEquals(compiled.synthesizedFiles, []);
  assert(compiled.warnings.some((w) => w.includes("evaluate.py")));
});

Deno.test("compileProblemBundle: objective 与 prediction 自动推断 kind/mode", () => {
  const obj = compileProblemBundle({
    entries: entriesOf({
      "README.md": "---\ntitle: 客观题\ndifficulty: easy\n---\n# 客观题\n",
      "questions.json": '[{"type":"judge","prompt":"1+1=2","answer":[true]}]',
    }),
  });
  assertEquals(obj.manifest?.kind, "objective");
  assertEquals(obj.synthesizedFiles, []);

  const pred = compileProblemBundle({
    entries: entriesOf({
      "README.md": "---\ntitle: 预测题\nmemory_limit_mb: 256\n---\n# 预测题\n",
      "hidden_labels.csv": "id,label\n1,yes\n2,no\n",
    }),
  });
  assertEquals(pred.manifest?.kind, "ai");
  assertEquals(pred.manifest?.submission_mode, "prediction");
  assertEquals(pred.synthesizedFiles, ["evaluate.py"]);
  assertMatch(dec(pred.entries["evaluate.py"]!), /emit_case_scores/);
});

Deno.test("compileProblemBundle: 拒绝非法 judge.fn、未知字段、冲突字段与空 hidden.jsonl", () => {
  assertThrows(
    () =>
      compileProblemBundle({
        entries: entriesOf({
          "README.md":
            "---\ntitle: 注入测试\njudge:\n  fn: 'solve(); import os'\n---\n# t\n",
          "hidden.jsonl": '{"id":"h1","input":"1","expected":1}\n',
        }),
      }),
    BadRequestError,
    "judge.fn",
  );
  assertThrows(
    () =>
      compileProblemBundle({
        entries: entriesOf({
          "README.md": "---\ntitle: t\ntypo_field: 1\n---\n# t\n",
          "hidden.jsonl": '{"id":"h1","input":"1","expected":1}\n',
        }),
      }),
    BadRequestError,
    "typo_field",
  );
  assertThrows(
    () =>
      compileProblemBundle({
        entries: entriesOf({
          "README.md":
            "---\ntitle: t\nmemory_limit_mb: 256\nruntime_config:\n  evaluator:\n    memory_limit_mb: 512\n---\n# t\n",
          "hidden.jsonl": '{"id":"h1","input":"1","expected":1}\n',
        }),
      }),
    BadRequestError,
    "不能同时声明",
  );
  assertThrows(
    () =>
      compileProblemBundle({
        entries: entriesOf({
          "README.md": "---\ntitle: t\n---\n# t\n",
          "hidden.jsonl": "\n",
        }),
      }),
    BadRequestError,
    "hidden.jsonl 不能为空",
  );
});

Deno.test("isForbiddenSubmissionEntry & forbidSubmissions 拒绝参考解入包", () => {
  assertEquals(isForbiddenSubmissionEntry("submission.py"), true);
  assertEquals(isForbiddenSubmissionEntry("submission.cc"), true);
  assertEquals(isForbiddenSubmissionEntry("submissions/good.py"), true);
  assertEquals(isForbiddenSubmissionEntry("././SUBMISSIONS/Good.py"), true);
  assertEquals(isForbiddenSubmissionEntry("sub/submission_ref.py"), true);
  assertEquals(
    isForbiddenSubmissionEntry("data/submission-files/in.txt"),
    false,
  );
  assertEquals(isForbiddenSubmissionEntry("template.py"), false);

  // prediction judge 自定义列名：拒绝换行注入，并生成安全列名映射代码
  assertThrows(
    () =>
      compileProblemBundle({
        entries: entriesOf({
          "README.md":
            '---\ntitle: pred\nsubmission_mode: prediction\njudge:\n  value_col: "val\\ninject"\n---\n# pred\n',
          "labels.csv": "id,label\n1,a\n",
        }),
      }),
    BadRequestError,
    "judge.value_col",
  );
  const predCompiled = compileProblemBundle({
    entries: entriesOf({
      "README.md":
        "---\ntitle: pred\nsubmission_mode: prediction\njudge:\n  labels: labels.csv\n  id_col: sample_id\n  label_col: target\n  value_col: 'pred\"{evil}'\n---\n# pred\n",
      "labels.csv": "sample_id,target\n1,a\n",
    }),
  });
  const evalPy = new TextDecoder().decode(predCompiled.entries["evaluate.py"]);
  assertEquals(evalPy.includes("VALUE_COL ="), true);
  assertEquals(evalPy.includes("if VALUE_COL not in preds.columns:"), true);
  assertEquals(evalPy.includes("{VALUE_COL!r}"), true);
  assertEquals(evalPy.includes('"value": row[VALUE_COL]'), true);
  assertEquals(evalPy.includes('"id": row[ID_COL]'), true);

  assertThrows(
    () =>
      compileProblemBundle({
        entries: entriesOf({
          "README.md": "---\ntitle: t\n---\n# t\n",
          "hidden.jsonl": '{"id":"h1","input":"1","expected":1}\n',
          "submission.py": "def solve(x): return x\n",
        }),
        forbidSubmissions: true,
      }),
    BadRequestError,
    "参考解答",
  );
});
