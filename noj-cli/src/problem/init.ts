/**
 * 题目骨架生成（#514）。
 *
 * 目录校验、模板渲染与原子写入/回滚逻辑直接复用
 * `noj-core/scripts/problems-init.ts` 的 `scaffoldProblem`（零外部依赖，
 * `deno compile` 时随二进制嵌入），本文件仅保留 `noj-cli` 侧的 slug 长度规则、
 * `oi` 评测模式与最小格式 3 骨架适配。
 *
 * `--template` 的模板内容事实源为 `noj-core/data/problem-templates/`。
 */
import {
  PROBLEM_TEMPLATE_NAMES,
  type ProblemTemplateName,
} from "../../../noj-core/scripts/problem-templates.ts";
import {
  type ProblemInitResult,
  scaffoldProblem,
  validateProblemTemplate,
} from "../../../noj-core/scripts/problems-init.ts";

export {
  PROBLEM_TEMPLATE_NAMES,
  type ProblemInitResult,
  type ProblemTemplateName,
};

/** slug 允许的字符：小写字母/数字/连字符，3-64 位，首尾非连字符。 */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

/** 校验 slug。 */
export function validateSlug(slug: string): void {
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(
      `非法 slug：${slug}（要求 3-64 位小写字母/数字/连字符，首尾非连字符）`,
    );
  }
}

/** init 选项。 */
export interface ProblemInitOptions {
  slug: string;
  title?: string;
  difficulty?: string;
  judgeType?: "dual" | "oi";
  /** 从可验题模板生成（与 judgeType=oi 互斥）。 */
  template?: ProblemTemplateName;
  root?: string;
}

/** 生成 problem.json 内容。 */
function problemJson(options: {
  slug: string;
  title: string;
  difficulty: string;
  judgeType: "dual" | "oi";
}): string {
  // 格式 3 最小 manifest：AI 题 runtime_config 全部可缺省，导入时补全平台缺省值。
  const manifest = options.judgeType === "oi"
    ? {
      format_version: 3,
      kind: "oi",
      title: options.title,
      difficulty: options.difficulty,
      runtime_config: {
        backend: "native",
        languages: ["c", "cc"],
        time_limit_ms: 1000,
        memory_limit_mb: 256,
        checker: { type: "default" },
        subtasks: [{
          id: "all",
          score: 100,
          cases: [{ input: "testdata/1.in", output: "testdata/1.out" }],
        }],
      },
    }
    : {
      format_version: 3,
      kind: "ai",
      title: options.title,
      difficulty: options.difficulty,
    };
  return JSON.stringify(manifest, null, 2) + "\n";
}

const STATEMENT = (title: string) =>
  `# ${title}

## 题目描述

（在此填写题面）

## 输入格式

## 输出格式

## 样例

\`\`\`
输入: 1 2
输出: 3
\`\`\`
`;

const TEMPLATE_PY = `def solve(a: int, b: int) -> int:
    # 请在此实现你的解法
    raise NotImplementedError
`;

const EVALUATE_PY =
  `"""评测脚本：读取 visible.jsonl / hidden.jsonl，比对输出并打分。"""

import json
import sys


def main() -> None:
    score = 0.0
    details = {"cases": []}
    # TODO: 接入 noj_evaluator_sdk.runner.SolutionRunner 以调用选手代码
    print("---RESULT---")
    print(json.dumps({"score": score, "details": details}))


if __name__ == "__main__":
    main()
`;

function readmeMarkdown(title: string, judgeType: "dual" | "oi"): string {
  const todo = judgeType === "oi"
    ? [
      "- [ ] 填写 statement.md 题面",
      "- [ ] 补齐 testdata/1.in 与 testdata/1.out，并在 problem.json 配置测试点",
      "- [ ] 确认 checker 与子任务分值符合 OI 题意",
      "- [ ] 运行 noj-cli problem lint . 校验",
      "- [ ] 运行 noj-cli problem pack . 打包",
    ]
    : [
      "- [ ] 填写 statement.md 题面",
      "- [ ] 实现 evaluate.py 判分逻辑",
      "- [ ] 补齐 visible.jsonl / hidden.jsonl 用例",
      "- [ ] 确认 template.py 不含可直接满分的实现",
      "- [ ] 运行 noj-cli problem lint . 校验",
      "- [ ] 运行 noj-cli problem pack . 打包",
    ];
  return [
    `# ${title}`,
    "",
    "## 待办",
    "",
    ...todo,
    "",
  ].join("\n");
}

/**
 * 生成题目骨架（复用 `scaffoldProblem` 承担安全检查与原子写入/回滚）。
 */
export async function initProblemScaffold(
  opts: ProblemInitOptions,
): Promise<ProblemInitResult> {
  validateSlug(opts.slug);
  if (
    opts.judgeType !== undefined && opts.judgeType !== "dual" &&
    opts.judgeType !== "oi"
  ) {
    throw new Error(`评测模式非法：${opts.judgeType}（仅允许 dual/oi）`);
  }
  const judgeType = opts.judgeType ?? "dual";
  if (opts.template !== undefined) {
    validateProblemTemplate(opts.template);
    if (judgeType === "oi") {
      throw new Error("--template 与 --judge-type oi 不能同时使用");
    }
  }

  return await scaffoldProblem({
    slug: opts.slug,
    title: opts.title,
    difficulty: opts.difficulty,
    root: opts.root ?? "problems",
    template: opts.template,
    validateSlug,
    ensureRoot: true,
    buildDefaultFiles: ({ slug, title, difficulty }) =>
      judgeType === "oi"
        ? [
          [
            "problem.json",
            problemJson({ slug, title, difficulty, judgeType }),
          ],
          ["statement.md", STATEMENT(title)],
          ["testdata/1.in", "1\n"],
          ["testdata/1.out", "1\n"],
          ["README.md", readmeMarkdown(title, judgeType)],
        ]
        : [
          [
            "problem.json",
            problemJson({ slug, title, difficulty, judgeType }),
          ],
          ["statement.md", STATEMENT(title)],
          ["template.py", TEMPLATE_PY],
          ["evaluate.py", EVALUATE_PY],
          ["visible.jsonl", ""],
          ["hidden.jsonl", ""],
          ["README.md", readmeMarkdown(title, judgeType)],
        ],
  });
}
