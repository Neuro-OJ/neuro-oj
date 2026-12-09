// JudgeTask 跨模块契约校验（动态读取 noj-tests/fixtures/judge-task.schema.json）。
//
// 两侧（noj-core TypeScript / noj-judge Rust）共用同一份 JSON Schema 与样例夹具：
// - noj-tests/fixtures/judge-task.schema.json
// - noj-tests/fixtures/judge-task.contract.json
// - noj-tests/fixtures/judge-task-oi.contract.json
//
// 本测试从 schema 动态提取顶层/嵌套 properties、required 与 enum，并与实际
// Rust 结构体序列化输出双向断言；任一侧增删改字段而未同步 Schema 都会立即失败。

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use serde_json::{json, Value};

use noj_judge::oi::{
    OiBackend, OiCase, OiChecker, OiCheckerType, OiLanguage, OiRuntimeConfig, OiScoring,
    OiSelfTestConfig, OiSubtask,
};
use noj_judge::types::{
    EvaluatorNetwork, EvaluatorRuntime, JudgeRuntimeConfig, JudgeTask, JudgeTaskLlm, RuntimeConfig,
    SolutionRuntime, EVALUATION_PROTOCOL_VERSION,
};

fn repo_path(relative: &str) -> PathBuf {
    // 集成测试的 cwd 是 crate 根（noj-judge）
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative)
}

fn load_json(relative: &str) -> Value {
    let raw = fs::read_to_string(repo_path(relative))
        .unwrap_or_else(|e| panic!("读取 {relative} 失败: {e}"));
    serde_json::from_str(&raw).unwrap_or_else(|e| panic!("{relative} 不是合法 JSON: {e}"))
}

fn load_schema() -> Value {
    load_json("../noj-tests/fixtures/judge-task.schema.json")
}

fn load_fixture() -> Value {
    load_json("../noj-tests/fixtures/judge-task.contract.json")
}

fn load_oi_fixture() -> Value {
    load_json("../noj-tests/fixtures/judge-task-oi.contract.json")
}

fn sorted_object_keys(value: &Value) -> BTreeSet<String> {
    value
        .as_object()
        .expect("期望 JSON 对象")
        .keys()
        .cloned()
        .collect()
}

fn schema_property_keys(schema: &Value) -> BTreeSet<String> {
    sorted_object_keys(
        schema
            .get("properties")
            .expect("schema 节点缺少 properties 对象"),
    )
}

fn def_property_keys(root_schema: &Value, def_name: &str) -> BTreeSet<String> {
    let def = root_schema
        .get("$defs")
        .and_then(|d| d.get(def_name))
        .unwrap_or_else(|| panic!("schema 缺少 $defs.{def_name}"));
    schema_property_keys(def)
}

fn schema_required_keys(schema: &Value) -> BTreeSet<String> {
    schema
        .get("required")
        .and_then(Value::as_array)
        .expect("schema 缺少 required 数组")
        .iter()
        .map(|v| v.as_str().expect("required 项必须是字符串").to_string())
        .collect()
}

fn string_enum(schema_node: &Value) -> BTreeSet<String> {
    schema_node
        .get("enum")
        .and_then(Value::as_array)
        .expect("schema 节点缺少 enum 数组")
        .iter()
        .map(|v| v.as_str().expect("enum 项必须是字符串").to_string())
        .collect()
}

fn resolve_ref<'a>(root_schema: &'a Value, reference: &str) -> Result<&'a Value, String> {
    let rest = reference
        .strip_prefix("#/")
        .ok_or_else(|| format!("不支持的 $ref: {reference}"))?;
    let mut cur = root_schema;
    for seg in rest.split('/') {
        cur = cur
            .get(seg)
            .ok_or_else(|| format!("无法解析 $ref 片段 {seg} ({reference})"))?;
    }
    Ok(cur)
}

fn matches_type(value: &Value, expected: &str) -> bool {
    match expected {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "number" => value.is_number(),
        "integer" => match value {
            Value::Number(n) => {
                n.is_i64()
                    || n.is_u64()
                    || n.as_f64()
                        .is_some_and(|f| f.is_finite() && f.fract() == 0.0)
            }
            _ => false,
        },
        _ => false,
    }
}

