use noj_judge::oi::{
    score_submission, OiCase, OiCaseResult, OiJudgeTask, OiRuntimeConfig, OiStatus,
};
use noj_judge::types::JudgeTask;
use serde_json::json;

fn config() -> OiRuntimeConfig {
    serde_json::from_value(json!({
        "backend": "native",
        "languages": ["c", "cc"],
        "time_limit_ms": 1000,
        "memory_limit_mb": 256,
        "checker": { "type": "default" },
        "subtasks": [
            { "id": "base", "score": 40, "cases": [
                { "input": "tests/1.in", "output": "tests/1.out" },
                { "input": "tests/2.in", "output": "tests/2.out" }
            ] },
            { "id": "advanced", "score": 60, "depends_on": ["base"], "cases": [
                { "input": "tests/3.in", "output": "tests/3.out", "time_limit_ms": 2000 }
            ] }
        ]
    }))
    .unwrap()
}

fn case(input: &str, status: OiStatus) -> OiCaseResult {
    OiCaseResult {
        stdout: None,
        stderr: None,
        stdout_truncated: None,
        stderr_truncated: None,
        score: None,
        max_score: None,
        case_id: Some(input.to_string()),
        input: input.to_string(),
        status,
        time_ms: Some(12),
        memory_kb: Some(4096),
        cpu_time_ms: None,
        wall_time_ms: None,
        equivalent_time_ms: None,
        fuel_consumed: None,
        fuel_budget: None,
        termination_reason: None,
    }
}

#[test]
fn oi_task_uses_runtime_config_and_cpp_source() {
    let wire = json!({
        "submission_id": "s1", "problem_id": "p1", "user_id": "u1",
        "judge_type": "oi", "language": "cc", "code": "int main() {}",
        "runtime_config": config(), "download_url": "noj-download://base64/?content=abc"
    });
    let task: OiJudgeTask = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(task.judge_type, "oi");
    assert_eq!(task.language, "cc");
    assert_eq!(task.runtime_config.subtasks.len(), 2);
    assert_eq!(
        task.runtime_config.subtasks[1].cases[0].time_limit_ms,
        Some(2000)
    );
    assert_eq!(task.priority, "medium");
    let generic_task: JudgeTask = serde_json::from_value(wire).unwrap();
    assert_eq!(generic_task.judge_type, "oi");
    assert_eq!(
        generic_task.runtime_config.as_oi().unwrap().subtasks.len(),
        2
    );
}

#[test]
fn all_cases_accepted_awards_every_subtask() {
    let result = score_submission(
        &config(),
        &[
            case("tests/1.in", OiStatus::Accepted),
            case("tests/2.in", OiStatus::Accepted),
            case("tests/3.in", OiStatus::Accepted),
        ],
    )
    .unwrap();
    assert_eq!(result.status, OiStatus::Accepted);
    assert_eq!(result.score, 10_000);
    assert_eq!(result.subtasks[0].score, 4_000);
    assert_eq!(result.subtasks[1].score, 6_000);
}

#[test]
fn failed_case_zeroes_entire_subtask_and_ignores_dependent() {
    let result = score_submission(
        &config(),
        &[
            case("tests/1.in", OiStatus::Accepted),
            case("tests/2.in", OiStatus::WrongAnswer),
        ],
    )
    .unwrap();
    assert_eq!(result.status, OiStatus::WrongAnswer);
    assert_eq!(result.score, 0);
    assert_eq!(result.subtasks[0].score, 0);
    assert_eq!(result.subtasks[0].status, OiStatus::WrongAnswer);
    assert_eq!(result.subtasks[1].score, 0);
    assert_eq!(result.subtasks[1].status, OiStatus::Ignored);
}

#[test]
fn cases_after_first_failure_are_ignored_without_execution_results() {
    let mut config = config();
    config.subtasks[0].cases.push(OiCase {
        id: None,
        score: None,
        input: "tests/4.in".to_string(),
        output: "tests/4.out".to_string(),
        time_limit_ms: None,
        memory_limit_mb: None,
    });
    let result = score_submission(
        &config,
        &[
            case("tests/1.in", OiStatus::Accepted),
            case("tests/2.in", OiStatus::WrongAnswer),
            case("tests/3.in", OiStatus::Accepted),
        ],
    )
    .unwrap();
    assert_eq!(result.subtasks[0].cases[2].status, OiStatus::Ignored);
    assert_eq!(result.subtasks[0].score, 0);
}

