/**
 * JudgeResult 跨模块契约校验（动态读取 noj-tests/fixtures/judge-result.schema.json）。
 *
 * 两侧（noj-core TypeScript / noj-judge Rust）共用同一份 JSON Schema 与样例夹具：
 * - `noj-tests/fixtures/judge-result.schema.json`
 * - `noj-tests/fixtures/judge-result.contract.json`
 *
 * 编译期通过 `Record<keyof JudgeResult, true>` 锁定 TS 接口字段集与必填项，
 * 运行期动态比对 `judge-result.schema.json` 的 `properties` / `required` / `enum`，
 * 并验证消费端归一逻辑（`sanitizeJudgeResult` / `sanitizeJudgeDetails` / `verdict`）。
 *
 * Rust 侧对应断言见 `noj-judge/tests/judge_result_contract.rs`。
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";
import { sanitizeJudgeDetails } from "../../mq/consumer.ts";
import {
  OI_VERDICTS,
  type OiVerdict,
  projectOiDetails,
  projectOiSelfTestDetails,
} from "../../services/submissions/oi-details.ts";
import {
  ALLOWED_JUDGE_STATUSES,
  isValidGradedScore,
  sanitizeJudgeResult,
} from "../../services/submissions/sanitize-judge-result.ts";
import {
  deriveResultKind,
  isAcceptedResult,
  PLATFORM_ERROR_STATUSES,
} from "../../../../shared/versioning/verdict.ts";
import type { AttemptResultKind } from "../../../../shared/versioning/types.ts";
import {
  EVALUATION_PROTOCOL_VERSION,
  type JudgeResult,
  type JudgeTaskKind,
} from "../../types/index.ts";
import {
  assertMatchesSchema,
  defNode,
  type JsonSchemaNode,
  validateAgainstSchema,
} from "./_schema-validator.ts";

const SCHEMA_URL = new URL(
  "../../../../../../noj-tests/fixtures/judge-result.schema.json",
  import.meta.url,
);
const FIXTURE_URL = new URL(
  "../../../../../../noj-tests/fixtures/judge-result.contract.json",
  import.meta.url,
);

type RequiredKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? never : K;
}[keyof T];

// 编译期穷举锁定：增删改 TS JudgeResult 字段或必填性必须同步 Schema。
const TS_JUDGE_RESULT_KEY_MAP: Record<keyof JudgeResult, true> = {
  submission_id: true,
  status: true,
  score: true,
  output: true,
  details: true,
  time_ms: true,
  memory_kb: true,
  rejudge_seq: true,
  task_kind: true,
  evaluation_protocol_version: true,
  attempt_id: true,
  run_id: true,
  self_test_run_id: true,
  problem_version_id: true,
  result_kind: true,
};

const TS_JUDGE_RESULT_REQUIRED_KEY_MAP: Record<
  RequiredKeys<JudgeResult>,
  true
> = {
  submission_id: true,
  status: true,
  score: true,
  output: true,
  details: true,
};

const TS_TASK_KIND_ENUM: Record<JudgeTaskKind, true> = {
  submission: true,
  self_test: true,
};

const TS_RESULT_KIND_ENUM: Record<AttemptResultKind, true> = {
  graded: true,
  platform_error: true,
};

const TS_OI_VERDICT_ENUM: Record<OiVerdict, true> = {
  AC: true,
  WA: true,
  TLE: true,
  MLE: true,
  OLE: true,
  RE: true,
  CE: true,
  SE: true,
  FE: true,
  IGN: true,
};

async function loadJson<T>(url: URL): Promise<T> {
  return JSON.parse(await Deno.readTextFile(url)) as T;
}

Deno.test("JudgeResult Schema: 字段、必填项与枚举与 TS 消费端 100% 双向同步", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);

  assertEquals(
    Object.keys(TS_JUDGE_RESULT_KEY_MAP).sort(),
    Object.keys(schema.properties ?? {}).sort(),
    "TS JudgeResult 字段集合必须与 judge-result.schema.json properties 一致",
  );
  assertEquals(
    Object.keys(TS_JUDGE_RESULT_REQUIRED_KEY_MAP).sort(),
    [...(schema.required ?? [])].sort(),
    "TS JudgeResult 必填字段必须与 judge-result.schema.json required 一致",
  );
  assertEquals(
    EVALUATION_PROTOCOL_VERSION,
    schema.properties?.evaluation_protocol_version?.const,
  );

  assertEquals(
    [...ALLOWED_JUDGE_STATUSES].sort(),
    [...(defNode(schema, "JudgeStatus").enum ?? [])].map(String).sort(),
    "ALLOWED_JUDGE_STATUSES 必须与 schema JudgeStatus.enum 一致",
  );
  assertEquals(
    [...PLATFORM_ERROR_STATUSES],
    [...(defNode(schema, "PlatformErrorStatus").enum ?? [])].map(String),
    "PLATFORM_ERROR_STATUSES 必须与 schema PlatformErrorStatus.enum 逐项一致",
  );
  assertEquals(
    [...OI_VERDICTS],
    [...(defNode(schema, "OiVerdict").enum ?? [])].map(String),
    "OI_VERDICTS 必须与 schema OiVerdict.enum 一致",
  );
  assertEquals(
    Object.keys(TS_OI_VERDICT_ENUM).sort(),
    [...(defNode(schema, "OiVerdict").enum ?? [])].map(String).sort(),
  );
  assertEquals(
    Object.keys(TS_TASK_KIND_ENUM).sort(),
    [...(defNode(schema, "JudgeTaskKind").enum ?? [])].map(String).sort(),
  );
  assertEquals(
    Object.keys(TS_RESULT_KIND_ENUM).sort(),
    [...(defNode(schema, "ResultKind").enum ?? [])].map(String).sort(),
  );
});

Deno.test("JudgeResult 契约: 共享结果夹具通过 Schema 校验且消费端往返无失真", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);
  const fixture = await loadJson<JudgeResult>(FIXTURE_URL);

  assertMatchesSchema(fixture, schema, "judge-result.contract.json");

  const { result: sanitized, adjustments } = sanitizeJudgeResult(fixture);
  assertEquals(adjustments, [], "共享结果夹具不得触发归一修正");
  assertEquals(JSON.parse(JSON.stringify(sanitized)), fixture);

  const sanitizedDetails = sanitizeJudgeDetails(fixture.details);
  assertEquals(sanitizedDetails, fixture.details);

  assertEquals(isValidGradedScore(fixture.score), true);
  assertEquals(
    isAcceptedResult({
      status: fixture.status,
      score: fixture.score,
      details: fixture.details,
    }),
    true,
  );
  assertEquals(deriveResultKind(fixture.status), fixture.result_kind);
});

Deno.test("JudgeResult 契约: self_test / OI / platform_error / details=null 形态与 Schema 负例", async () => {
  const schema = await loadJson<JsonSchemaNode>(SCHEMA_URL);
  const fixture = await loadJson<JudgeResult>(FIXTURE_URL);

  // self_test 结果：携带 self_test_run_id，不携带 attempt_id
  const selfTestResult: JudgeResult = {
    submission_id: "self-test-11111111",
    status: "finished",
    score: 10000,
    output: "ok",
    details: { cases: [] },
    rejudge_seq: 0,
    task_kind: "self_test",
    run_id: "77777777-7777-4777-8777-777777777777",
    self_test_run_id: "77777777-7777-4777-8777-777777777777",
    problem_version_id: fixture.problem_version_id,
    evaluation_protocol_version: 3,
    result_kind: "graded",
  };
  assertMatchesSchema(
    JSON.parse(JSON.stringify(selfTestResult)),
    schema,
    "self_test result",
  );

  // OI 结果：含 details.oi 且与 projectOiDetails / projectOiSelfTestDetails 兼容
  const oiResult: JudgeResult = {
    ...fixture,
    score: 10000,
    details: {
      oi_status: "AC",
      scoring_version: 2,
      subtasks: [
        {
          id: "all",
          score: 10000,
          max_score: 10000,
          status: "AC",
          cases: [
            {
              case_id: "1",
              input: "testdata/1.in",
              status: "AC",
              time_ms: 10,
              memory_kb: 2048,
              stdout: "3\n",
            },
          ],
        },
      ],
      oi: {
        verdict: "AC",
        scoring_version: 2,
        backend: "native",
        score: 10000,
        max_score: 10000,
        subtasks: [
          {
            id: "all",
            score: 10000,
            max_score: 10000,
            status: "AC",
            cases: [
              {
                case_id: "1",
                input: "testdata/1.in",
                status: "AC",
                time_ms: 10,
                memory_kb: 2048,
                stdout: "3\n",
              },
            ],
          },
        ],
      },
    },
  };
  assertMatchesSchema(oiResult, schema, "oi result");
  const projectedSubmissionOi = projectOiDetails(oiResult.details.oi);
  const projectedSelfTestOi = projectOiSelfTestDetails(oiResult.details.oi);
  assertEquals(projectedSubmissionOi.verdict, "AC");
  assertEquals(
    (projectedSelfTestOi.subtasks as Array<
      { cases: Array<{ stdout?: string }> }
    >)[0]
      .cases[0].stdout,
    "3\n",
  );

  // 平台错误 + dual/result.rs 缺失 details 时回传 null 的兼容路径
  const platformErrorWithNullDetails = {
    ...fixture,
    status: "error",
    score: 0,
    details: null,
    result_kind: "platform_error",
  };
  assertMatchesSchema(
    platformErrorWithNullDetails,
    schema,
    "platform_error with null details",
  );
  assertEquals(
    sanitizeJudgeDetails(
      (platformErrorWithNullDetails.details ?? {}) as Record<string, unknown>,
    ),
    {},
  );

  // 负例：缺失必填字段、未知字段、非法状态、越界分数、协议 v3 封套冲突
  for (const key of schema.required ?? []) {
    const missing = { ...fixture } as Record<string, unknown>;
    delete missing[key];
    assert(
      validateAgainstSchema(missing, schema).length > 0,
      `缺失必填字段 ${key} 必须被拒绝`,
    );
  }
  assert(
    validateAgainstSchema({ ...fixture, extra_field: true }, schema).length > 0,
  );
  assert(
    validateAgainstSchema({ ...fixture, status: "UnknownStatus" }, schema)
      .length > 0,
  );
  assert(
    validateAgainstSchema({ ...fixture, score: 10001 }, schema).length > 0,
  );
  assert(
    validateAgainstSchema(
      { ...selfTestResult, attempt_id: "should-not-exist" },
      schema,
    ).length > 0,
  );
});
