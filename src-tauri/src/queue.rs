use crate::models::{
    DownloadJob, DownloadState, DownloadStateEvent, LinkDumpQueueSummary, QueueStatus,
};
use crate::video_urls::normalize_video_url;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex};

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct RecoveredDownload {
    pub(crate) job: DownloadJob,
    pub(crate) output_path: Option<String>,
    pub(crate) error: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct QueueData {
    pub(crate) format_version: u32,
    pub(crate) pending: VecDeque<DownloadJob>,
    pub(crate) active: Option<DownloadJob>,
    pub(crate) interrupted: Vec<RecoveredDownload>,
    pub(crate) auto_start: bool,
    pub(crate) paused: bool,
    #[serde(skip)]
    pub(crate) revision: i64,
    #[serde(skip)]
    pub(crate) worker_running: bool,
    #[serde(skip)]
    pub(crate) stopping: bool,
    #[serde(skip)]
    pub(crate) active_video_key: Option<String>,
    #[serde(skip, default = "downloading")]
    pub(crate) active_state: DownloadState,
}
fn downloading() -> DownloadState {
    DownloadState::Downloading
}
impl Default for QueueData {
    fn default() -> Self {
        Self {
            format_version: 1,
            pending: VecDeque::new(),
            active: None,
            interrupted: Vec::new(),
            auto_start: true,
            paused: false,
            revision: 0,
            worker_running: false,
            stopping: false,
            active_video_key: None,
            active_state: downloading(),
        }
    }
}
fn same_persisted_job(left: &DownloadJob, right: &DownloadJob) -> bool {
    if left == right {
        return true;
    }
    if left.cut_start_time.is_none_or(f64::is_finite)
        && right.cut_start_time.is_none_or(f64::is_finite)
    {
        return false;
    }
    // JSON represents absent and nonfinite f64 options as null. Ordinary f64
    // equality already preserves the original equality of positive/negative 0.
    let json_null = |value: Option<f64>| value.is_none_or(|value| !value.is_finite());
    if !json_null(left.cut_start_time) || !json_null(right.cut_start_time) {
        return false;
    }
    let (mut left, mut right) = (left.clone(), right.clone());
    left.cut_start_time = None;
    right.cut_start_time = None;
    left == right
}

impl QueueData {
    fn same_persisted_state(&self, other: &Self) -> bool {
        // Keep this exhaustive: adding a QueueData field must explicitly decide
        // whether it is persisted or runtime-only, just like serde above.
        let Self {
            format_version,
            pending,
            active,
            interrupted,
            auto_start,
            paused,
            revision: _,
            worker_running: _,
            stopping: _,
            active_video_key: _,
            active_state: _,
        } = self;
        *format_version == other.format_version
            && *auto_start == other.auto_start
            && *paused == other.paused
            && pending.len() == other.pending.len()
            && interrupted.len() == other.interrupted.len()
            && pending
                .iter()
                .zip(&other.pending)
                .all(|(left, right)| same_persisted_job(left, right))
            && match (active, &other.active) {
                (Some(left), Some(right)) => same_persisted_job(left, right),
                (None, None) => true,
                _ => false,
            }
            && interrupted
                .iter()
                .zip(&other.interrupted)
                .all(|(left, right)| {
                    let RecoveredDownload {
                        job,
                        output_path,
                        error,
                    } = left;
                    output_path == &right.output_path
                        && error == &right.error
                        && same_persisted_job(job, &right.job)
                })
    }
}

#[derive(Clone, Serialize)]
pub(crate) struct ActiveDownload {
    job: DownloadJob,
    state: DownloadState,
}
#[derive(Clone, Serialize)]
pub(crate) struct QueueSnapshot {
    revision: i64,
    pending: Vec<DownloadJob>,
    active: Option<ActiveDownload>,
    interrupted: Vec<RecoveredDownload>,
}
#[derive(Default)]
pub(crate) struct QueueState {
    pub(crate) data: Mutex<QueueData>,
    pub(crate) worker_handle: Mutex<Option<std::thread::JoinHandle<()>>>,
    store: Option<crate::queue_store::QueueStore>,
}
impl QueueState {
    pub(crate) fn restore(db: Arc<crate::database::Database>) -> Result<Self, String> {
        let store = crate::queue_store::QueueStore::open(db)?;
        let data = store.load()?;
        Ok(Self {
            data: Mutex::new(data),
            worker_handle: Mutex::new(None),
            store: Some(store),
        })
    }
    fn persist(&self, data: &mut QueueData) -> Result<(), String> {
        if let Some(store) = &self.store {
            store.save(data)?;
        }
        Ok(())
    }
    fn update<T>(
        &self,
        change: impl FnOnce(&mut QueueData) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut data = self.data.lock().map_err(|_| "Queue lock poisoned")?;
        let mut next = data.clone();
        let result = change(&mut next)?;
        if !data.same_persisted_state(&next) {
            self.persist(&mut next)?;
        }
        *data = next;
        Ok(result)
    }
}
pub(super) fn set_queue_paused(state: &QueueState, paused: bool) -> Result<(), String> {
    state.update(|data| {
        data.paused = paused;
        if !paused {
            data.stopping = false;
        }
        Ok(())
    })
}
pub(crate) fn set_queue_auto_start(state: &QueueState, enabled: bool) -> Result<(), String> {
    state.update(|data| {
        data.auto_start = enabled;
        Ok(())
    })
}
pub(super) fn snapshot_queue_status(state: &QueueState) -> Result<QueueStatus, String> {
    let data = state.data.lock().map_err(|_| "Queue lock poisoned")?;
    Ok(QueueStatus {
        auto_start: data.auto_start,
        worker_running: data.worker_running,
        paused: data.paused || data.stopping,
    })
}
pub(crate) fn snapshot_queue(state: &QueueState) -> Result<QueueSnapshot, String> {
    let data = state.data.lock().map_err(|_| "Queue lock poisoned")?;
    Ok(QueueSnapshot {
        revision: data.revision,
        pending: data.pending.iter().cloned().collect(),
        active: data.active.clone().map(|job| ActiveDownload {
            job,
            state: data.active_state,
        }),
        interrupted: data.interrupted.clone(),
    })
}
pub(super) fn is_queue_auto_start_enabled(state: &QueueState) -> Result<bool, String> {
    Ok(state
        .data
        .lock()
        .map_err(|_| "Queue lock poisoned")?
        .auto_start)
}
pub(crate) fn claim_worker_start(state: &QueueState) -> Result<bool, String> {
    let mut data = state.data.lock().map_err(|_| "Queue lock poisoned")?;
    if data.paused || data.stopping || data.worker_running {
        return Ok(false);
    }
    data.worker_running = true;
    Ok(true)
}
pub(crate) fn set_active_phase(state: &QueueState, phase: DownloadState) {
    if let Ok(mut data) = state.data.lock() {
        data.active_state = phase;
    }
}
pub(crate) fn worker_failed(state: &QueueState) {
    if let Ok(mut data) = state.data.lock() {
        data.worker_running = false;
        data.stopping = true;
    }
}
pub(super) fn next_worker_job(
    state: &QueueState,
    current_job_id: &Mutex<Option<String>>,
) -> Result<(Option<DownloadJob>, bool), String> {
    let mut data = state.data.lock().map_err(|_| "Queue lock poisoned")?;
    if data.paused || data.stopping || data.pending.is_empty() {
        data.worker_running = false;
        return Ok((None, data.paused || data.stopping));
    }
    let mut current = current_job_id
        .lock()
        .map_err(|_| "Current job lock poisoned")?;
    let mut next = data.clone();
    let job = next.pending.pop_front().expect("nonempty queue");
    next.active = Some(job.clone());
    next.active_state = downloading();
    next.active_video_key = normalize_video_url(&job.url).map(|url| url.key);
    state.persist(&mut next)?;
    *current = Some(job.id.clone());
    *data = next;
    Ok((Some(job), false))
}
#[derive(Default)]
pub(super) struct QueueRunSummary {
    pub(super) started: usize,
    pub(super) succeeded: usize,
}
impl QueueRunSummary {
    pub(super) fn should_notify(&self, enabled: bool) -> bool {
        enabled && self.started > 1 && self.succeeded == self.started
    }
}
pub(super) fn insert_unique_video_jobs(
    queue: &mut VecDeque<DownloadJob>,
    active_key: Option<&str>,
    candidates: Vec<(String, DownloadJob)>,
    summary: &mut LinkDumpQueueSummary,
) -> usize {
    let mut queued_keys: HashSet<_> = queue
        .iter()
        .filter_map(|job| normalize_video_url(&job.url).map(|url| url.key))
        .collect();
    if let Some(active_key) = active_key {
        queued_keys.insert(active_key.to_string());
    }
    let mut added = 0;
    for (key, job) in candidates {
        if queued_keys.insert(key) {
            queue.push_back(job);
            added += 1;
        } else {
            summary.skipped += 1;
        }
    }
    added
}
pub(crate) fn enqueue_unique(
    state: &QueueState,
    candidates: Vec<(String, DownloadJob)>,
    summary: &mut LinkDumpQueueSummary,
) -> Result<usize, String> {
    let mut delta = LinkDumpQueueSummary {
        received: 0,
        added: 0,
        skipped: 0,
        invalid: 0,
    };
    let added = state.update(|data| {
        Ok(insert_unique_video_jobs(
            &mut data.pending,
            data.active_video_key.as_deref(),
            candidates,
            &mut delta,
        ))
    })?;
    summary.skipped += delta.skipped;
    Ok(added)
}
pub(crate) fn enqueue_jobs(state: &QueueState, jobs: Vec<DownloadJob>) -> Result<(), String> {
    state.update(|data| {
        data.pending.extend(jobs);
        Ok(())
    })
}
pub(crate) fn remove_queued_job(state: &QueueState, id: &str) -> Result<bool, String> {
    state.update(|data| {
        let before = data.pending.len() + data.interrupted.len();
        data.pending.retain(|job| job.id != id);
        data.interrupted.retain(|entry| entry.job.id != id);
        Ok(before != data.pending.len() + data.interrupted.len())
    })
}
pub(crate) fn remove_waiting_at(state: &QueueState, number: usize) -> Result<DownloadJob, String> {
    state.update(|data| {
        let index = number.checked_sub(1).ok_or("Queue numbering starts at 1")?;
        if index < data.pending.len() {
            return Ok(data.pending.remove(index).expect("valid index"));
        }
        let index = index - data.pending.len();
        if index < data.interrupted.len() {
            return Ok(data.interrupted.remove(index).job);
        }
        Err(format!("No waiting queue item at position {number}"))
    })
}
pub(crate) fn retry_interrupted(state: &QueueState, id: &str) -> Result<DownloadJob, String> {
    state.update(|data| {
        let index = data
            .interrupted
            .iter()
            .position(|entry| entry.job.id == id)
            .ok_or("Interrupted job not found")?;
        let mut job = data.interrupted.remove(index).job;
        job.id = uuid::Uuid::new_v4().to_string();
        data.pending.push_back(job.clone());
        Ok(job)
    })
}
pub(crate) fn finalize_active_job_event(
    processes: &crate::process::ProcessState,
    queue: &QueueState,
    mut event: DownloadStateEvent,
    after_success: impl FnOnce() -> Result<(), String>,
) -> DownloadStateEvent {
    let Ok(mut data) = queue.data.lock() else {
        event.apply_result(Err(
            "Queue state lock poisoned; output file preserved".into()
        ));
        return event;
    };
    if let Ok(mut current) = processes.current_job_id.lock() {
        if let Ok(mut cancel) = processes.cancel_requested.lock() {
            if cancel.as_deref() == Some(event.id.as_str()) {
                *cancel = None;
                event.state = DownloadState::Cancelled;
                event.error = event
                    .output_path
                    .as_ref()
                    .map(|_| "Cancelled after output creation; output file preserved".to_string());
            }
        } else {
            event.apply_result(Err(
                "Cancellation state lock poisoned; output file preserved".into(),
            ));
        }
        if event.state == DownloadState::Success {
            event.apply_result(after_success());
        }
        let mut next = data.clone();
        if let Some(job) = next.active.take() {
            if processes
                .shutting_down
                .load(std::sync::atomic::Ordering::SeqCst)
                && event.state != DownloadState::Success
            {
                next.interrupted.push(crate::queue_store::recovered(
                    job,
                    event.output_path.clone(),
                ));
            }
        }
        next.active_video_key = None;
        if let Err(error) = queue.persist(&mut next) {
            event.apply_result(Err(error));
            next.stopping = true;
            next.worker_running = false;
        }
        *data = next;
        *current = None;
    } else {
        event.apply_result(Err(
            "Completion state lock poisoned; output file preserved".into()
        ));
    }
    event
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::download_rules::{prepare_download_job, request_from_preset, DownloadOptions};
    use crate::models::AppConfig;
    use crate::presets::download_preset_for_key;
    use crate::state::AppState;
    use crate::test_support::TempRoot;

    fn job(root: &TempRoot) -> DownloadJob {
        prepare_download_job(
            request_from_preset(
                download_preset_for_key(None),
                "https://example.com/queue-job".into(),
                false,
            ),
            DownloadOptions::from(&AppConfig::default()),
            root.root().to_string_lossy().into_owned(),
            "queue-job".into(),
        )
    }

    fn saved(state: &AppState) -> (i64, String) {
        state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT revision,snapshot_json FROM queue_state WHERE id=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
    }

    #[test]
    fn persisted_queue_comparison_matches_json_semantics_in_every_job_location() {
        fn at(data: &mut QueueData, location: usize) -> &mut DownloadJob {
            match location {
                0 => data.pending.front_mut().unwrap(),
                1 => data.active.as_mut().unwrap(),
                _ => &mut data.interrupted[0].job,
            }
        }
        let root = TempRoot::new("queue-comparison-contract");
        let mut data = QueueData::default();
        data.pending.push_back(job(&root));
        data.active = Some(job(&root));
        data.active.as_mut().unwrap().id = "active".into();
        let mut interrupted = job(&root);
        interrupted.id = "interrupted".into();
        data.interrupted.push(RecoveredDownload {
            job: interrupted,
            output_path: None,
            error: "Interrupted".into(),
        });
        let cuts = [
            None,
            Some(-0.0),
            Some(0.0),
            Some(1.25),
            Some(f64::NAN),
            Some(f64::INFINITY),
            Some(f64::NEG_INFINITY),
        ];
        for location in 0..3 {
            for before in cuts {
                at(&mut data, location).cut_start_time = before;
                for after in cuts {
                    let mut next = data.clone();
                    at(&mut next, location).cut_start_time = after;
                    assert_eq!(
                        data.same_persisted_state(&next),
                        serde_json::to_value(&data).unwrap()
                            == serde_json::to_value(&next).unwrap()
                    );
                    at(&mut next, location).title = Some("Changed Grüße 🌲 title".into());
                    assert!(!data.same_persisted_state(&next));
                }
            }
        }
        for error_change in [false, true] {
            let mut next = data.clone();
            if error_change {
                next.interrupted[0].error = "Different interruption".into();
            } else {
                next.interrupted[0].output_path = Some("/synthetic/retained.mp4".into());
            }
            assert!(!data.same_persisted_state(&next));
        }
    }

    #[test]
    fn serialized_queue_comparison_preserves_float_noops_and_exact_saved_payloads() {
        for (before, after) in [
            (Some(-0.0), Some(0.0)),
            (Some(0.0), Some(-0.0)),
            (None, Some(f64::NAN)),
            (Some(f64::NAN), None),
            (Some(f64::INFINITY), None),
            (Some(f64::NEG_INFINITY), Some(f64::NAN)),
        ] {
            let root = TempRoot::new("queue-json-noop");
            let state =
                crate::startup::load_from_dirs(&root.path("data"), &root.path("config")).unwrap();
            let mut job = job(&root);
            job.cut_start_time = before;
            enqueue_jobs(&state.queue, vec![job]).unwrap();
            let original = saved(&state);
            // These differ in Rust or JSON spelling, but were equal under the
            // original serde_json::Value comparison and must remain no-ops.
            assert_eq!(
                serde_json::to_value(before).unwrap(),
                serde_json::to_value(after).unwrap()
            );
            state
                .db
                .lock()
                .unwrap()
                .execute_batch("PRAGMA query_only=ON")
                .unwrap();
            state
                .queue
                .update(|data| {
                    data.pending[0].cut_start_time = after;
                    Ok(())
                })
                .unwrap();
            assert_eq!(saved(&state), original);
            {
                let data = state.queue.data.lock().unwrap();
                assert_eq!(data.revision, original.0);
                assert_eq!(
                    data.pending[0].cut_start_time.map(f64::to_bits),
                    after.map(f64::to_bits)
                );
            }
            state
                .db
                .lock()
                .unwrap()
                .execute_batch("PRAGMA query_only=OFF")
                .unwrap();
            set_queue_paused(&state.queue, true).unwrap();
            let persisted = saved(&state);
            assert_eq!(persisted.0, original.0 + 1);
            assert_eq!(
                persisted.1,
                serde_json::to_string(&*state.queue.data.lock().unwrap()).unwrap()
            );
        }
    }

    #[test]
    fn serialized_queue_comparison_preserves_runtime_only_changes_without_writes() {
        let root = TempRoot::new("queue-json-runtime");
        let state =
            crate::startup::load_from_dirs(&root.path("data"), &root.path("config")).unwrap();
        enqueue_jobs(&state.queue, vec![job(&root)]).unwrap();
        let original = saved(&state);
        state
            .db
            .lock()
            .unwrap()
            .execute_batch("PRAGMA query_only=ON")
            .unwrap();
        state
            .queue
            .update(|data| {
                data.revision += 1;
                data.worker_running = true;
                data.stopping = true;
                data.active_video_key = Some("synthetic-key".into());
                data.active_state = DownloadState::Success;
                Ok(())
            })
            .unwrap();
        assert_eq!(saved(&state), original);
        let data = state.queue.data.lock().unwrap();
        assert_eq!(data.revision, original.0 + 1);
        assert!(data.worker_running && data.stopping);
        assert_eq!(data.active_video_key.as_deref(), Some("synthetic-key"));
        assert_eq!(data.active_state, DownloadState::Success);
    }

    #[test]
    fn serialized_queue_comparison_preserves_validation_and_write_failure_rollback() {
        let root = TempRoot::new("queue-json-rollback");
        let state =
            crate::startup::load_from_dirs(&root.path("data"), &root.path("config")).unwrap();
        let mut job = job(&root);
        job.cut_start_time = Some(-0.0);
        job.title = Some("A literal -0.0 in a title is not a float".into());
        enqueue_jobs(&state.queue, vec![job]).unwrap();
        let revision = saved(&state).0;
        state
            .queue
            .update(|data| {
                data.pending[0].cut_start_time = Some(1.25);
                Ok(())
            })
            .unwrap();
        let original = saved(&state);
        assert_eq!(original.0, revision + 1);
        assert!(state
            .queue
            .update(|data| {
                data.pending[0].url = "not a URL".into();
                Ok(())
            })
            .unwrap_err()
            .contains("invalid URL"));
        assert_eq!(saved(&state), original);
        assert_eq!(
            state.queue.data.lock().unwrap().pending[0].url,
            "https://example.com/queue-job"
        );
        state
            .db
            .lock()
            .unwrap()
            .execute_batch("PRAGMA query_only=ON")
            .unwrap();
        assert!(state
            .queue
            .update(|data| {
                data.pending[0].cut_start_time = Some(2.5);
                Ok(())
            })
            .is_err());
        assert_eq!(saved(&state), original);
        let data = state.queue.data.lock().unwrap();
        assert_eq!(data.revision, original.0);
        assert_eq!(data.pending[0].cut_start_time, Some(1.25));
    }
}
