/**
 * JudgeTask 跨模块契约校验（动态读取 noj-tests/fixtures/judge-task.schema.json）。
 *
 * 两侧（noj-core TypeScript / noj-judge Rust）共用同一份 JSON Schema 与样例夹具：
 * - `noj-tests/fixtures/judge-task.schema.json`
 * - `noj-tests/fixtures/judge-task.contract.json`
 * - `noj-tests/fixtures/judge-task-oi.contract.json`
 *
 * 编译期通过 `Record<keyof ..., true>` 锁定 TS 接口字段集合，运行期动态读取
 * `judge-task.schema.json` 的 `properties` / `required` / `enum`，确保任一侧
 * 增删改字段而不更新 Schema 时立即在类型检查或单测阶段失败。
 *
 * Rust 侧对应断言见 `noj-judge/tests/judge_task_contract.rs`。
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";
import { prepareJudgeTask } from "../../services/prepare-judge-task.ts";
import {
  buildJudgeTask,
  EVALUATION_PROTOCOL_VERSION,
  JUDGE_TASK_FIELDS,
  type JudgeResourcePool,
  type JudgeSubmissionMode,
  type JudgeTask,
  type JudgeTaskKind,
  type JudgeTaskLlm,
  type JudgeTaskPriority,
} from "../../types/index.ts";
import type {
  EvaluatorRuntime,
  JudgeType,
  OiRuntimeConfig,
  OiSubtask,
  OiTestCase,
  RuntimeConfig,
  SolutionRuntime,
} from "../../../problems/types/runtime-config.ts";
import { JUDGE_RESOURCE_POOLS } from "../../../../shared/mq/judge-queues.ts";
import {
  assertMatchesSchema,
  defNode,
  type JsonSchemaNode,
  validateAgainstSchema,
} from "./_schema-validator.ts";

const FIXTURE_URL = new URL(
  "../../../../../../noj-tests/fixtures/judge-task.contract.json",
  import.meta.url,
);
const OI_FIXTURE_URL = new URL(
  "../../../../../../noj-tests/fixtures/judge-task-oi.contract.json",
  import.meta.url,
);
const SCHEMA_URL = new URL(
  "../../../../../../noj-tests/fixtures/judge-task.schema.json",
  import.meta.url,
);

type RequiredKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? never : K;
}[keyof T];

// 编译期穷举锁定：增删改 TS 接口字段必须同步 Schema 与以下映射。
const TS_JUDGE_TASK_KEY_MAP: Record<keyof JudgeTask, true> = {
  scheduling_version: true,
  resource_pool: true,
  task_kind: true,
  run_id: true,
  attempt_id: true,
  problem_version_id: true,
  evaluation_protocol_version: true,
  self_test_run_id: true,
  submission_id: true,
  problem_id: true,
  user_id: true,
  priority: true,
  submission_mode: true,
  judge_type: true,
  runtime_config: true,
  download_url: true,
  artifact_download_url: true,
  language: true,
  code: true,
  file_name: true,
  rejudge_seq: true,
  llm: true,
};

const TS_JUDGE_TASK_REQUIRED_KEY_MAP: Record<RequiredKeys<JudgeTask>, true> = {
  scheduling_version: true,
  resource_pool: true,
  task_kind: true,
  submission_id: true,
  problem_id: true,
  user_id: true,
  priority: true,
  submission_mode: true,
  judge_type: true,
  runtime_config: true,
  language: true,
  code: true,
};

const TS_LLM_KEY_MAP: Record<keyof JudgeTaskLlm, true> = {
  gateway_url: true,
  eval_token: true,
  provider_id: true,
  allowed_models: true,
  model_map: true,
};

const TS_DUAL_RC_KEY_MAP: Record<keyof RuntimeConfig, true> = {
  evaluator: true,
  solution: true,
};

const TS_EVALUATOR_KEY_MAP: Record<keyof EvaluatorRuntime, true> = {
  image: true,
  command: true,
  time_limit_ms: true,
  memory_limit_mb: true,
  network: true,
  workspace_size_mb: true,
};

const TS_SOLUTION_KEY_MAP: Record<keyof SolutionRuntime, true> = {
  image: true,
  call_timeout_ms: true,
  memory_limit_mb: true,
};

const TS_OI_RC_KEY_MAP: Record<keyof OiRuntimeConfig, true> = {
  self_test: true,
  scoring_version: true,
  backend: true,
  languages: true,
  time_limit_ms: true,
  memory_limit_mb: true,
  checker: true,
  subtasks: true,
  filename: true,
  compile_extra_files: true,
  checker_extra_files: true,
  user_extra_files: true,
};

const TS_OI_SUBTASK_KEY_MAP: Record<keyof OiSubtask, true> = {
  id: true,
  score: true,
  scoring: true,
  depends_on: true,
  time_limit_ms: true,
  memory_limit_mb: true,
  cases: true,
};

const TS_OI_CASE_KEY_MAP: Record<keyof OiTestCase, true> = {
  id: true,
  score: true,
  input: true,
  output: true,
  time_limit_ms: true,
  memory_limit_mb: true,
};

const TS_TASK_KIND_ENUM: Record<JudgeTaskKind, true> = {
  submission: true,
  self_test: true,
};

const TS_PRIORITY_ENUM: Record<JudgeTaskPriority, true> = {
  high: true,
  medium: true,
  low: true,
};

const TS_SUBMISSION_MODE_ENUM: Record<JudgeSubmissionMode, true> = {
  code: true,
  artifact: true,
  prediction: true,
};

const TS_JUDGE_TYPE_ENUM: Record<JudgeType, true> = {
  dual: true,
  oi: true,
};

const TS_RESOURCE_POOL_ENUM: Record<JudgeResourcePool, true> = {
  "oi-native": true,
  ai: true,
};

async function loadJson<T>(url: URL): Promise<T> {
  return JSON.parse(await Deno.readTextFile(url)) as T;
}

async function loadFixture(): Promise<JudgeTask> {
  return await loadJson<JudgeTask>(FIXTURE_URL);
}

async function loadSchema(): Promise<JsonSchemaNode> {
  return await loadJson<JsonSchemaNode>(SCHEMA_URL);
}

Deno.test("JudgeTask Schema: 顶层与嵌套字段及枚举与 TS 类型 100% 双向同步", async () => {
  const schema = await loadSchema();

  assertEquals(
    Object.keys(TS_JUDGE_TASK_KEY_MAP).sort(),
    Object.keys(schema.properties ?? {}).sort(),
    "TS JudgeTask 接口字段集合必须与 judge-task.schema.json properties 一致",
  );
  assertEquals(
    [...JUDGE_TASK_FIELDS].sort(),
    Object.keys(schema.properties ?? {}).sort(),
    "JUDGE_TASK_FIELDS 必须与 judge-task.schema.json properties 一致",
  );
  for (const wireRequired of schema.required ?? []) {
    assert(
      Object.hasOwn(TS_JUDGE_TASK_REQUIRED_KEY_MAP, wireRequired),
      `Schema 必填字段 ${wireRequired} 必须在 TS JudgeTask 中为必填`,
    );
  }
  assertEquals(
    EVALUATION_PROTOCOL_VERSION,
    schema.properties?.evaluation_protocol_version?.const,
  );

  assertEquals(
    Object.keys(TS_LLM_KEY_MAP).sort(),
    Object.keys(defNode(schema, "JudgeTaskLlm").properties ?? {}).sort(),
  );
  assertEquals(
    Object.keys(TS_DUAL_RC_KEY_MAP).sort(),
    Object.keys(defNode(schema, "DualRuntimeConfig").properties ?? {}).sort(),
  );
  assertEquals(
    Object.keys(TS_EVALUATOR_KEY_MAP).sort(),
    Object.keys(defNode(schema, "EvaluatorRuntime").properties ?? {}).sort(),
  );
  assertEquals(
    Object.keys(TS_SOLUTION_KEY_MAP).sort(),
    Object.keys(defNode(schema, "SolutionRuntime").properties ?? {}).sort(),
  );
  assertEquals(
    Object.keys(TS_OI_RC_KEY_MAP).sort(),
    Object.keys(defNode(schema, "OiRuntimeConfig").properties ?? {}).sort(),
  );
  assertEquals(
    Object.keys(TS_OI_SUBTASK_KEY_MAP).sort(),
    Object.keys(defNode(schema, "OiSubtask").properties ?? {}).sort(),
  );
  assertEquals(
    Object.keys(TS_OI_CASE_KEY_MAP).sort(),
    Object.keys(defNode(schema, "OiTestCase").properties ?? {}).sort(),
  );

  assertEquals(
    Object.keys(TS_TASK_KIND_ENUM).sort(),
    [...(defNode(schema, "JudgeTaskKind").enum ?? [])].map(String).sort(),
  );
  assertEquals(
    Object.keys(TS_PRIORITY_ENUM).sort(),
    [...(defNode(schema, "JudgeTaskPriority").enum ?? [])].map(String).sort(),
  );
  assertEquals(
    Object.keys(TS_SUBMISSION_MODE_ENUM).sort(),
    [...(defNode(schema, "JudgeSubmissionMode").enum ?? [])].map(String).sort(),
  );
  assertEquals(
    Object.keys(TS_JUDGE_TYPE_ENUM).sort(),
    [...(defNode(schema, "JudgeType").enum ?? [])].map(String).sort(),
  );
  assertEquals(
    Object.keys(TS_RESOURCE_POOL_ENUM).sort(),
    [...(defNode(schema, "JudgeResourcePool").enum ?? [])].map(String).sort(),
  );
  assertEquals(
    [...JUDGE_RESOURCE_POOLS].sort(),
    [...(defNode(schema, "JudgeResourcePool").enum ?? [])].map(String).sort(),
  );
});

Deno.test("JudgeTask 协议 v3: 初次代码和产物发送序列 0，重测保留显式序列且通过 Schema", async () => {
  const schema = await loadSchema();
  const fixture = await loadFixture();
  for (const artifact of [false, true]) {
    const input = {
      submission_id: "initial-submission",
      problem_id: fixture.problem_id,
      user_id: fixture.user_id,
      priority: fixture.priority,
      submission_mode: (artifact ? "artifact" : "code") as
        | "code"
        | "artifact",
      runtime_config: fixture.runtime_config,
      language: fixture.language,
      code: artifact ? "" : fixture.code,
      attempt_id: "initial-attempt",
      problem_version_id: "published-version",
      ...(artifact
        ? { artifact_download_url: fixture.artifact_download_url }
        : {}),
    };
    const initial = JSON.parse(JSON.stringify(prepareJudgeTask(input)));
    assertMatchesSchema(initial, schema, "prepareJudgeTask submission");
    assertEquals(initial.evaluation_protocol_version, 3);
    assertEquals(initial.task_kind, "submission");
    assertEquals(initial.rejudge_seq, 0);
    assertEquals(initial.run_id, input.attempt_id);
    assertEquals(initial.attempt_id, input.attempt_id);
    assertEquals(
      prepareJudgeTask({ ...input, rejudge_seq: 7 }).rejudge_seq,
      7,
    );
  }
});

Deno.test("JudgeTask 契约: 工厂按 fixture 构造出的消息与 fixture 完全一致且符合 Schema", async () => {
  const schema = await loadSchema();
  const fixture = await loadFixture();
  assertMatchesSchema(fixture, schema, "judge-task.contract.json");

  const built = buildJudgeTask({
    run_id: fixture.run_id,
    task_kind: fixture.task_kind,
    problem_version_id: fixture.problem_version_id,
    evaluation_protocol_version: fixture.evaluation_protocol_version,
    submission_id: fixture.submission_id,
    problem_id: fixture.problem_id,
    user_id: fixture.user_id,
    priority: fixture.priority,
    submission_mode: fixture.submission_mode,
    runtime_config: fixture.runtime_config,
    language: fixture.language,
    code: fixture.code,
    file_name: fixture.file_name,
    download_url: fixture.download_url,
    artifact_download_url: fixture.artifact_download_url,
    rejudge_seq: fixture.rejudge_seq,
    llm: fixture.llm,
  });
  const serialized = JSON.parse(JSON.stringify(built));
  assertEquals(serialized, fixture);
  assertMatchesSchema(serialized, schema, "buildJudgeTask(fixture)");
});

Deno.test("JudgeTask 契约: 字段集合与 Schema 及登记表一致", async () => {
  const schema = await loadSchema();
  const fixture = await loadFixture();
  const built = buildJudgeTask({
    run_id: fixture.run_id,
    task_kind: fixture.task_kind,
    problem_version_id: fixture.problem_version_id,
    evaluation_protocol_version: fixture.evaluation_protocol_version,
    submission_id: fixture.submission_id,
    problem_id: fixture.problem_id,
    user_id: fixture.user_id,
    priority: fixture.priority,
    submission_mode: fixture.submission_mode,
    runtime_config: fixture.runtime_config,
    language: fixture.language,
    code: fixture.code,
    file_name: fixture.file_name,
    download_url: fixture.download_url,
    artifact_download_url: fixture.artifact_download_url,
    rejudge_seq: fixture.rejudge_seq,
    llm: fixture.llm,
  });
  const schemaKeys = Object.keys(schema.properties ?? {});
  assertEquals(
    Object.keys(built).sort(),
    schemaKeys.filter((key) => key !== "self_test_run_id").sort(),
    "JudgeTask 字段集合变化时必须同步 Schema、JUDGE_TASK_FIELDS 与 Rust 结构体",
  );
  assertEquals(
    Object.keys(fixture).sort(),
    schemaKeys.filter((key) => key !== "self_test_run_id").sort(),
    "契约 fixture 必须包含除 self_test_run_id 外的全部字段",
  );
});

Deno.test("JudgeTask 契约: 可选字段缺省时不写入消息体且通过 Schema 基础校验", async () => {
  const schema = await loadSchema();
  const built = buildJudgeTask({
    submission_id: "s",
    problem_id: "p",
    user_id: "u",
    priority: "high",
    submission_mode: "code",
    runtime_config: {
      evaluator: {
        image: "noj-evaluator-python",
        command: "python3 /workspace/evaluate.py",
        time_limit_ms: 1000,
        memory_limit_mb: 256,
      },
      solution: {
        image: "noj-solution-python",
        call_timeout_ms: 500,
        memory_limit_mb: 256,
      },
    },
    language: "python3",
    code: "print(1)",
  });
  const serialized = JSON.parse(JSON.stringify(built));
  assertMatchesSchema(serialized, schema, "minimal buildJudgeTask");
  assertEquals(
    Object.keys(built).sort(),
    Object.keys(TS_JUDGE_TASK_REQUIRED_KEY_MAP).sort(),
  );
  assert(
    !("download_url" in built) && !("llm" in built) &&
      !("artifact_download_url" in built),
    "可选字段缺省时不应出现在消息体中",
  );
});

Deno.test("JudgeTask 契约: prediction / self_test / alias model_map 形态均通过 Schema", async () => {
  const schema = await loadSchema();
  const fixture = await loadFixture();

  // prediction：省略 solution 与 llm，使用 evaluator.workspace_size_mb + network
  const predictionTask = JSON.parse(JSON.stringify(prepareJudgeTask({
    submission_id: fixture.submission_id,
    problem_id: fixture.problem_id,
    user_id: fixture.user_id,
    priority: "medium",
    submission_mode: "prediction",
    runtime_config: {
      evaluator: {
        image: "noj-evaluator-python",
        command: "python3 /workspace/evaluate.py",
        time_limit_ms: 5000,
        memory_limit_mb: 512,
        network: { enabled: false },
        workspace_size_mb: 2048,
      },
    },
    artifact_download_url: fixture.artifact_download_url,
    language: "python3",
    code: "",
    file_name: "prediction.csv",
    attempt_id: fixture.attempt_id,
    problem_version_id: fixture.problem_version_id,
  })));
  assertMatchesSchema(predictionTask, schema, "prediction task");

  // self_test：带 self_test_run_id 且不带 attempt_id，LLM 带 model_map
  const selfTestTask = JSON.parse(JSON.stringify(prepareJudgeTask({
    task_kind: "self_test",
    self_test_run_id: "self-run-1",
    submission_id: "self-test-11111111",
    problem_id: fixture.problem_id,
    user_id: fixture.user_id,
    priority: "medium",
    submission_mode: "code",
    runtime_config: fixture.runtime_config,
    language: "python3",
    code: "print(1)",
    problem_version_id: fixture.problem_version_id,
    llm: {
      ...fixture.llm!,
      model_map: { fast: "qwen-plus" },
    },
  })));
  assertMatchesSchema(selfTestTask, schema, "self_test task with model_map");
  assertEquals(
    new Set([
      ...Object.keys(fixture),
      ...Object.keys(selfTestTask),
    ]),
    new Set(Object.keys(schema.properties ?? {})),
  );

  // 负例：未知字段或自测混入 attempt_id 必须被 Schema 拒绝
  assert(
    validateAgainstSchema({ ...fixture, unknown_field: 1 }, schema).length > 0,
  );
  assert(
    validateAgainstSchema({ ...selfTestTask, attempt_id: "bad" }, schema)
      .length > 0,
  );
});

Deno.test("buildJudgeTask: 存量 WASM runtime_config 向后兼容归一化为 native 与 oi-native", () => {
  const built = buildJudgeTask({
    submission_id: "s",
    problem_id: "p",
    user_id: "u",
    priority: "medium" as const,
    submission_mode: "code" as const,
    language: "cc",
    code: "int main(){}",
    runtime_config: {
      backend: "wasm",
      languages: ["cc"],
      time_limit_ms: 1000,
      memory_limit_mb: 256,
      checker: { type: "default" },
      subtasks: [{
        id: "all",
        score: 100,
        cases: [{ input: "1.in", output: "1.out" }],
      }],
    } as unknown as JudgeTask["runtime_config"],
  });
  assertEquals(built.resource_pool, "oi-native");
  assertEquals((built.runtime_config as { backend: string }).backend, "native");
  assertEquals("oi_cost_profile" in built, false);
});

Deno.test("JudgeTask 契约: OI 原生任务与契约及 Schema 一致", async () => {
  const schema = await loadSchema();
  const fixture = await loadJson<JudgeTask>(OI_FIXTURE_URL);
  assertMatchesSchema(fixture, schema, "judge-task-oi.contract.json");

  const built = buildJudgeTask(fixture);
  const serialized = JSON.parse(JSON.stringify(built));
  assertEquals(serialized, fixture);
  assertMatchesSchema(serialized, schema, "buildJudgeTask(oiFixture)");
  assertEquals(
    new Set([...Object.keys(await loadFixture()), ...Object.keys(fixture)]),
    new Set(
      Object.keys(schema.properties ?? {}).filter((key) =>
        key !== "self_test_run_id"
      ),
    ),
  );
});