fn validate_against_schema(value: &Value, schema: &Value) -> Result<(), String> {
    validate_node(value, schema, schema, "$")
}

fn validate_node(
    value: &Value,
    schema: &Value,
    root_schema: &Value,
    path: &str,
) -> Result<(), String> {
    if let Some(ref_str) = schema.get("$ref").and_then(Value::as_str) {
        let target = resolve_ref(root_schema, ref_str)?;
        validate_node(value, target, root_schema, path)?;
    }

    if let Some(not_schema) = schema.get("not") {
        if validate_node(value, not_schema, root_schema, path).is_ok() {
            return Err(format!("{path}: 不应满足 not 子 schema"));
        }
    }

    if let Some(all_of) = schema.get("allOf").and_then(Value::as_array) {
        for sub in all_of {
            validate_node(value, sub, root_schema, path)?;
        }
    }

    if let Some(one_of) = schema.get("oneOf").and_then(Value::as_array) {
        let mut matched = 0usize;
        let mut errors = Vec::new();
        for sub in one_of {
            match validate_node(value, sub, root_schema, path) {
                Ok(()) => matched += 1,
                Err(e) => errors.push(e),
            }
        }
        if matched != 1 {
            return Err(format!(
                "{path}: oneOf 必须精确匹配 1 个分支（实际匹配 {matched} 个）: {}",
                errors.join("; ")
            ));
        }
    }

    if let Some(if_schema) = schema.get("if") {
        if validate_node(value, if_schema, root_schema, path).is_ok() {
            if let Some(then_schema) = schema.get("then") {
                validate_node(value, then_schema, root_schema, path)?;
            }
        } else if let Some(else_schema) = schema.get("else") {
            validate_node(value, else_schema, root_schema, path)?;
        }
    }

    if let Some(c) = schema.get("const") {
        if value != c {
            return Err(format!("{path}: 期望常量 {c}，实际 {value}"));
        }
    }

    if let Some(enum_vals) = schema.get("enum").and_then(Value::as_array) {
        if !enum_vals.contains(value) {
            return Err(format!("{path}: 值 {value} 不在 enum {enum_vals:?} 内"));
        }
    }

    if let Some(ty) = schema.get("type") {
        let ok = match ty {
            Value::String(s) => matches_type(value, s),
            Value::Array(arr) => arr
                .iter()
                .filter_map(Value::as_str)
                .any(|s| matches_type(value, s)),
            _ => false,
        };
        if !ok {
            return Err(format!("{path}: 类型期望 {ty}，实际 {value}"));
        }
    }

    if let Some(s) = value.as_str() {
        if let Some(min_len) = schema.get("minLength").and_then(Value::as_u64) {
            if (s.chars().count() as u64) < min_len {
                return Err(format!("{path}: 字符串长度小于 minLength={min_len}"));
            }
        }
    }

    if let Some(num) = value.as_f64() {
        if let Some(min) = schema.get("minimum").and_then(Value::as_f64) {
            if num < min {
                return Err(format!("{path}: 数值 {num} < minimum {min}"));
            }
        }
        if let Some(excl_min) = schema.get("exclusiveMinimum").and_then(Value::as_f64) {
            if num <= excl_min {
                return Err(format!("{path}: 数值 {num} <= exclusiveMinimum {excl_min}"));
            }
        }
        if let Some(max) = schema.get("maximum").and_then(Value::as_f64) {
            if num > max {
                return Err(format!("{path}: 数值 {num} > maximum {max}"));
            }
        }
    }

    if let Some(arr) = value.as_array() {
        if let Some(min_items) = schema.get("minItems").and_then(Value::as_u64) {
            if (arr.len() as u64) < min_items {
                return Err(format!("{path}: 数组元素数小于 minItems={min_items}"));
            }
        }
        if let Some(item_schema) = schema.get("items") {
            for (idx, item) in arr.iter().enumerate() {
                validate_node(item, item_schema, root_schema, &format!("{path}[{idx}]"))?;
            }
        }
    }

    if let Some(obj) = value.as_object() {
        if let Some(required) = schema.get("required").and_then(Value::as_array) {
            for req in required {
                let key = req.as_str().ok_or("required 项非字符串")?;
                if !obj.contains_key(key) {
                    return Err(format!("{path}: 缺少必填字段 {key}"));
                }
            }
        }
        let props = schema.get("properties").and_then(Value::as_object);
        let addl = schema.get("additionalProperties");
        for (k, v) in obj {
            let child_path = format!("{path}.{k}");
            if let Some(prop_schema) = props.and_then(|p| p.get(k)) {
                validate_node(v, prop_schema, root_schema, &child_path)?;
            } else if let Some(addl_schema) = addl {
                match addl_schema {
                    Value::Bool(false) => {
                        return Err(format!("{path}: 存在未知字段 {k}"));
                    }
                    Value::Bool(true) => {}
                    Value::Object(_) => {
                        validate_node(v, addl_schema, root_schema, &child_path)?;
                    }
                    _ => {}
                }
            }
        }
    }

    Ok(())
}

