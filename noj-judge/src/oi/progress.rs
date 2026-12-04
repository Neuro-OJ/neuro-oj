//! 每次 OI 评测独立的累计进度快照；进度与取消信号均通过 HTTP Agent 通道与 Core 同步。
use super::{OiCaseResult, OiRuntimeConfig};
use crate::agent::HttpProgressSink;
use crate::types::JudgeTask;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::Mutex;

#[derive(Clone)]
pub struct ProgressReporter {
    sink: Option<HttpProgressSink>,
    task_kind: String,
    state: Arc<Mutex<Value>>,
}

impl ProgressReporter {
    pub fn new(
        task: &JudgeTask,
        sink: Option<&HttpProgressSink>,
        config: &OiRuntimeConfig,
    ) -> Self {
        Self {
            sink: sink.cloned(),
            task_kind: task.task_kind.clone().unwrap_or_default(),
            state: Arc::new(Mutex::new(json!({
                "sequence": 0,
                "phase": "queued",
                "active_cases": [],
                "completed_cases": [],
                "total_cases": config.subtasks.iter().map(|item| item.cases.len()).sum::<usize>()
            }))),
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.sink
            .as_ref()
            .is_some_and(HttpProgressSink::is_cancelled)
    }

    pub async fn wait_cancelled(&self) {
        let Some(sink) = &self.sink else {
            std::future::pending::<()>().await;
            return;
        };
        sink.wait_cancelled().await;
    }

    /// 递增序号并克隆待发送快照（在持有锁的极短临界区内调用，HTTP 发送在锁外完成）。
    fn next_snapshot(&self, state: &mut Value) -> Option<Value> {
        state["sequence"] = json!(state["sequence"].as_u64().unwrap_or(0) + 1);
        self.sink.as_ref().map(|_| state.clone())
    }

    /// 发送整个累计快照，使乱序时可以安全丢弃旧序号（不持有 `self.state` 锁）。
    async fn publish_snapshot(&self, snapshot: Option<Value>) {
        if let (Some(sink), Some(payload)) = (&self.sink, snapshot) {
            sink.report_progress(&payload).await;
        }
    }

    pub async fn phase(&self, phase: &str) {
        let snapshot = {
            let mut state = self.state.lock().await;
            state["phase"] = json!(phase);
            self.next_snapshot(&mut state)
        };
        self.publish_snapshot(snapshot).await;
    }

    pub async fn start_case(&self, subtask: &str, case_id: &str) {
        let snapshot = {
            let mut state = self.state.lock().await;
            state["phase"] = json!("judging");
            state["active_cases"]
                .as_array_mut()
                .unwrap()
                .push(json!({"subtask_id": subtask, "case_id": case_id}));
            self.next_snapshot(&mut state)
        };
        self.publish_snapshot(snapshot).await;
    }

    pub async fn finish_case(
        &self,
        subtask: &str,
        case_id: &str,
        result: &OiCaseResult,
        maximum: f64,
    ) {
        let snapshot = {
            let mut state = self.state.lock().await;
            state["active_cases"]
                .as_array_mut()
                .unwrap()
                .retain(|item| item["case_id"] != case_id || item["subtask_id"] != subtask);
            let score = result
                .score
                .unwrap_or(if result.status == super::OiStatus::Accepted {
                    maximum
                } else {
                    0.0
                });
            let mut entry = json!({
                "subtask_id": subtask,
                "case_id": case_id,
                "status": result.status,
                "score": score,
                "max_score": maximum,
                "time_ms": result.time_ms,
                "memory_kb": result.memory_kb
            });
            if self.task_kind == "self_test" {
                entry["stdout"] = json!(result.stdout);
                entry["stderr"] = json!(result.stderr);
                entry["stdout_truncated"] = json!(result.stdout_truncated);
                entry["stderr_truncated"] = json!(result.stderr_truncated);
            }
            state["completed_cases"].as_array_mut().unwrap().push(entry);
            self.next_snapshot(&mut state)
        };
        self.publish_snapshot(snapshot).await;
    }
}
