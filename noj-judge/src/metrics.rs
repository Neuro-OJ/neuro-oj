//! Judge Worker 内存运行指标与宿主机状态采样（由 HTTP Agent 心跳读取上报）。

use bollard::models::ContainerSummaryStateEnum;
use bollard::query_parameters::ListContainersOptionsBuilder;
use bollard::Docker;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// 内存指标快照。
#[derive(Debug, Clone, Copy)]
pub struct MetricCounts {
    pub active_tasks: u64,
    pub completed_tasks_total: u64,
    pub failed_tasks_total: u64,
    pub result_push_failures_total: u64,
    pub max_concurrent_tasks: u64,
}

/// Judge Worker 的聚合运行指标。
pub struct JudgeMetrics {
    active_tasks: AtomicU64,
    completed_tasks_total: AtomicU64,
    failed_tasks_total: AtomicU64,
    result_push_failures_total: AtomicU64,
    max_concurrent_tasks: u64,
}

impl JudgeMetrics {
    pub fn new(max_concurrent_tasks: usize) -> Self {
        Self {
            active_tasks: AtomicU64::new(0),
            completed_tasks_total: AtomicU64::new(0),
            failed_tasks_total: AtomicU64::new(0),
            result_push_failures_total: AtomicU64::new(0),
            max_concurrent_tasks: max_concurrent_tasks as u64,
        }
    }

    pub fn task_started(&self) {
        self.active_tasks.fetch_add(1, Ordering::Relaxed);
    }

    pub fn task_finished(&self, failed: bool) {
        self.active_tasks
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
                Some(value.saturating_sub(1))
            })
            .ok();
        if failed {
            self.failed_tasks_total.fetch_add(1, Ordering::Relaxed);
        } else {
            self.completed_tasks_total.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn result_push_failed(&self) {
        self.result_push_failures_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub fn read_counts(&self) -> MetricCounts {
        MetricCounts {
            active_tasks: self.active_tasks.load(Ordering::Relaxed),
            completed_tasks_total: self.completed_tasks_total.load(Ordering::Relaxed),
            failed_tasks_total: self.failed_tasks_total.load(Ordering::Relaxed),
            result_push_failures_total: self.result_push_failures_total.load(Ordering::Relaxed),
            max_concurrent_tasks: self.max_concurrent_tasks,
        }
    }
}

pub async fn count_orphan_containers(docker: &Docker, instance_id: &str) -> usize {
    let filters = crate::sandbox::cleanup::instance_label_filter(instance_id);
    let options = ListContainersOptionsBuilder::new()
        .all(true)
        .filters(&filters)
        .build();
    docker
        .list_containers(Some(options))
        .await
        .map(|containers| {
            containers
                .into_iter()
                .filter(|container| container.state != Some(ContainerSummaryStateEnum::RUNNING))
                .count()
        })
        .unwrap_or(0)
}

fn directory_stats_sync(path: &Path, zip_only: bool) -> (usize, u64) {
    let mut stack = vec![path.to_path_buf()];
    let mut files = 0usize;
    let mut bytes = 0u64;
    while let Some(current) = stack.pop() {
        let entries = match std::fs::read_dir(&current) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let entry_path = entry.path();
            match entry.metadata() {
                Ok(metadata) if metadata.is_dir() => stack.push(entry_path),
                Ok(metadata)
                    if metadata.is_file()
                        && (!zip_only
                            || entry_path.extension().and_then(|s| s.to_str()) == Some("zip")) =>
                {
                    files += 1;
                    bytes = bytes.saturating_add(metadata.len());
                }
                _ => {}
            }
        }
    }
    (files, bytes)
}

pub async fn directory_stats(path: &Path, zip_only: bool) -> (usize, u64) {
    let root = path.to_path_buf();
    tokio::task::spawn_blocking(move || directory_stats_sync(&root, zip_only))
        .await
        .unwrap_or((0, 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metrics_track_active_and_finished_tasks() {
        let metrics = JudgeMetrics::new(2);
        metrics.task_started();
        assert_eq!(metrics.read_counts().active_tasks, 1);
        metrics.task_finished(false);
        metrics.task_started();
        metrics.task_finished(true);
        metrics.result_push_failed();
        let counts = metrics.read_counts();
        assert_eq!(counts.active_tasks, 0);
        assert_eq!(counts.completed_tasks_total, 1);
        assert_eq!(counts.failed_tasks_total, 1);
        assert_eq!(counts.result_push_failures_total, 1);
        assert_eq!(counts.max_concurrent_tasks, 2);
    }
}
