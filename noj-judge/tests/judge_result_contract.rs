// JudgeResult 跨模块契约校验（动态读取 noj-tests/fixtures/judge-result.schema.json）。
//
// 两侧（noj-core TypeScript / noj-judge Rust）共用同一份 JSON Schema 与样例夹具：
// - noj-tests/fixtures/judge-result.schema.json
// - noj-tests/fixtures/judge-result.contract.json
//
// 本测试从 schema 动态提取顶层/嵌套 properties、required 与状态白名单枚举，
// 并与实际 Rust 结构体（JudgeResult / CaseResult / OiEvaluation）和共享夹具双向断言，
// 替代原本纯手写字段清单，确保任一侧字段漂移立即失败。

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use serde_json::{json, Value};

use noj_judge::oi::{OiCaseResult, OiEvaluation, OiStatus, OiSubtaskResult};
use noj_judge::types::{
    result_kind_for_status, CaseResult, JudgeResult, JudgeTask, EVALUATION_PROTOCOL_VERSION,
    PLATFORM_ERROR_STATUSES,
};

fn repo_path(relative: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative)
}

fn load_json(relative: &str) -> Value {
    let raw = fs::read_to_string(repo_path(relative))
        .unwrap_or_else(|e| panic!("读取 {relative} 失败: {e}"));
    serde_json::from_str(&raw).unwrap_or_else(|e| panic!("{relative} 不是合法 JSON: {e}"))
}

fn load_schema() -> Value {
    load_json("../noj-tests/fixtures/judge-result.schema.json")
}

fn load_result_fixture() -> Value {
    load_json("../noj-tests/fixtures/judge-result.contract.json")
}