fn full_dual_submission_task() -> JudgeTask {
    JudgeTask {
        scheduling_version: Some(1),
        resource_pool: Some("ai".to_string()),
        task_kind: Some("submission".to_string()),
        run_id: Some("55555555-5555-4555-8555-555555555555".to_string()),
        attempt_id: Some("55555555-5555-4555-8555-555555555555".to_string()),
        problem_version_id: Some("66666666-6666-4666-8666-666666666666".to_string()),
        evaluation_protocol_version: Some(EVALUATION_PROTOCOL_VERSION),
        self_test_run_id: None,
        submission_id: "11111111-1111-4111-8111-111111111111".to_string(),
        problem_id: "22222222-2222-4222-8222-222222222222".to_string(),
        user_id: "33333333-3333-4333-8333-333333333333".to_string(),
        priority: "medium".to_string(),
        submission_mode: "artifact".to_string(),
        judge_type: "dual".to_string(),
        download_url: Some(
            "noj-download://base64/?content=UEsDBBQAAAAI&checksum_sha256=abc123".to_string(),
        ),
        artifact_download_url: Some(
            "noj-download://s3?url=https%3A%2F%2Fminio%2Fartifact.zip&checksum_sha256=def456"
                .to_string(),
        ),
        runtime_config: JudgeRuntimeConfig::Dual(RuntimeConfig {
            evaluator: EvaluatorRuntime {
                image: "noj-evaluator-python".to_string(),
                command: "python3 /workspace/evaluate.py".to_string(),
                time_limit_ms: 5000,
                memory_limit_mb: 512,
                network: Some(EvaluatorNetwork { enabled: false }),
                workspace_size_mb: Some(1024),
            },
            solution: Some(SolutionRuntime {
                image: "noj-solution-python".to_string(),
                call_timeout_ms: 2000,
                memory_limit_mb: 512,
            }),
        }),
        language: "python3".to_string(),
        code: "print('hello')".to_string(),
        file_name: Some("main.py".to_string()),
        rejudge_seq: Some(1),
        llm: Some(JudgeTaskLlm {
            gateway_url: "http://llm-gateway:8001".to_string(),
            eval_token: "eval-token-abc".to_string(),
            provider_id: "44444444-4444-4444-8444-444444444444".to_string(),
            allowed_models: vec!["qwen-plus".to_string(), "gpt-4o-mini".to_string()],
        }),
    }
}

