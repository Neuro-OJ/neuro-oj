/**
 * Judge canary 预检模块：独立题包导入 → 发布 → 提交正确解 → 等待 attempt 完成。
 *
 * 由 `scripts/test-runner.ts` 在运行前调用一次，将证据写入运行清单，
 * 子测试通过 `validateJudgeCanaryManifest()` 校验清单，不再各自重复探测。
 */
import {
  buildProblemBundle,
  problemBundleForm,
} from "../fixtures/problem-bundle.ts";
import { WaitHttpError, waitUntil } from "../fixtures/wait.ts";
import { measurePhase } from "../../scripts/lib/test-timing.ts";

/** Judge canary 证据（与 e2e/helper.ts 的读取校验结构一致）。 */
export interface JudgeCanaryEvidence {
  runId: string;
  submissionId: string;
  attemptId: string;
  result: string;
}

/** canary 提交是否已可判定（完成或失败）。 */
export interface CanarySubmissionData {
  status?: string;
  result?: { status?: string; score?: number } | null;
  latest_attempt?: {
    attempt_id?: string;
    state?: string;
    result_kind?: string | null;
    score?: number;
  } | null;
  judge_started_at?: string | null;
}

export function canarySubmissionReady(data: CanarySubmissionData): boolean {
  if (data.status === "error") return true;
  if (data.status !== "finished") return false;
  const attempt = data.latest_attempt;
  return Boolean(
    attempt && attempt.state === "finished" &&
      attempt.result_kind === "graded",
  );
}

/** canary 题包评测脚本：独立于样例题，只验证 solve("1 2") == "3"。 */
const CANARY_EVALUATOR = `import json
from noj_evaluator_sdk.runner import SolutionRunner

runner = SolutionRunner()
try:
    actual = str(runner.call("solve", "1 2")).strip()
    accepted = actual == "3"
    result = {
        "score": 100 if accepted else 0,
        "details": {"actual": actual, "expected": "3"},
    }
except Exception as error:
    result = {"score": 0, "details": {"error": str(error)}}
finally:
    runner.close()

print("---RESULT---")
print(json.dumps(result))
`;

const CANARY_SOLUTION = `def solve(input_str: str) -> str:
    a, b = map(int, input_str.split())
    return str(a + b)`;

function canaryBundleFiles(runId: string): Record<string, string> {
  return {
    "problem.json": JSON.stringify({
      format_version: 2,
      title: `E2E Judge Canary ${runId}`,
      difficulty: "easy",
      runtime_config: {
        evaluator: {
          image: "noj-evaluator-python",
          time_limit_ms: 5000,
          memory_limit_mb: 512,
        },
        solution: {
          image: "noj-solution-python",
          call_timeout_ms: 5000,
          memory_limit_mb: 512,
        },
      },
    }),
    "statement.md":
      `# E2E Judge Canary\n\n## 样例输入 1\n\`\`\`\n1 2\n\`\`\`\n\n## 样例输出 1\n\`\`\`\n3\n\`\`\`\n`,
    "evaluate.py": CANARY_EVALUATOR,
    "visible.jsonl": '{"input": "1 2", "output": "3"}\n',
  };
}

/**
 * 执行一次 Judge canary。
 *
 * 只跑一次：独立题包导入 → 发布 → 提交正确解 → 等待 attempt 完成。
 * 任何一步失败都抛出，由 test-runner 写入失败清单并终止（不执行 child）。
 */
export async function runJudgeCanary(
  runId: string,
): Promise<JudgeCanaryEvidence> {
  const helper = await import("../e2e/helper.ts");
  await helper.waitForServer();
  const adminToken = await measurePhase(
    "account preparation",
    () => helper.getAdminToken(),
  );
  const archive = await measurePhase(
    "bundle build",
    () => Promise.resolve(buildProblemBundle(canaryBundleFiles(runId))),
  );
  const form = problemBundleForm(archive, `judge-canary-${runId}.zip`);
  const importRes = await fetch(
    `${helper.BASE_URL}/api/v1/domains/main/problems/import-bundle`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: form,
    },
  );
  const importBody = await importRes.json().catch(() => null) as {
    data?: { problem_id?: string };
  } | null;
  const problemId = importBody?.data?.problem_id;
  if (!problemId) {
    throw new Error(
      `Judge canary 题包导入失败：${importRes.status} ${
        JSON.stringify(importBody)
      }`,
    );
  }
  const versionId = await helper.publishProblemVersion(
    adminToken,
    problemId,
    "e2e judge canary",
  );
  const submissionId = await helper.submitCode(
    adminToken,
    problemId,
    CANARY_SOLUTION,
    "python3",
    versionId,
  );
  const data = await measurePhase(
    "submission wait",
    () =>
      waitUntil(
        async (signal) => {
          const res = await fetch(
            `${helper.BASE_URL}/api/v1/submissions/${submissionId}`,
            {
              headers: { Authorization: `Bearer ${adminToken}` },
              signal,
            },
          );
          if (!res.ok) {
            throw new WaitHttpError(
              res.status,
              `读取 canary 提交失败：${res.status}`,
            );
          }
          const body = await res.json() as { data?: CanarySubmissionData };
          return body.data ?? {};
        },
        canarySubmissionReady,
        {
          timeoutMs: 180000,
          resourceId: `Judge canary 提交 ${submissionId}`,
          describe: (value) =>
            `status=${value.status ?? "?"} attempt=${
              value.latest_attempt?.state ?? "(无)"
            }`,
        },
      ),
  );
  const attempt = data.latest_attempt;
  if (data.status !== "finished" || !attempt) {
    throw new Error(
      `Judge canary 未正常完成：status=${data.status ?? "?"}，attempt=${
        JSON.stringify(attempt ?? null)
      }`,
    );
  }
  if (
    attempt.state !== "finished" || attempt.result_kind !== "graded" ||
    (attempt.score ?? data.result?.score ?? 0) <= 0
  ) {
    throw new Error(
      `Judge canary 结果不符合预期：${JSON.stringify(attempt)}`,
    );
  }
  const attemptId = attempt.attempt_id;
  if (!attemptId) {
    throw new Error(
      "Judge canary 提交没有 attempt ID（无法证明被 Judge 领取）",
    );
  }
  console.log(
    `  ✓ Judge canary 完成：submission=${submissionId.slice(0, 8)} attempt=${
      attemptId.slice(0, 8)
    } score=${attempt.score ?? data.result?.score}`,
  );
  return { runId, submissionId, attemptId, result: "finished" };
}