#[test]
fn independent_subtask_keeps_its_points() {
    let mut config = config();
    config.subtasks[1].depends_on.clear();
    let result = score_submission(
        &config,
        &[
            case("tests/1.in", OiStatus::TimeLimitExceeded),
            case("tests/2.in", OiStatus::Accepted),
            case("tests/3.in", OiStatus::Accepted),
        ],
    )
    .unwrap();
    assert_eq!(result.status, OiStatus::TimeLimitExceeded);
    assert_eq!(result.score, 6_000);
}

#[test]
fn missing_or_duplicate_case_result_is_rejected() {
    let accepted = case("tests/1.in", OiStatus::Accepted);
    assert!(score_submission(&config(), std::slice::from_ref(&accepted)).is_err());
    assert!(score_submission(&config(), &[accepted.clone(), accepted]).is_err());
}

#[test]
fn invalid_subtask_dependency_is_rejected() {
    let mut config = config();
    config.subtasks[0].depends_on = vec!["advanced".to_string()];
    assert!(score_submission(&config, &[]).is_err());
}

#[test]
fn forward_dependency_is_scored_without_reordering_report() {
    let mut config = config();
    config.subtasks.swap(0, 1);
    let result = score_submission(
        &config,
        &[
            case("tests/1.in", OiStatus::Accepted),
            case("tests/2.in", OiStatus::Accepted),
            case("tests/3.in", OiStatus::Accepted),
        ],
    )
    .unwrap();
    assert_eq!(result.score, 10_000);
    assert_eq!(result.subtasks[0].id, "advanced");
    assert_eq!(result.subtasks[0].score, 6_000);
    assert_eq!(result.subtasks[1].id, "base");
}

#[test]
fn oi_status_uses_common_short_codes() {
    for (status, code) in [
        (OiStatus::Accepted, "AC"),
        (OiStatus::WrongAnswer, "WA"),
        (OiStatus::TimeLimitExceeded, "TLE"),
        (OiStatus::MemoryLimitExceeded, "MLE"),
        (OiStatus::OutputLimitExceeded, "OLE"),
        (OiStatus::RuntimeError, "RE"),
        (OiStatus::CompileError, "CE"),
        (OiStatus::SystemError, "SE"),
        (OiStatus::FormatError, "FE"),
        (OiStatus::Ignored, "IGN"),
    ] {
        assert_eq!(serde_json::to_value(status).unwrap(), json!(code));
    }
}

#[test]
fn evaluation_maps_to_existing_result_envelope() {
    let evaluation = score_submission(
        &config(),
        &[
            case("tests/1.in", OiStatus::Accepted),
            case("tests/2.in", OiStatus::Accepted),
            case("tests/3.in", OiStatus::Accepted),
        ],
    )
    .unwrap();
    let result = evaluation.to_judge_result("submission-1", Some(4), Some(20), Some(8192));
    assert_eq!(result.submission_id, "submission-1");
    assert_eq!(result.status, "finished");
    assert_eq!(result.score, 10_000);
    assert_eq!(result.details["oi_status"], "AC");
    assert_eq!(result.details["subtasks"][1]["cases"][0]["status"], "AC");
    assert_eq!(result.time_ms, Some(20));
    assert_eq!(result.memory_kb, Some(8192));
    assert_eq!(result.rejudge_seq, Some(4));
}

#[test]
fn sum_keeps_running_and_uses_hydro_remainder_at_end() {
    let mut config = config();
    config.subtasks.truncate(1);
    config.subtasks[0].score = 100.0;
    config.subtasks[0].scoring = noj_judge::oi::OiScoring::Sum;
    config.subtasks[0].cases.push(
        serde_json::from_value(json!({"input":"tests/3.in","output":"tests/3.out"})).unwrap(),
    );
    assert_eq!(config.subtasks[0].case_max_scores(), vec![33.0, 33.0, 34.0]);
    assert!(!config.subtasks[0].should_stop(&[case("tests/1.in", OiStatus::WrongAnswer)]));
    let result = score_submission(
        &config,
        &[
            case("tests/1.in", OiStatus::WrongAnswer),
            case("tests/2.in", OiStatus::Accepted),
            case("tests/3.in", OiStatus::Accepted),
        ],
    )
    .unwrap();
    assert_eq!(result.score, 6700);
    assert_eq!(result.subtasks[0].cases[2].score, Some(34.0));
    assert_eq!(result.status, OiStatus::WrongAnswer);
}