fn full_oi_self_test_task() -> JudgeTask {
    JudgeTask {
        scheduling_version: Some(1),
        resource_pool: Some("oi-native".to_string()),
        task_kind: Some("self_test".to_string()),
        run_id: Some("77777777-7777-4777-8777-777777777777".to_string()),
        attempt_id: None,
        problem_version_id: Some("66666666-6666-4666-8666-666666666666".to_string()),
        evaluation_protocol_version: Some(EVALUATION_PROTOCOL_VERSION),
        self_test_run_id: Some("77777777-7777-4777-8777-777777777777".to_string()),
        submission_id: "self-test-11111111-1111-4111-8111-111111111111".to_string(),
        problem_id: "22222222-2222-4222-8222-222222222222".to_string(),
        user_id: "33333333-3333-4333-8333-333333333333".to_string(),
        priority: "high".to_string(),
        submission_mode: "code".to_string(),
        judge_type: "oi".to_string(),
        download_url: Some(
            "noj-download://base64/?content=UEsDBBQAAAAI&checksum_sha256=abc123".to_string(),
        ),
        artifact_download_url: None,
        runtime_config: JudgeRuntimeConfig::Oi(OiRuntimeConfig {
            self_test: Some(OiSelfTestConfig {
                no_compare_inputs: vec!["sample/1.in".to_string()],
            }),
            scoring_version: Some(2),
            backend: OiBackend::Native,
            languages: vec![OiLanguage::C, OiLanguage::Cpp],
            time_limit_ms: 1000,
            memory_limit_mb: 256,
            checker: OiChecker {
                kind: OiCheckerType::Testlib,
                path: Some("checker.cpp".to_string()),
            },
            subtasks: vec![OiSubtask {
                id: "all".to_string(),
                score: 100.0,
                scoring: OiScoring::Min,
                depends_on: vec![],
                time_limit_ms: Some(1000),
                memory_limit_mb: Some(256),
                cases: vec![OiCase {
                    id: Some("case1".to_string()),
                    score: Some(100.0),
                    input: "testdata/1.in".to_string(),
                    output: "testdata/1.out".to_string(),
                    time_limit_ms: Some(1000),
                    memory_limit_mb: Some(256),
                }],
            }],
            filename: Some("aplusb".to_string()),
            compile_extra_files: vec![],
            checker_extra_files: vec![],
            user_extra_files: vec![],
        }),
        language: "cc".to_string(),
        code: "int main() { return 0; }".to_string(),
        file_name: Some("main.cpp".to_string()),
        rejudge_seq: Some(0),
        llm: None,
    }
}

