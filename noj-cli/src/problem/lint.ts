/**
 * 题目包离线校验（#514）。
 *
 * 出题人在**本地**即可知道自己的 `problem.json` 能否通过导入校验，
 * 而不必等到服务端导入时才失败（P2）。同时执行 SHOULD 层质量规则（P3），
 * 这些规则**只告警不阻断**，`--strict` 时才计入退出码。
 *
 * manifest 校验直接复用 noj-core 的实现（`types/problem-bundle.ts`），
 * 离线结果与服务端导入一致；旧格式经同一转换函数升级并给出告警。
 */
import {
  upgradeBundleManifest,
  validateBundleManifest,
  validateObjectiveQuestions,
} from "../../../noj-core/src/modules/problems/types/problem-bundle.ts";
import {
  compileProblemBundle,
  hasFrontmatter,
} from "../../../noj-core/src/modules/problems/types/problem-compiler.ts";
import {
  isOiRuntimeConfig,
  type OiRuntimeConfig,
} from "../../../noj-core/src/modules/problems/types/runtime-config.ts";

/** 单条校验发现。 */
export interface LintFinding {
  /** error 影响退出码（除非 --strict 关闭）；warn 仅在 --strict 下影响。 */
  level: "error" | "warn";
  /** 机器可读的规则 id，便于 CI 断言与文档索引。 */
  rule: string;
  /** 人类可读说明。 */
  message: string;
  /** 相关文件（相对题目目录），无则为 null。 */
  file: string | null;
}

/** 题目包目录的文件快照。 */
export interface BundleFiles {
  /** 相对路径 → 文本内容（二进制文件不在其中）。 */
  texts: Record<string, string>;
  /** 全部条目名（含二进制）。 */
  names: string[];
}

/** 校验结果。 */
export interface LintReport {
  findings: LintFinding[];
  /** 是否存在 error 级发现。 */
  hasError: boolean;
  /** 是否存在 warn 级发现。 */
  hasWarn: boolean;
}

/** 质量规则触发的判定所需的最小信息。 */
export interface QualityContext {
  files: BundleFiles;
  manifest: Record<string, unknown>;
}

/**
 * SHOULD 层质量规则（P3）。
 *
 * 这些规则**不阻止导入**（与 quality.md 一致），但能提前暴露常见问题：
 * - 模板文件里出现看似完整的实现 → 出题人可能把参考答案写进了 template.py，
 *   选手可直接提交拿满分；
 * - 隐藏用例内容出现在可见文件里 → 泄题。
 */
export function runQualityRules(ctx: QualityContext): LintFinding[] {
  const findings: LintFinding[] = [];
  const { files, manifest } = ctx;

  // Q1：模板文件不得包含「可满分实现」的痕迹
  const templateName = typeof manifest.template === "string"
    ? manifest.template
    : "template.py";
  const template = files.texts[templateName];
  if (template !== undefined) {
    // 启发式：模板中出现完整函数体 + 返回语句，且未被注释占位
    const suspicious = /^\s*(def |class )/m.test(template) &&
      /^\s*return /m.test(template) &&
      !/TODO|pass\s*$|NotImplementedError|# 请在此实现|raise NotImplementedError/m
        .test(template);
    if (suspicious) {
      findings.push({
        level: "warn",
        rule: "quality/template-may-be-complete",
        message:
          `模板文件 ${templateName} 看起来包含完整实现（有 def 与 return，且无 TODO/占位）。` +
          "模板是选手的初始代码，若已可直接满分请移除实现。",
        file: templateName,
      });
    }
  }

  // Q2：隐藏用例内容不得出现在可见文件中
  const hiddenName = files.names.find((n) => n === "hidden.jsonl");
  if (hiddenName) {
    const hidden = files.texts[hiddenName] ?? "";
    const hiddenLines = hidden.split("\n").filter((l) => l.trim() !== "");
    for (const [name, content] of Object.entries(files.texts)) {
      if (name === hiddenName) continue;
      for (const line of hiddenLines) {
        // 只比对足够长的行，避免误报（如 "{}"）
        if (line.length < 16) continue;
        if (content.includes(line)) {
          findings.push({
            level: "warn",
            rule: "quality/hidden-case-leak",
            message: `隐藏用例的一行内容出现在可见文件 ${name} 中，可能泄题。`,
            file: name,
          });
          break;
        }
      }
    }
  }

  // Q3：README 未填写待办（脚手架默认内容）
  const readme = files.texts["README.md"];
  if (readme !== undefined && readme.includes("- [ ]")) {
    findings.push({
      level: "warn",
      rule: "quality/readme-todos",
      message: "README.md 仍有未完成的待办清单（- [ ]），确认题目已补齐。",
      file: "README.md",
    });
  }

  return findings;
}

/**
 * 执行完整校验：MUST（manifest 结构）+ SHOULD（质量规则）。
 *
 * MUST 失败以 error 呈现；后续质量规则仍会执行（给出尽可能完整的报告）。
 */