fn fixture_task() -> JudgeTask {
    let value = load_json("../noj-tests/fixtures/judge-task.contract.json");
    serde_json::from_value(value).expect("fixture 必须可反序列化为 JudgeTask")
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

fn string_enum_vec(schema_node: &Value) -> Vec<String> {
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
        if let Some(max) = schema.get("maximum").and_then(Value::as_f64) {
            if num > max {
                return Err(format!("{path}: 数值 {num} > maximum {max}"));
            }
        }
    }

    if let Some(arr) = value.as_array() {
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

/// 构造一份字段全满的草稿结果，供 apply_protocol 补齐封套。
fn full_result() -> JudgeResult {
    JudgeResult {
        submission_id: "11111111-1111-4111-8111-111111111111".to_string(),
        status: "finished".to_string(),
        score: 1000,
        output: "---RESULT---\n{\"score\":1000,\"details\":{}}".to_string(),
        details: json!({"cases": []}),
        time_ms: Some(42),
        memory_kb: Some(18432),
        rejudge_seq: Some(1),
        task_kind: None,
        run_id: None,
        self_test_run_id: None,
        attempt_id: None,
        problem_version_id: None,
        evaluation_protocol_version: None,
        result_kind: None,
    }
}

fn self_test_task() -> JudgeTask {
    let mut value = serde_json::to_value(fixture_task()).unwrap();
    value["submission_id"] = json!("self-test-11111111");
    value["task_kind"] = json!("self_test");
    value.as_object_mut().unwrap().remove("attempt_id");
    value["self_test_run_id"] = value["run_id"].clone();
    serde_json::from_value(value).expect("自测任务必须可反序列化")
}

#[test]
fn judge_result_schema_matches_rust_structs_bidirectionally() {
    let schema = load_schema();

    // 1. 顶层字段全集：submission + self_test 联合序列化 == schema.properties（全部 15 字段）
    let mut sub_result = full_result();
    sub_result.apply_protocol(&fixture_task());
    let sub_val = serde_json::to_value(&sub_result).expect("submission 结果必须可序列化");

    let mut st_result = full_result();
    st_result.submission_id = "self-test-11111111".to_string();
    st_result.apply_protocol(&self_test_task());
    let st_val = serde_json::to_value(&st_result).expect("self_test 结果必须可序列化");

    let mut rust_keys = sorted_object_keys(&sub_val);
    rust_keys.extend(sorted_object_keys(&st_val));
    assert_eq!(
        rust_keys,
        schema_property_keys(&schema),
        "JudgeResult 顶层 wire 字段集合与 judge-result.schema.json 不一致"
    );

    validate_against_schema(&sub_val, &schema).expect("submission 结果应符合 schema");
    validate_against_schema(&st_val, &schema).expect("self_test 结果应符合 schema");

    // 2. 协议号与嵌套 CaseResult / OI 结构字段对齐
    assert_eq!(
        schema["properties"]["evaluation_protocol_version"]["const"]
            .as_u64()
            .unwrap(),
        u64::from(EVALUATION_PROTOCOL_VERSION)
    );

    let full_case = CaseResult {
        case_id: "case-001".to_string(),
        status: "Accepted".to_string(),
        time_ms: Some(18),
        memory_kb: Some(8192),
        input: Some("1 2".to_string()),
        expected_output: Some("3".to_string()),
        actual_output: Some("3".to_string()),
    };
    let case_val = serde_json::to_value(&full_case).unwrap();
    let mut expected_case_keys = def_property_keys(&schema, "DualCaseResult");
    for core_only in [
        "visibility",
        "hidden",
        "stdout",
        "stdout_truncated",
        "stderr",
        "stderr_truncated",
    ] {
        assert!(expected_case_keys.remove(core_only));
    }
    assert_eq!(sorted_object_keys(&case_val), expected_case_keys);

    let oi_eval = OiEvaluation {
        status: OiStatus::Accepted,
        score: 10000,
        subtasks: vec![OiSubtaskResult {
            id: "all".to_string(),
            score: 10000,
            max_score: 10000,
            status: OiStatus::Accepted,
            cases: vec![OiCaseResult {
                stdout: Some("3".to_string()),
                stderr: Some(String::new()),
                stdout_truncated: Some(false),
                stderr_truncated: Some(false),
                score: Some(100.0),
                max_score: Some(100.0),
                case_id: Some("case1".to_string()),
                input: "testdata/1.in".to_string(),
                status: OiStatus::Accepted,
                time_ms: Some(12),
                memory_kb: Some(2048),
                cpu_time_ms: Some(10),
                wall_time_ms: Some(12),
                equivalent_time_ms: Some(10),
                fuel_consumed: Some(100),
                fuel_budget: Some(1000),
                termination_reason: Some("normal".to_string()),
            }],
        }],
    };
    let mut oi_result = oi_eval.to_judge_result(
        "11111111-1111-4111-8111-111111111111",
        Some(1),
        Some(12),
        Some(2048),
    );
    oi_result.apply_protocol(&fixture_task());
    let oi_val = serde_json::to_value(&oi_result).unwrap();
    validate_against_schema(&oi_val, &schema).expect("OI 结果应符合 schema");

    let mut oi_case_schema_keys = def_property_keys(&schema, "OiCaseResult");
    for core_projected in ["id", "verdict", "hidden", "visibility"] {
        assert!(oi_case_schema_keys.remove(core_projected));
    }
    assert_eq!(
        sorted_object_keys(&oi_val["details"]["oi"]["subtasks"][0]["cases"][0]),
        oi_case_schema_keys
    );

    let mut oi_subtask_schema_keys = def_property_keys(&schema, "OiSubtaskResult");
    for core_projected in ["verdict", "depends_on"] {
        assert!(oi_subtask_schema_keys.remove(core_projected));
    }
    assert_eq!(
        sorted_object_keys(&oi_val["details"]["oi"]["subtasks"][0]),
        oi_subtask_schema_keys
    );
}

#[test]
fn judge_result_shared_fixture_round_trips_and_matches_schema() {
    let schema = load_schema();
    let fixture_val = load_result_fixture();
    validate_against_schema(&fixture_val, &schema)
        .expect("judge-result.contract.json 必须符合 judge-result.schema.json");

    let parsed: JudgeResult = serde_json::from_value(fixture_val.clone())
        .expect("Rust JudgeResult 必须能反序列化共享夹具");
    assert!(
        parsed.envelope_gaps().is_empty(),
        "共享结果夹具封套必须完整: {:?}",
        parsed.envelope_gaps()
    );

    let round_trip = serde_json::to_value(&parsed).expect("JudgeResult 必须可序列化");
    assert_eq!(
        round_trip, fixture_val,
        "JudgeResult 反序列化/序列化往返必须与共享夹具完全一致"
    );

    // details.cases[0] 也应兼容 CaseResult 反序列化
    let case: CaseResult = serde_json::from_value(fixture_val["details"]["cases"][0].clone())
        .expect("CaseResult 解析");
    assert_eq!(case.case_id, "case-001");
    assert_eq!(case.status, "Accepted");
}

#[test]
fn judge_result_required_fields_match_schema_bidirectionally() {
    let schema = load_schema();
    let fixture_val = load_result_fixture();
    let base = fixture_val.as_object().expect("夹具顶层必须是对象");

    let required = schema_required_keys(&schema);
    let all_props = schema_property_keys(&schema);

    for key in &required {
        let mut mutated = base.clone();
        mutated.remove(key);
        let err = serde_json::from_value::<JudgeResult>(Value::Object(mutated));
        assert!(
            err.is_err(),
            "schema 声明必填字段 {key} 缺失时，Rust JudgeResult 反序列化必须失败"
        );
    }

    for key in all_props.difference(&required) {
        let mut mutated = base.clone();
        mutated.remove(key);
        serde_json::from_value::<JudgeResult>(Value::Object(mutated)).unwrap_or_else(|e| {
            panic!("schema 声明可选字段 {key} 缺失时，Rust JudgeResult 应可反序列化: {e}")
        });
    }
}

#[test]
fn judge_result_wire_fields_match_core_interface() {
    let schema = load_schema();
    let task = fixture_task();
    let mut result = full_result();
    result.apply_protocol(&task);

    let value = serde_json::to_value(&result).expect("JudgeResult 必须可序列化");
    validate_against_schema(&value, &schema).expect("结果必须符合 schema");

    // core `saveEvaluationResult` 的准入条件
    assert_eq!(value["evaluation_protocol_version"], 3);
    assert_eq!(value["task_kind"], "submission");
    assert_eq!(value["result_kind"], "graded");
    assert_eq!(value["run_id"], value["attempt_id"]);
    assert!(value["run_id"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(value["problem_version_id"]
        .as_str()
        .is_some_and(|s| !s.is_empty()));

    // Handbook §5.5：协议字段只走可信封套，不放进 evaluator 可控的 details
    assert!(
        value["details"].get("run_id").is_none(),
        "details 不得承载协议字段（禁止用 details 代替可信封套）"
    );

    assert!(
        result.envelope_gaps().is_empty(),
        "封套必须完整: {:?}",
        result.envelope_gaps()
    );
}

#[test]
fn judge_result_envelope_uses_protocol_version_constant() {
    assert_eq!(EVALUATION_PROTOCOL_VERSION, 3);
}

#[test]
fn judge_result_protocol_version_is_always_3_and_details_get_no_protocol_fields() {
    let task = fixture_task();
    let mut result = full_result();
    result.details = json!({"cases": [], "run_id": "伪造的尝试标识"});
    result.apply_protocol(&task);

    let value = serde_json::to_value(&result).unwrap();
    assert_eq!(value["evaluation_protocol_version"], 3);
    assert!(result.envelope_gaps().is_empty());

    assert_eq!(value["run_id"], task.run_id.clone().unwrap());
    assert_eq!(value["attempt_id"], task.run_id.clone().unwrap());
    assert_eq!(
        value["problem_version_id"],
        task.problem_version_id.clone().unwrap()
    );
}

/// defect #28：成功 / 失败 / 超时 全部构造入口，经 `apply_protocol` 后封套完整，
/// 且平台错误类入口显式标注 `platform_error`、通过 schema 校验。
#[test]
fn all_construction_entries_carry_complete_envelope() {
    let schema = load_schema();
    let task = fixture_task();

    let mut entries = [
        full_result(),
        JudgeResult::timeout("sid-tle", "timeout", Some(1)),
        JudgeResult::system_error("sid-se", "system error", Some(1)),
        JudgeResult::error("sid-err", Some(1)),
        JudgeResult::from_error(&anyhow::anyhow!("docker 不可用"), "sid-anyhow", Some(1)),
    ];

    for result in entries.iter_mut() {
        result.apply_protocol(&task);
        assert!(
            result.envelope_gaps().is_empty(),
            "entry 封套不完整: status={} gaps={:?}",
            result.status,
            result.envelope_gaps()
        );
        let value = serde_json::to_value(&*result).unwrap();
        validate_against_schema(&value, &schema).expect("全部构造入口结果均须符合 schema");
        assert_eq!(value["evaluation_protocol_version"], 3);
        assert_eq!(value["run_id"], task.run_id.clone().unwrap());
        assert_eq!(value["attempt_id"], value["run_id"]);
    }

    for result in entries.iter_mut().skip(1) {
        assert_eq!(
            result.result_kind.as_deref(),
            Some("platform_error"),
            "status={} 必须是平台错误",
            result.status
        );
    }
    assert_eq!(entries[0].result_kind.as_deref(), Some("graded"));
}

/// 自测任务使用显式 `self_test_run_id`，不按自测 ID 前缀或 attempt 回退。
#[test]
fn self_test_task_result_envelope_uses_explicit_run_id() {
    let schema = load_schema();
    let task = self_test_task();
    assert!(task.attempt_id.is_none());

    let mut result = full_result();
    result.submission_id = "self-test-11111111".to_string();
    result.apply_protocol(&task);

    assert_eq!(
        result.self_test_run_id, result.run_id,
        "自测必须回显明确的 self_test_run_id"
    );
    assert_eq!(result.attempt_id, None);
    assert!(result.envelope_gaps().is_empty());

    let value = serde_json::to_value(&result).unwrap();
    validate_against_schema(&value, &schema).expect("自测结果必须符合 schema");
}

/// 旧协议任务（无 run_id/版本）：judge 只标注协议与类别，封套必然不完整，
/// 由 noj-core 拒绝——`envelope_gaps` 必须把它暴露出来（main.rs 记录 error 日志）。
#[test]
fn legacy_task_without_run_id_reports_envelope_gaps() {
    let mut value = serde_json::to_value(fixture_task()).unwrap();
    let object = value.as_object_mut().unwrap();
    object.remove("run_id");
    object.remove("attempt_id");
    object.remove("problem_version_id");
    object.remove("evaluation_protocol_version");
    let task: JudgeTask = serde_json::from_value(value).expect("旧任务必须可反序列化");

    let mut result = full_result();
    result.apply_protocol(&task);

    let gaps = result.envelope_gaps();
    assert_eq!(gaps, vec!["attempt_id", "run_id", "problem_version_id"]);
    let value = serde_json::to_value(&result).unwrap();
    assert!(value.get("run_id").is_none());
    assert!(value.get("attempt_id").is_none());
    assert_eq!(value["evaluation_protocol_version"], 3);
    assert_eq!(value["result_kind"], "graded");
}

/// Rust `PLATFORM_ERROR_STATUSES`、`OiStatus` 必须同时与 core `verdict.ts` 与 schema 一致。
#[test]
fn platform_error_status_and_verdict_enums_match_schema_and_core() {
    let schema = load_schema();

    let raw = fs::read_to_string(repo_path("../noj-core/src/shared/versioning/verdict.ts"))
        .expect("读取 core verdict.ts 失败（跨模块契约源）");
    let marker = "PLATFORM_ERROR_STATUSES: readonly string[] = [";
    let start = raw
        .find(marker)
        .expect("core verdict.ts 缺少 PLATFORM_ERROR_STATUSES 声明")
        + marker.len();
    let end = raw[start..]
        .find(']')
        .expect("PLATFORM_ERROR_STATUSES 数组未闭合")
        + start;
    let body = &raw[start..end];

    let mut core_statuses: Vec<String> = Vec::new();
    let mut rest = body;
    while let Some(open) = rest.find('"') {
        let after = &rest[open + 1..];
        let close = after
            .find('"')
            .expect("PLATFORM_ERROR_STATUSES 字符串字面量未闭合");
        core_statuses.push(after[..close].to_string());
        rest = &after[close + 1..];
    }

    let schema_platform_statuses = string_enum_vec(&schema["$defs"]["PlatformErrorStatus"]);
    assert_eq!(
        core_statuses, PLATFORM_ERROR_STATUSES,
        "Rust 与 core 的平台错误白名单漂移：两侧必须同步（Handbook §3.3）"
    );
    assert_eq!(
        schema_platform_statuses, PLATFORM_ERROR_STATUSES,
        "schema PlatformErrorStatus 必须与 Rust/core 平台错误白名单逐项一致"
    );

    for status in PLATFORM_ERROR_STATUSES {
        assert_eq!(
            result_kind_for_status(status),
            "platform_error",
            "status={status}"
        );
    }
    for status in ["finished", "Accepted", "WA", "TLE", "MLE", "RE", "CE"] {
        assert_eq!(result_kind_for_status(status), "graded", "status={status}");
    }

    for verdict in string_enum_vec(&schema["$defs"]["OiVerdict"]) {
        serde_json::from_value::<OiStatus>(json!(verdict))
            .unwrap_or_else(|e| panic!("OiStatus 无法反序列化 {verdict}: {e}"));
    }
}