#[test]
fn judge_task_schema_matches_rust_structs_bidirectionally() {
    let schema = load_schema();

    // 1. 顶层字段全集：Rust JudgeTask（提交 + 自测联合序列化）与 schema.properties 完全一致
    let dual_val = serde_json::to_value(full_dual_submission_task()).unwrap();
    let oi_val = serde_json::to_value(full_oi_self_test_task()).unwrap();

    let mut rust_top_keys = sorted_object_keys(&dual_val);
    rust_top_keys.extend(sorted_object_keys(&oi_val));
    assert_eq!(
        rust_top_keys,
        schema_property_keys(&schema),
        "JudgeTask 顶层 wire 字段集合与 judge-task.schema.json 不一致"
    );

    // 2. 协议版本号一致
    assert_eq!(
        schema["properties"]["evaluation_protocol_version"]["const"]
            .as_u64()
            .unwrap(),
        u64::from(EVALUATION_PROTOCOL_VERSION)
    );

    // 3. 嵌套双容器 / prediction 配置字段与 schema $defs 完全一致
    assert_eq!(
        sorted_object_keys(&dual_val["runtime_config"]),
        def_property_keys(&schema, "DualRuntimeConfig")
    );
    assert_eq!(
        sorted_object_keys(&dual_val["runtime_config"]["evaluator"]),
        def_property_keys(&schema, "EvaluatorRuntime")
    );
    assert_eq!(
        sorted_object_keys(&dual_val["runtime_config"]["evaluator"]["network"]),
        def_property_keys(&schema, "EvaluatorNetwork")
    );
    assert_eq!(
        sorted_object_keys(&dual_val["runtime_config"]["solution"]),
        def_property_keys(&schema, "SolutionRuntime")
    );

    // 4. LLM 字段：core 侧另有可选 model_map（judge 忽略），其余 4 字段必须严格一致
    let mut llm_schema_keys = def_property_keys(&schema, "JudgeTaskLlm");
    assert!(llm_schema_keys.remove("model_map"));
    assert_eq!(sorted_object_keys(&dual_val["llm"]), llm_schema_keys);

    // 5. 嵌套 OI 配置字段与 schema $defs 完全一致
    assert_eq!(
        sorted_object_keys(&oi_val["runtime_config"]),
        def_property_keys(&schema, "OiRuntimeConfig")
    );
    assert_eq!(
        sorted_object_keys(&oi_val["runtime_config"]["self_test"]),
        def_property_keys(&schema, "OiSelfTestConfig")
    );
    assert_eq!(
        sorted_object_keys(&oi_val["runtime_config"]["checker"]),
        def_property_keys(&schema, "OiChecker")
    );
    assert_eq!(
        sorted_object_keys(&oi_val["runtime_config"]["subtasks"][0]),
        def_property_keys(&schema, "OiSubtask")
    );
    assert_eq!(
        sorted_object_keys(&oi_val["runtime_config"]["subtasks"][0]["cases"][0]),
        def_property_keys(&schema, "OiTestCase")
    );

    // 6. 枚举值与 Rust 类型反序列化双向对齐
    for b in string_enum(&schema["$defs"]["OiRuntimeConfig"]["properties"]["backend"]) {
        serde_json::from_value::<OiBackend>(json!(b))
            .unwrap_or_else(|e| panic!("OiBackend 无法反序列化 {b}: {e}"));
    }
    for lang in string_enum(&schema["$defs"]["OiRuntimeConfig"]["properties"]["languages"]["items"])
    {
        serde_json::from_value::<OiLanguage>(json!(lang))
            .unwrap_or_else(|e| panic!("OiLanguage 无法反序列化 {lang}: {e}"));
    }
    for checker in string_enum(&schema["$defs"]["OiChecker"]["properties"]["type"]) {
        serde_json::from_value::<OiCheckerType>(json!(checker))
            .unwrap_or_else(|e| panic!("OiCheckerType 无法反序列化 {checker}: {e}"));
    }
    for scoring in string_enum(&schema["$defs"]["OiSubtask"]["properties"]["scoring"]) {
        serde_json::from_value::<OiScoring>(json!(scoring))
            .unwrap_or_else(|e| panic!("OiScoring 无法反序列化 {scoring}: {e}"));
    }

    // 7. 构造的完整 Rust 实例（submission / self_test / prediction）均通过 schema 校验
    validate_against_schema(&dual_val, &schema).expect("dual submission 任务应通过 schema");
    validate_against_schema(&oi_val, &schema).expect("oi self_test 任务应通过 schema");

    let mut prediction_val = dual_val.clone();
    prediction_val["submission_mode"] = json!("prediction");
    prediction_val["code"] = json!("");
    prediction_val["file_name"] = json!("prediction.csv");
    prediction_val["runtime_config"]
        .as_object_mut()
        .unwrap()
        .remove("solution");
    prediction_val.as_object_mut().unwrap().remove("llm");
    validate_against_schema(&prediction_val, &schema).expect("prediction 任务应通过 schema");
    let parsed_prediction: JudgeTask =
        serde_json::from_value(prediction_val).expect("prediction 任务必须可反序列化");
    assert!(parsed_prediction
        .runtime_config
        .as_dual()
        .unwrap()
        .solution
        .is_none());
}