#[test]
fn max_short_circuit_accepts_and_failed_full_score_blocks_dependency() {
    let mut config = config();
    config.subtasks[0].scoring = noj_judge::oi::OiScoring::Max;
    let result = score_submission(
        &config,
        &[
            case("tests/1.in", OiStatus::Accepted),
            case("tests/3.in", OiStatus::Accepted),
        ],
    )
    .unwrap();
    assert_eq!(result.status, OiStatus::Accepted);
    assert_eq!(result.score, 10000);
    assert_eq!(result.subtasks[0].cases[1].status, OiStatus::Ignored);
    let result = score_submission(
        &config,
        &[
            case("tests/1.in", OiStatus::WrongAnswer),
            case("tests/2.in", OiStatus::Accepted),
        ],
    )
    .unwrap();
    assert_eq!(result.score, 4000);
    assert_eq!(result.status, OiStatus::WrongAnswer);
    assert_eq!(result.subtasks[1].status, OiStatus::Ignored);
}

#[test]
fn partial_points_and_failure_priority_ignore_arrival_order() {
    let mut config = config();
    config.subtasks[0].scoring = noj_judge::oi::OiScoring::Sum;
    config.subtasks[1].depends_on.clear();
    let mut partial = case("tests/1.in", OiStatus::WrongAnswer);
    partial.score = Some(7.5);
    let result = score_submission(
        &config,
        &[
            case("tests/3.in", OiStatus::TimeLimitExceeded),
            case("tests/2.in", OiStatus::Accepted),
            partial,
        ],
    )
    .unwrap();
    assert_eq!(result.score, 2750);
    assert_eq!(result.status, OiStatus::TimeLimitExceeded);
    config.scoring_version = Some(99);
    assert!(score_submission(&config, &[]).is_err());
}

#[test]
fn cancelled_cases_never_award_min_subtask_full_score() {
    let mut cancelled_1 = case("tests/1.in", OiStatus::Ignored);
    cancelled_1.score = Some(0.0);
    cancelled_1.termination_reason = Some("cancelled".to_string());
    let mut cancelled_2 = case("tests/2.in", OiStatus::Ignored);
    cancelled_2.score = Some(0.0);
    cancelled_2.termination_reason = Some("cancelled".to_string());
    let mut cancelled_3 = case("tests/3.in", OiStatus::Ignored);
    cancelled_3.score = Some(0.0);
    cancelled_3.termination_reason = Some("cancelled".to_string());

    // 全部用例被取消：Min 子任务绝不能给满分，也不得解封依赖子任务
    let all_cancelled = score_submission(
        &config(),
        &[
            cancelled_1.clone(),
            cancelled_2.clone(),
            cancelled_3.clone(),
        ],
    )
    .unwrap();
    assert_eq!(all_cancelled.status, OiStatus::Ignored);
    assert_eq!(all_cancelled.score, 0);
    assert_eq!(all_cancelled.subtasks[0].score, 0);
    assert_eq!(all_cancelled.subtasks[0].status, OiStatus::Ignored);
    assert_eq!(all_cancelled.subtasks[1].score, 0);
    assert_eq!(all_cancelled.subtasks[1].status, OiStatus::Ignored);

    // 部分通过后中途取消：不能保留 Min 子任务满分
    let partial_cancelled = score_submission(
        &config(),
        &[
            case("tests/1.in", OiStatus::Accepted),
            cancelled_2,
            cancelled_3,
        ],
    )
    .unwrap();
    assert_eq!(partial_cancelled.status, OiStatus::Ignored);
    assert_eq!(partial_cancelled.score, 0);
    assert_eq!(partial_cancelled.subtasks[0].score, 0);
    assert_eq!(partial_cancelled.subtasks[0].status, OiStatus::Ignored);
}