export function lintBundle(files: BundleFiles): LintReport {
  const findings: LintFinding[] = [];
  let manifest: Record<string, unknown> = {};
  let kind: unknown;
  let compiledEntries: Record<string, Uint8Array> | null = null;
  const encoder = new TextEncoder();

  const rawManifest = files.texts["problem.json"];
  const rawReadme = files.texts["README.md"];
  const useFrontmatter = rawManifest === undefined &&
    rawReadme !== undefined && hasFrontmatter(rawReadme);

  if (rawManifest === undefined && !useFrontmatter) {
    findings.push({
      level: "error",
      rule: "must/missing-manifest",
      message: "缺少 problem.json 或带 YAML frontmatter 的 README.md",
      file: "problem.json",
    });
  } else {
    const manifestFile = useFrontmatter ? "README.md" : "problem.json";
    let manifestParsed = false;
    if (!useFrontmatter && rawManifest !== undefined) {
      try {
        const parsed: unknown = JSON.parse(rawManifest);
        if (
          typeof parsed !== "object" || parsed === null || Array.isArray(parsed)
        ) {
          findings.push({
            level: "error",
            rule: "must/manifest-invalid",
            message: "problem.json 顶层必须为 JSON 对象",
            file: "problem.json",
          });
        } else {
          manifest = parsed as Record<string, unknown>;
          manifestParsed = true;
        }
      } catch (err) {
        findings.push({
          level: "error",
          rule: "must/invalid-json",
          message: `problem.json 不是合法 JSON：${(err as Error).message}`,
          file: "problem.json",
        });
      }
    }

    if (useFrontmatter || manifestParsed) {
      const entryBytes: Record<string, Uint8Array> = {};
      for (const name of files.names) {
        const text = files.texts[name];
        entryBytes[name] = text !== undefined
          ? encoder.encode(text)
          : new Uint8Array();
      }
      try {
        const compiled = compileProblemBundle({
          entries: entryBytes,
          forbidSubmissions: false,
          validateManifest: false,
        });
        manifest = compiled.rawManifest;
        kind = manifest.kind;
        compiledEntries = compiled.entries;
        validateBundleManifest(manifest);
        for (const warning of compiled.warnings) {
          findings.push({
            level: "warn",
            rule: warning.includes("judge")
              ? "judge/overridden-by-script"
              : "format/upgrade",
            message: warning,
            file: manifestFile,
          });
        }
        if (
          useFrontmatter &&
          !compiled.statement?.trim() &&
          typeof manifest.description !== "string"
        ) {
          findings.push({
            level: "error",
            rule: "must/missing-statement",
            message: "README.md frontmatter 后缺少题面正文",
            file: "README.md",
          });
        }
      } catch (err) {
        // 尝试从 problem.json 提取 kind 以便继续报齐缺少文件类错误
        if (!useFrontmatter) {
          try {
            kind = upgradeBundleManifest(manifest).manifest.kind;
          } catch {
            // ignore
          }
        }
        findings.push({
          level: "error",
          rule: "must/manifest-invalid",
          message: (err as Error).message,
          file: manifestFile,
        });
      }
    }
  }

  const hasEffectiveFile = (path: string): boolean =>
    files.names.includes(path) ||
    (compiledEntries !== null && Object.hasOwn(compiledEntries, path));

  // 打包必需文件（OI 题使用测试数据，常规 AI 代码题有 hidden.jsonl 时由编译层自动合成 evaluate.py）
  if (kind === "objective") {
    if (!files.names.includes("questions.json")) {
      findings.push({
        level: "error",
        rule: "must/missing-questions",
        message: "客观题套卷缺少 questions.json",
        file: "questions.json",
      });
    } else {
      // 与导入同一校验：字段名、选项与答案格式错误在本地即报出。
      try {
        validateObjectiveQuestions(
          JSON.parse(files.texts["questions.json"] ?? ""),
        );
      } catch (err) {
        findings.push({
          level: "error",
          rule: "must/questions-invalid",
          message: `questions.json 不合法：${(err as Error).message}`,
          file: "questions.json",
        });
      }
    }
  } else if (kind !== "oi" && !hasEffectiveFile("evaluate.py")) {
    findings.push({
      level: "error",
      rule: "must/missing-evaluator",
      message:
        "缺少 evaluate.py（无自定义评测脚本时，常规代码题可提供 hidden.jsonl 自动合成）",
      file: "evaluate.py",
    });
  }

  // OI 题包的配置引用必须在同一个目录中，避免 pack 后才发现输入/答案缺失。
  if (kind === "oi" && isOiRuntimeConfig(manifest.runtime_config)) {
    const runtime = manifest.runtime_config as OiRuntimeConfig;
    const requireFile = (path: string, context: string): void => {
      if (!files.names.includes(path)) {
        findings.push({
          level: "error",
          rule: "must/missing-oi-file",
          message: `${context} 引用的文件不存在：${path}`,
          file: path,
        });
      }
    };
    for (const subtask of runtime.subtasks) {
      for (const testCase of subtask.cases) {
        requireFile(testCase.input, "OI 测试点输入");
        requireFile(testCase.output, "OI 测试点标准答案");
      }
    }
    if (runtime.checker.type === "testlib" && runtime.checker.path) {
      requireFile(runtime.checker.path, "OI testlib checker");
    }
    for (
      const path of [
        ...(runtime.compile_extra_files ?? []),
        ...(runtime.checker_extra_files ?? []),
        ...(runtime.user_extra_files ?? []),
      ]
    ) {
      requireFile(path, "OI extra file");
    }
  }

  findings.push(...runQualityRules({ files, manifest }));

  return {
    findings,
    hasError: findings.some((f) => f.level === "error"),
    hasWarn: findings.some((f) => f.level === "warn"),
  };
}