#[test]
fn judge_task_contract_fixture_deserializes_and_matches_schema() {
    let schema = load_schema();
    let value = load_fixture();
    validate_against_schema(&value, &schema).expect("judge-task.contract.json 必须符合 schema");

    let task: JudgeTask =
        serde_json::from_value(value).expect("Rust JudgeTask 必须能反序列化契约 fixture");
    assert!(task.validate_protocol().is_ok());

    assert_eq!(task.submission_id, "11111111-1111-4111-8111-111111111111");
    assert_eq!(task.problem_id, "22222222-2222-4222-8222-222222222222");
    assert_eq!(task.user_id, "33333333-3333-4333-8333-333333333333");
    assert_eq!(task.task_kind.as_deref(), Some("submission"));
    assert_eq!(task.priority, "medium");
    assert_eq!(task.submission_mode, "artifact");
    assert_eq!(task.judge_type, "dual");
    assert_eq!(task.language, "python3");
    assert_eq!(task.code, "print('hello')");
    assert_eq!(task.file_name.as_deref(), Some("main.py"));
    assert_eq!(task.rejudge_seq, Some(1));
    assert_eq!(
        task.run_id.as_deref(),
        Some("55555555-5555-4555-8555-555555555555")
    );
    assert_eq!(
        task.problem_version_id.as_deref(),
        Some("66666666-6666-4666-8666-666666666666")
    );
    assert_eq!(task.evaluation_protocol_version, Some(3));
    assert_eq!(task.attempt_id, task.run_id);
    assert!(task.download_url.is_some());
    assert!(task.artifact_download_url.is_some());

    let runtime = task
        .runtime_config
        .as_dual()
        .expect("旧任务必须为双容器配置");
    assert_eq!(runtime.evaluator.image, "noj-evaluator-python");
    assert_eq!(runtime.evaluator.command, "python3 /workspace/evaluate.py");
    assert_eq!(runtime.evaluator.time_limit_ms, 5000);
    assert_eq!(runtime.evaluator.memory_limit_mb, 512);
    assert_eq!(
        runtime.solution.as_ref().unwrap().image,
        "noj-solution-python"
    );
    assert_eq!(runtime.solution.as_ref().unwrap().call_timeout_ms, 2000);

    let llm = task.llm.expect("fixture 应包含 llm 字段");
    assert_eq!(llm.gateway_url, "http://llm-gateway:8001");
    assert_eq!(llm.allowed_models.len(), 2);
}

#[test]
fn judge_task_contract_required_fields_match_schema_bidirectionally() {
    let schema = load_schema();
    let value = load_fixture();
    let base = value.as_object().expect("fixture 顶层应为对象");

    let required = schema_required_keys(&schema);
    let all_props = schema_property_keys(&schema);

    // 移除 schema.required 中任意字段，Rust 反序列化必须失败
    for key in &required {
        let mut mutated = base.clone();
        mutated.remove(key);
        let err = serde_json::from_value::<JudgeTask>(Value::Object(mutated));
        assert!(
            err.is_err(),
            "schema 声明必填字段 {key} 缺失时，Rust JudgeTask 反序列化必须失败"
        );
    }

    // 移除任意非必填字段，Rust 反序列化必须成功（证明 schema.required 与 serde 语义一致）
    for key in all_props.difference(&required) {
        let mut mutated = base.clone();
        mutated.remove(key);
        serde_json::from_value::<JudgeTask>(Value::Object(mutated)).unwrap_or_else(|e| {
            panic!("schema 声明可选字段 {key} 缺失时，Rust JudgeTask 应可反序列化: {e}")
        });
    }

    // 生产 validate_protocol 必须只接受 schema task_kind 枚举内取值
    let mut task_kinds = BTreeSet::new();
    for kind in string_enum(&schema["$defs"]["JudgeTaskKind"]) {
        let mut task = if kind == "self_test" {
            full_oi_self_test_task()
        } else {
            full_dual_submission_task()
        };
        task.task_kind = Some(kind.clone());
        assert!(task.validate_protocol().is_ok(), "合法 task_kind={kind}");
        task_kinds.insert(kind);
    }
    assert_eq!(task_kinds, string_enum(&schema["$defs"]["JudgeTaskKind"]));

    let mut invalid = full_dual_submission_task();
    invalid.task_kind = Some("unknown_kind".to_string());
    assert!(invalid.validate_protocol().is_err());
}

#[test]
fn oi_judge_task_contract_deserializes_native_oi_and_matches_schema() {
    let schema = load_schema();
    let value = load_oi_fixture();
    validate_against_schema(&value, &schema).expect("judge-task-oi.contract.json 必须符合 schema");

    let task: JudgeTask = serde_json::from_value(value).expect("OI fixture 必须可反序列化");
    assert!(task.validate_protocol().is_ok());
    assert_eq!(task.judge_type, "oi");
    assert_eq!(task.language, "cc");
    let oi = task
        .runtime_config
        .as_oi()
        .expect("OI fixture 必须解析为 OiRuntimeConfig");
    assert_eq!(oi.backend, OiBackend::Native);
    assert_eq!(task.resource_pool.as_deref(), Some("oi-native"));
}
