//! Offline acquisition of local media. Online download jobs never enter this worker.
use crate::database::Database;
use crate::files::OwnedTemporaryFile;
use crate::models::HistoryEntry;
use crate::process::{self, ProcessState};
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

const CANCELLED: &str = "Import cancelled.";
const FORMATS: &str = "mov,matroska,webm,avi,m4v,mp3,wav,flac,aac,ogg";

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct ImportRequest {
    pub(crate) paths: Vec<String>,
    pub(crate) storage: String,
    pub(crate) output_dir: Option<String>,
    #[serde(default)]
    pub(crate) transcribe: bool,
    #[serde(default)]
    pub(crate) ocr: bool,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct LocalSelection {
    pub(crate) path: String,
    pub(crate) filename: String,
    pub(crate) file_size_bytes: Option<i64>,
    pub(crate) media_type: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) duration_seconds: Option<i64>,
    pub(crate) width: Option<i64>,
    pub(crate) height: Option<i64>,
    pub(crate) video_codec: Option<String>,
    pub(crate) audio_codec: Option<String>,
    pub(crate) error: Option<String>,
}

#[derive(Clone, Serialize)]
pub(crate) struct ImportJob {
    pub(crate) revision: u64,
    pub(crate) id: String,
    pub(crate) path: String,
    pub(crate) filename: String,
    pub(crate) state: String,
    pub(crate) percent: f64,
    pub(crate) history_id: Option<String>,
    pub(crate) duplicate: Option<HistoryEntry>,
    pub(crate) error: Option<String>,
    #[serde(skip)]
    request: ImportRequest,
    #[serde(skip)]
    cancel: Arc<AtomicBool>,
    #[serde(skip)]
    processes: Arc<ProcessState>,
}

#[derive(Default)]
pub(crate) struct ImportState {
    jobs: Mutex<Vec<ImportJob>>,
    working: AtomicBool,
    stopping: AtomicBool,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

fn terminal(state: &str) -> bool {
    matches!(state, "success" | "duplicate" | "error" | "cancelled")
}

impl ImportState {
    pub(crate) fn snapshot(&self) -> Result<Vec<ImportJob>, String> {
        Ok(self
            .jobs
            .lock()
            .map_err(|_| "Import state unavailable")?
            .clone())
    }

    fn start_worker(
        &self,
        spawn: impl FnOnce() -> std::io::Result<std::thread::JoinHandle<()>>,
    ) -> Result<(), String> {
        let mut slot = self
            .worker
            .lock()
            .map_err(|_| "Import worker unavailable")?;
        if self.stopping.load(Ordering::SeqCst) {
            return Err("Application is shutting down.".into());
        }
        if self.working.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        if let Some(previous) = slot.take() {
            let _ = previous.join();
        }
        match spawn() {
            Ok(worker) => {
                *slot = Some(worker);
                Ok(())
            }
            Err(error) => {
                self.working.store(false, Ordering::SeqCst);
                let message =
                    format!("The import worker could not start. Retry the pending files: {error}");
                if let Ok(mut jobs) = self.jobs.lock() {
                    for job in jobs.iter_mut().filter(|job| job.state == "queued") {
                        job.state = "error".into();
                        job.error = Some(message.clone());
                        job.revision = job.revision.saturating_add(1);
                    }
                }
                Err(message)
            }
        }
    }

    pub(crate) fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        if let Ok(mut jobs) = self.jobs.lock() {
            for job in jobs.iter_mut().filter(|job| !terminal(&job.state)) {
                cancel_processes(job);
                job.revision = job.revision.saturating_add(1);
            }
        }
        // Joining after releasing jobs lets the worker finish its cancellation
        // path and drop every owned file guard before the application exits.
        if let Ok(mut worker) = self.worker.lock() {
            if let Some(worker) = worker.take() {
                let _ = worker.join();
            }
        }
    }
}

fn cancel_processes(job: &ImportJob) {
    job.cancel.store(true, Ordering::SeqCst);
    job.processes.shutting_down.store(true, Ordering::SeqCst);
    if let Ok(child) = job.processes.current_child.lock() {
        if let Some(child) = child.as_ref() {
            if let Ok(mut child) = child.lock() {
                let _ = process::terminate_child_process_tree(&mut child);
            }
        }
    }
}

fn check(job: &ImportJob) -> Result<(), String> {
    if job.cancel.load(Ordering::SeqCst) {
        Err(CANCELLED.into())
    } else {
        Ok(())
    }
}

fn emit(app: &AppHandle) {
    if let Ok(jobs) = app.state::<AppState>().local_import.snapshot() {
        let _ = app.emit("local:imports", jobs);
    }
}

fn update(app: &AppHandle, id: &str, change: impl FnOnce(&mut ImportJob)) {
    if let Ok(mut jobs) = app.state::<AppState>().local_import.jobs.lock() {
        if let Some(job) = jobs.iter_mut().find(|job| job.id == id) {
            change(job);
            job.revision = job.revision.saturating_add(1);
        }
    }
    emit(app);
}

fn phase(app: &AppHandle, job: &ImportJob, state: &str, percent: f64) {
    update(app, &job.id, |job| {
        job.state = state.into();
        job.percent = percent;
    });
}

pub(crate) fn enqueue(
    app: &AppHandle,
    mut request: ImportRequest,
) -> Result<Vec<ImportJob>, String> {
    if request.paths.is_empty() || request.paths.len() > 512 {
        return Err("Choose between 1 and 512 media files.".into());
    }
    if !matches!(request.storage.as_str(), "copy" | "reference") {
        return Err("Choose a supported storage option.".into());
    }
    let state = app.state::<AppState>();
    if state.local_import.stopping.load(Ordering::SeqCst) {
        return Err("Application is shutting down.".into());
    }
    if request.storage == "copy" {
        request.output_dir = Some(crate::runtime::resolve_output_dir(
            &state.config,
            request.output_dir.clone(),
        )?);
    }
    {
        let mut jobs = state
            .local_import
            .jobs
            .lock()
            .map_err(|_| "Import state unavailable")?;
        for path in &request.paths {
            jobs.push(ImportJob {
                revision: 0,
                id: Uuid::new_v4().to_string(),
                path: path.clone(),
                filename: Path::new(path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into(),
                state: "queued".into(),
                percent: 0.0,
                history_id: None,
                duplicate: None,
                error: None,
                request: request.clone(),
                cancel: Arc::new(AtomicBool::new(false)),
                processes: Arc::new(ProcessState::default()),
            });
        }
    }
    ensure_worker(app)?;
    emit(app);
    state.local_import.snapshot()
}

pub(crate) fn cancel(app: &AppHandle, id: &str) -> Result<Vec<ImportJob>, String> {
    let state = app.state::<AppState>();
    let job = {
        let mut jobs = state
            .local_import
            .jobs
            .lock()
            .map_err(|_| "Import state unavailable")?;
        let job = jobs
            .iter_mut()
            .find(|job| job.id == id)
            .ok_or("Import not found.")?;
        if terminal(&job.state) {
            return Ok(jobs.clone());
        }
        cancel_processes(job);
        job.revision = job.revision.saturating_add(1);
        if job.state == "queued" {
            job.state = "cancelled".into();
            job.error = Some(CANCELLED.into());
        }
        job.clone()
    };
    if let Some(history_id) = &job.history_id {
        if let Ok(status) = crate::history_transcription::status(
            &state.db,
            &state.history_transcription,
            history_id,
        ) {
            if let Some(progress) = status.progress.filter(|p| p.status == "running") {
                let _ = state
                    .history_transcription
                    .cancel(history_id, &progress.attempt_id);
            }
        }
        if let Ok(Some(progress)) = state.ocr.progress(history_id) {
            if progress.status == "running" {
                let _ = state
                    .ocr
                    .cancel(&state.db, history_id, &progress.attempt_id);
            }
        }
    }
    emit(app);
    state.local_import.snapshot()
}

pub(crate) fn retry(app: &AppHandle, id: &str) -> Result<Vec<ImportJob>, String> {
    let state = app.state::<AppState>();
    {
        let mut jobs = state
            .local_import
            .jobs
            .lock()
            .map_err(|_| "Import state unavailable")?;
        let job = jobs
            .iter_mut()
            .find(|job| job.id == id)
            .ok_or("Import not found.")?;
        if !matches!(job.state.as_str(), "error" | "cancelled") {
            return Err("Only failed or cancelled imports can be retried.".into());
        }
        job.cancel = Arc::new(AtomicBool::new(false));
        job.processes = Arc::new(ProcessState::default());
        job.state = "queued".into();
        job.percent = 0.0;
        job.error = None;
        job.revision = job.revision.saturating_add(1);
    }
    ensure_worker(app)?;
    emit(app);
    state.local_import.snapshot()
}

fn ensure_worker(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let worker_app = app.clone();
    let result = state.local_import.start_worker(|| {
        std::thread::Builder::new()
            .name("pinefetch-local-import".into())
            .spawn(move || worker_loop(worker_app))
    });
    if result.is_err() {
        emit(app);
    }
    result
}

fn worker_loop(app: AppHandle) {
    loop {
        let state = app.state::<AppState>();
        let job = {
            let Ok(mut jobs) = state.local_import.jobs.lock() else {
                return;
            };
            if state.local_import.stopping.load(Ordering::SeqCst) {
                state.local_import.working.store(false, Ordering::SeqCst);
                return;
            }
            match jobs.iter_mut().find(|job| job.state == "queued") {
                Some(job) => {
                    job.state = "inspecting".into();
                    job.revision = job.revision.saturating_add(1);
                    job.clone()
                }
                None => {
                    state.local_import.working.store(false, Ordering::SeqCst);
                    return;
                }
            }
        };
        emit(&app);
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&app, &job)));
        let result =
            outcome.unwrap_or_else(|_| Err("Import could not finish. Retry this file.".into()));
        update(&app, &job.id, |current| finish_job(current, result));
    }
}

fn finish_job(current: &mut ImportJob, result: Result<(), String>) {
    // Called while holding jobs, the same lock used to accept cancellation.
    if current.cancel.load(Ordering::SeqCst) {
        current.state = "cancelled".into();
        current.error = Some(CANCELLED.into());
    } else if let Err(error) = result {
        current.state = "error".into();
        current.error = Some(error);
    } else if current.state != "duplicate" {
        current.state = "success".into();
        current.percent = 100.0;
    }
}

fn tools(
    app: &AppHandle,
    active_processes: Option<&ProcessState>,
) -> Result<(PathBuf, PathBuf), String> {
    let state = app.state::<AppState>();
    let configured = state
        .config
        .lock()
        .map_err(|_| "Config unavailable")?
        .yt_dlp_path
        .clone();
    let directory = crate::runtime::resolve_ffmpeg_location(
        app,
        configured.as_deref().unwrap_or(""),
        active_processes,
        &state.processes,
    )
    .ok_or("FFmpeg and ffprobe are required to inspect local media. Check Settings.")?;
    Ok((
        Path::new(&directory).join(crate::runtime::ffprobe_tool_name()),
        Path::new(&directory).join(crate::runtime::ffmpeg_tool_name()),
    ))
}

pub(crate) fn validate_path(path: &str) -> Result<PathBuf, String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("Choose an absolute local file path.".into());
    }
    let metadata = fs::symlink_metadata(path)
        .map_err(|_| "The file is missing or inaccessible. Choose it again.")?;
    if metadata.file_type().is_symlink() {
        return Err("Choose the original media file instead of a symbolic link.".into());
    }
    if !metadata.is_file() || metadata.len() == 0 {
        return Err("Choose a non-empty video or audio file.".into());
    }
    fs::canonicalize(path).map_err(|_| "The file cannot be accessed.".into())
}

fn open_source(path: &Path) -> Result<File, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options
        .open(path)
        .map_err(|_| "The media file is unreadable.")?;
    if !file
        .metadata()
        .map_err(|_| "The media file is unreadable.")?
        .is_file()
    {
        return Err("Choose a regular media file.".into());
    }
    Ok(file)
}

pub(crate) fn inspect_paths(
    app: &AppHandle,
    paths: Vec<String>,
) -> Result<Vec<LocalSelection>, String> {
    if paths.len() > 512 {
        return Err("Choose at most 512 files at once.".into());
    }
    let (probe, _) = tools(app, None)?;
    Ok(paths
        .into_iter()
        .map(|path| {
            let result = inspect_path(&probe, &path);
            result.unwrap_or_else(|error| LocalSelection {
                filename: Path::new(&path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into(),
                path,
                file_size_bytes: None,
                media_type: None,
                title: None,
                duration_seconds: None,
                width: None,
                height: None,
                video_codec: None,
                audio_codec: None,
                error: Some(error),
            })
        })
        .collect())
}

// Selection replies retain the exact requested path, including aliases such as
// /tmp. Acquisition resolves and validates the current canonical file again.
fn inspect_path(probe: &Path, path: &str) -> Result<LocalSelection, String> {
    let canonical = validate_path(path)?;
    let mut media = inspect(probe, &canonical, None)?;
    media.path = path.into();
    Ok(media)
}

fn restricted_input(command: &mut Command) {
    command.args(["-protocol_whitelist", "file", "-format_whitelist", FORMATS]);
}

fn inspect(
    probe: &Path,
    path: &Path,
    processes: Option<&ProcessState>,
) -> Result<LocalSelection, String> {
    let mut command = Command::new(probe);
    command.args(["-v", "error"]);
    restricted_input(&mut command);
    command
        .args(["-show_format", "-show_streams", "-of", "json"])
        .arg(path);
    let output = process::run_command_output_limited(
        command,
        processes,
        None,
        Some(Duration::from_secs(30)),
        2 * 1024 * 1024,
    )
    .map_err(|e| format!("Media inspection failed: {e}"))?;
    if !output.status.success() {
        return Err("This file is not a supported, readable video or audio file.".into());
    }
    let value: Value =
        serde_json::from_slice(&output.stdout).map_err(|_| "Media metadata could not be read.")?;
    selection(path, &value)
}

fn selection(path: &Path, value: &Value) -> Result<LocalSelection, String> {
    let streams = value["streams"]
        .as_array()
        .ok_or("The file contains no media streams.")?;
    let video = streams.iter().find(|s| {
        s["codec_type"] == "video" && s["disposition"]["attached_pic"].as_i64().unwrap_or(0) == 0
    });
    let audio = streams.iter().find(|s| s["codec_type"] == "audio");
    if video.is_none() && audio.is_none() {
        return Err("The file contains no supported audio or video streams.".into());
    }
    let supported_codec = |stream: &Value| {
        stream["codec_name"]
            .as_str()
            .is_some_and(|codec| !codec.is_empty() && codec != "unknown")
    };
    if video.is_some_and(|stream| {
        !supported_codec(stream)
            || stream["width"].as_i64().unwrap_or(0) <= 0
            || stream["height"].as_i64().unwrap_or(0) <= 0
    }) || (video.is_none() && audio.is_some_and(|stream| !supported_codec(stream)))
    {
        return Err("The file contains an unsupported or incomplete media stream.".into());
    }
    let filename = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let title = value["format"]["tags"]["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| path.file_stem().map(|s| s.to_string_lossy().into()));
    let duration = value["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n >= 0.0 && *n <= i64::MAX as f64)
        .map(|n| n.round() as i64);
    Ok(LocalSelection {
        path: path.to_string_lossy().into(),
        filename,
        title,
        duration_seconds: duration,
        file_size_bytes: Some(
            i64::try_from(
                fs::metadata(path)
                    .map_err(|_| "The media file is unavailable.")?
                    .len(),
            )
            .map_err(|_| "The file is too large.")?,
        ),
        media_type: Some(if video.is_some() { "video" } else { "audio" }.into()),
        width: video.and_then(|s| s["width"].as_i64()),
        height: video.and_then(|s| s["height"].as_i64()),
        video_codec: video
            .and_then(|s| s["codec_name"].as_str())
            .map(String::from),
        audio_codec: audio
            .and_then(|s| s["codec_name"].as_str())
            .map(String::from),
        error: None,
    })
}

struct Published {
    path: PathBuf,
    owned: fs::Metadata,
    keep: bool,
}
impl Drop for Published {
    fn drop(&mut self) {
        if self.keep {
            return;
        }
        if let Ok(current) = fs::symlink_metadata(&self.path) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if current.dev() != self.owned.dev() || current.ino() != self.owned.ino() {
                    return;
                }
            }
            if current.is_file() {
                let _ = fs::remove_file(&self.path);
            }
        }
    }
}

fn publish(
    temp: &OwnedTemporaryFile,
    directory: &Path,
    name: &str,
    job: &ImportJob,
) -> Result<Published, String> {
    publish_with_link(temp, directory, name, &mut || check(job), |from, to| {
        fs::hard_link(from, to)
    })
}

fn publish_with_link(
    temp: &OwnedTemporaryFile,
    directory: &Path,
    name: &str,
    check: &mut dyn FnMut() -> Result<(), String>,
    link: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> Result<Published, String> {
    if Path::new(name).components().count() != 1
        || !matches!(
            Path::new(name).components().next(),
            Some(std::path::Component::Normal(_))
        )
    {
        return Err("The media filename is invalid.".into());
    }
    let owned = fs::metadata(&temp.path).map_err(|e| e.to_string())?;
    for index in 0..10_000 {
        check()?;
        let original = Path::new(name);
        let candidate = directory.join(if index == 0 {
            name.into()
        } else {
            format!(
                "{} ({index}){}",
                original.file_stem().unwrap_or_default().to_string_lossy(),
                original
                    .extension()
                    .map(|e| format!(".{}", e.to_string_lossy()))
                    .unwrap_or_default()
            )
        });
        match link(&temp.path, &candidate) {
            Ok(()) => {
                return Ok(Published {
                    owned: owned.clone(),
                    path: candidate,
                    keep: false,
                })
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => {
                // exFAT and some network volumes cannot hard-link. Reserve the
                // final name atomically, then stream into our own guarded inode.
                let mut options = fs::OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let mut output = match options.open(&candidate) {
                    Ok(file) => file,
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => {
                        return Err(format!("The imported copy could not be published: {error}"))
                    }
                };
                let published = Published {
                    owned: output.metadata().map_err(|e| e.to_string())?,
                    path: candidate,
                    keep: false,
                };
                let mut input = open_source(&temp.path)?;
                let mut buffer = [0; 64 * 1024];
                loop {
                    check()?;
                    let count = input.read(&mut buffer).map_err(|e| e.to_string())?;
                    if count == 0 {
                        break;
                    }
                    output
                        .write_all(&buffer[..count])
                        .map_err(|e| e.to_string())?;
                }
                output.sync_all().map_err(|e| e.to_string())?;
                check()?;
                return Ok(published);
            }
        }
    }
    Err("Too many files have the same name. Choose another PineFetch folder.".into())
}

fn hash(
    job: &ImportJob,
    file: &mut File,
    size: u64,
    progress: &mut dyn FnMut(&str, f64),
) -> Result<String, String> {
    let mut last = -1;
    crate::hashing::sha256_from_reader(file, |bytes| {
        check(job)?;
        let percent = if size == 0 {
            0
        } else {
            ((bytes as f64 / size as f64) * 100.0) as i32
        };
        if percent != last {
            progress("hashing", percent as f64);
            last = percent;
        }
        check(job)?;
        Ok(())
    })
}

fn copy_source(
    job: &ImportJob,
    file: &mut File,
    media: &LocalSelection,
    directory: &Path,
    expected: &str,
    progress: &mut dyn FnMut(&str, f64),
) -> Result<Published, String> {
    let size = media.file_size_bytes.unwrap_or(0) as u64;
    fs::create_dir_all(directory)
        .map_err(|e| format!("The PineFetch folder cannot be opened: {e}"))?;
    let directory = fs::canonicalize(directory)
        .map_err(|e| format!("The PineFetch folder cannot be opened: {e}"))?;
    let mut temp = OwnedTemporaryFile::create_at(
        directory.join(format!(".pinefetch-import-{}.part", job.id)),
    )?;
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut buffer = [0; 64 * 1024];
    let mut total = 0;
    let mut last = -1;
    loop {
        check(job)?;
        let count = file
            .read(&mut buffer)
            .map_err(|e| format!("The source file cannot be read: {e}"))?;
        if count == 0 {
            break;
        }
        temp.write_all(&buffer[..count])
            .map_err(|e| format!("The imported copy cannot be written: {e}"))?;
        total += count as u64;
        let percent = if size == 0 {
            0
        } else {
            ((total as f64 / size as f64) * 100.0) as i32
        };
        if percent != last {
            progress("copying", percent as f64);
            last = percent;
        }
    }
    temp.sync()?;
    let mut copied = File::open(&temp.path).map_err(|e| e.to_string())?;
    if crate::hashing::sha256_from_reader(&mut copied, |_| check(job))? != expected {
        return Err("The source file changed while it was being copied. Retry the import.".into());
    }
    check(job)?;
    publish(&temp, &directory, &media.filename, job)
}

fn thumbnail(
    job: &ImportJob,
    ffmpeg: &Path,
    source: &Path,
    video: bool,
    directory: &Path,
) -> Option<Published> {
    fs::create_dir_all(directory).ok()?;
    let temp =
        OwnedTemporaryFile::create_at(directory.join(format!("{}.png", Uuid::new_v4()))).ok()?;
    let mut command = Command::new(ffmpeg);
    command.args(["-v", "error", "-nostdin", "-y"]);
    restricted_input(&mut command);
    command
        .arg("-i")
        .arg(source)
        .args([
            "-map",
            if video { "0:V:0" } else { "0:v:0" },
            "-frames:v",
            "1",
            "-vf",
            "scale=480:-2",
            "-update",
            "1",
        ])
        .arg(&temp.path);
    let result = process::run_command_output_limited(
        command,
        Some(&job.processes),
        None,
        Some(Duration::from_secs(20)),
        128 * 1024,
    )
    .ok()?;
    if !result.status.success() || fs::metadata(&temp.path).ok()?.len() == 0 {
        return None;
    }
    publish(&temp, directory, &format!("{}.png", job.id), job).ok()
}

struct AcquisitionContext<'a> {
    db: &'a Database,
    probe: &'a Path,
    ffmpeg: &'a Path,
    artwork_directory: &'a Path,
}

enum Acquisition {
    Imported(HistoryEntry),
    Duplicate(HistoryEntry),
}

fn source_unchanged(before: &fs::Metadata, path: &Path) -> Result<(), String> {
    let after =
        fs::symlink_metadata(path).map_err(|_| "The source file moved during import. Retry it.")?;
    if !after.is_file()
        || before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
    {
        return Err("The source file changed during import. Retry it.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != after.dev() || before.ino() != after.ino() {
            return Err("The source file was replaced during import. Retry it.".into());
        }
    }
    Ok(())
}

fn find_media_duplicate(
    db: &Database,
    job: &ImportJob,
    expected: &str,
    size: u64,
    progress: &mut dyn FnMut(&str, f64),
) -> Result<Option<HistoryEntry>, String> {
    if let Some(entry) = crate::history::find_duplicate_by_sha256(db, expected)? {
        return Ok(Some(entry));
    }
    // Older downloads can lack a digest, and transcript-only entries hash the
    // TXT rather than their retained video. Inspect those existing local paths
    // without holding SQLite during filesystem work or rewriting provenance.
    let candidates = {
        let conn = db.lock().map_err(|_| "Database unavailable")?;
        let mut query = conn.prepare("SELECT id FROM history_entries WHERE sha256 IS NULL OR medium='transcript' ORDER BY created_at,id").map_err(|e| e.to_string())?;
        let rows = query
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?
    };
    for id in candidates {
        check(job)?;
        let Ok(path) = crate::history::local_history_media_path(db, &id) else {
            continue;
        };
        let Ok(mut file) = open_source(&path) else {
            continue;
        };
        let Ok(before) = file.metadata() else {
            continue;
        };
        if before.len() != size {
            continue;
        }
        let actual = hash(job, &mut file, size, progress);
        check(job)?;
        if actual.as_deref() == Ok(expected) && source_unchanged(&before, &path).is_ok() {
            return Ok(
                crate::history::get_history_details_from_db(db, &id)?.map(|details| details.entry)
            );
        }
    }
    Ok(None)
}

// The native worker and integration tests use this same acquisition service.
// Publication guards own every new file until the supplied transactional write
// succeeds; failing, cancelling, or losing a duplicate race drops all copies.
fn acquire_media(
    context: &AcquisitionContext<'_>,
    job: &ImportJob,
    progress: &mut dyn FnMut(&str, f64),
    persist: impl FnOnce(&HistoryEntry) -> Result<(), String>,
) -> Result<Acquisition, String> {
    check(job)?;
    let path = validate_path(&job.path)?;
    let mut source = open_source(&path)?;
    let before = source.metadata().map_err(|e| e.to_string())?;
    let media = inspect(context.probe, &path, Some(&job.processes))?;
    let sha256 = hash(job, &mut source, before.len(), progress)?;
    check(job)?;
    if let Some(duplicate) = find_media_duplicate(context.db, job, &sha256, before.len(), progress)?
    {
        return Ok(Acquisition::Duplicate(duplicate));
    }
    let mut managed = if job.request.storage == "copy" {
        Some(copy_source(
            job,
            &mut source,
            &media,
            Path::new(
                job.request
                    .output_dir
                    .as_deref()
                    .ok_or("Choose a PineFetch folder.")?,
            ),
            &sha256,
            progress,
        )?)
    } else {
        None
    };
    source_unchanged(&before, &path)?;
    let output = managed.as_ref().map(|p| p.path.as_path()).unwrap_or(&path);
    let mut artwork = thumbnail(
        job,
        context.ffmpeg,
        output,
        media.media_type.as_deref() == Some("video"),
        context.artwork_directory,
    );
    check(job)?;
    let now = crate::files::current_timestamp_millis();
    let entry = HistoryEntry {
        id: Uuid::new_v4().to_string(),
        url: None,
        title: media.title,
        uploader: None,
        filename: output.file_name().map(|s| s.to_string_lossy().into()),
        thumbnail: artwork.as_ref().map(|p| p.path.to_string_lossy().into()),
        upload_date: None,
        timestamp: None,
        duration_seconds: media.duration_seconds,
        file_size_bytes: media.file_size_bytes,
        sha256: Some(sha256.clone()),
        medium: media.media_type,
        source: Some("local".into()),
        platform: None,
        output_path: Some(output.to_string_lossy().into()),
        pinefetch_version: Some(env!("CARGO_PKG_VERSION").into()),
        created_at: now,
        completed_at: Some(now),
        provenance: if managed.is_some() {
            "managed_local"
        } else {
            "external_local"
        }
        .into(),
        imported_at: Some(now.to_string()),
        original_path: Some(path.to_string_lossy().into()),
        width: media.width,
        height: media.height,
        video_codec: media.video_codec,
        audio_codec: media.audio_codec,
    };
    progress("saving", 100.0);
    check(job)?;
    source_unchanged(&before, &path)?;
    if let Err(error) = persist(&entry) {
        // Another job/process may have committed the same bytes after the first
        // lookup. Expose that record and let guards remove our uncommitted files.
        if let Some(duplicate) = crate::history::find_duplicate_by_sha256(context.db, &sha256)? {
            return Ok(Acquisition::Duplicate(duplicate));
        }
        return Err(error);
    }
    if let Some(file) = managed.as_mut() {
        file.keep = true;
    }
    if let Some(file) = artwork.as_mut() {
        file.keep = true;
    }
    Ok(Acquisition::Imported(entry))
}

fn run(app: &AppHandle, job: &ImportJob) -> Result<(), String> {
    check(job)?;
    let state = app.state::<AppState>();
    let history_id = if let Some(id) = &job.history_id {
        id.clone()
    } else {
        let (probe, ffmpeg) = tools(app, Some(&job.processes))?;
        let artwork_directory = app
            .path()
            .app_cache_dir()
            .map_err(|e| e.to_string())?
            .join("import-artwork");
        let context = AcquisitionContext {
            db: &state.db,
            probe: &probe,
            ffmpeg: &ffmpeg,
            artwork_directory: &artwork_directory,
        };
        let mut last_phase = String::new();
        let mut last_emit: Option<Instant> = None;
        let outcome = acquire_media(
            &context,
            job,
            &mut |name, percent| {
                let now = Instant::now();
                if last_phase != name
                    || percent >= 100.0
                    || last_emit
                        .is_none_or(|last| now.duration_since(last) >= Duration::from_millis(100))
                {
                    phase(app, job, name, percent);
                    last_phase = name.into();
                    last_emit = Some(now);
                }
            },
            |entry| {
                // Cancellation and publication share the state lock. Once committed,
                // History stays available if optional processing is cancelled.
                let mut jobs = state
                    .local_import
                    .jobs
                    .lock()
                    .map_err(|_| "Import state unavailable")?;
                check(job)?;
                crate::history::insert_local_history_entry(&state.db, entry)?;
                if let Some(current) = jobs.iter_mut().find(|j| j.id == job.id) {
                    current.history_id = Some(entry.id.clone());
                }
                Ok(())
            },
        )?;
        match outcome {
            Acquisition::Duplicate(duplicate) => {
                update(app, &job.id, |job| {
                    job.state = "duplicate".into();
                    job.duplicate = Some(duplicate);
                });
                return Ok(());
            }
            Acquisition::Imported(entry) => {
                let _ = app.emit(crate::events::HISTORY_CHANGED, ());
                entry.id
            }
        }
    };
    process_media(app, job, &history_id)
}

fn run_optional_processing(
    job: &ImportJob,
    transcribe: impl FnOnce() -> Result<(), String>,
    ocr: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let mut failures = Vec::new();
    check(job)?;
    if job.request.transcribe {
        if let Err(error) = transcribe() {
            failures.push(format!("Transcript: {error}"));
        }
    }
    check(job)?;
    if job.request.ocr {
        if let Err(error) = ocr() {
            failures.push(format!("OCR: {error}"));
        }
    }
    check(job)?;
    if failures.is_empty() {
        Ok(())
    } else {
        Err(format!("Media imported. {}", failures.join("; ")))
    }
}

fn process_media(app: &AppHandle, job: &ImportJob, id: &str) -> Result<(), String> {
    run_optional_processing(
        job,
        || process_transcript(app, job, id),
        || process_ocr(app, job, id),
    )
}

fn process_transcript(app: &AppHandle, job: &ImportJob, id: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    let status = crate::history_transcription::status(&state.db, &state.history_transcription, id)?;
    if status.transcript_available {
        return Ok(());
    }
    phase(app, job, "transcribing", 0.0);
    let attempt = crate::commands::start_history_transcription_internal(
        app.clone(),
        id.into(),
        Some(&job.processes),
    )?;
    loop {
        if job.cancel.load(Ordering::SeqCst) {
            let _ = state.history_transcription.cancel(id, &attempt.attempt_id);
            return Err(CANCELLED.into());
        }
        let status =
            crate::history_transcription::status(&state.db, &state.history_transcription, id)?;
        if status.transcript_available {
            return Ok(());
        }
        if let Some(progress) = status.progress {
            match progress.status.as_str() {
                "completed" => return Ok(()),
                "error" | "failed" | "cancelled" => {
                    return Err(progress.message.unwrap_or_else(|| {
                        "Transcription did not finish. Retry in History.".into()
                    }))
                }
                _ => {}
            }
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

fn process_ocr(app: &AppHandle, job: &ImportJob, id: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    let details = crate::history::get_history_details_from_db(&state.db, id)?
        .ok_or("Imported History entry is unavailable.")?;
    if details.entry.medium.as_deref() != Some("video") {
        return Ok(());
    }
    // Retry only unfinished work; a successful OCR result remains available
    // when the independent transcription stage fails or is retried.
    let complete: bool = state.db.lock().map_err(|_| "Database unavailable")?
        .query_row("SELECT EXISTS(SELECT 1 FROM history_ocr AS ocr JOIN history_entries AS history ON history.id=ocr.history_entry_id WHERE history.id=?1 AND ocr.result_created_at IS NOT NULL AND ocr.source_sha256=history.sha256)", [id], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if complete {
        return Ok(());
    }
    phase(app, job, "ocr", 0.0);
    let attempt = crate::commands::start_history_ocr_internal(
        app.clone(),
        &state,
        id.into(),
        Some(&job.processes),
    )?;
    wait_for_ocr_attempt(&state.db, &state.ocr, id, &attempt.attempt_id, &job.cancel)
}

pub(super) fn wait_for_ocr_attempt(
    db: &Database,
    state: &crate::ocr::OcrState,
    id: &str,
    attempt: &str,
    cancel: &AtomicBool,
) -> Result<(), String> {
    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = state.cancel(db, id, attempt);
            return Err(CANCELLED.into());
        }
        let progress = state.attempt_progress(id, attempt)?.ok_or_else(|| {
            "OCR attempt is no longer available. Retry OCR in History.".to_string()
        })?;
        match progress.status.as_str() {
            "running" => {}
            "completed" => return Ok(()),
            _ => {
                return Err(progress
                    .message
                    .unwrap_or_else(|| "OCR did not finish. Retry OCR in History.".into()))
            }
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

pub(crate) fn relink(app: &AppHandle, id: &str, replacement: &str) -> Result<HistoryEntry, String> {
    let (probe, _) = tools(app, None)?;
    let entry = relink_file(&app.state::<AppState>().db, &probe, id, replacement)?;
    let _ = app.emit(crate::events::HISTORY_CHANGED, ());
    Ok(entry)
}

fn relink_file(
    db: &Database,
    probe: &Path,
    id: &str,
    replacement: &str,
) -> Result<HistoryEntry, String> {
    let mut entry = crate::history::get_history_details_from_db(db, id)?
        .ok_or("History entry not found.")?
        .entry;
    if entry.provenance != "external_local" {
        return Err("Only externally referenced media can be located again.".into());
    }
    let path = validate_path(replacement)?;
    let mut source = open_source(&path)?;
    let before = source.metadata().map_err(|e| e.to_string())?;
    inspect(probe, &path, None)?;
    let actual = crate::hashing::sha256_from_reader(&mut source, |_| Ok(()))?;
    source_unchanged(&before, &path)?;
    if entry.sha256.as_deref() != Some(actual.as_str()) {
        return Err(
            "The selected file does not match the stored SHA-256. The reference was not changed."
                .into(),
        );
    }
    let conn = db.lock().map_err(|_| "Database unavailable")?;
    let transaction = crate::database::write_transaction(&conn)?;
    let path = path.to_string_lossy().to_string();
    let changed = transaction.execute("UPDATE history_entries SET output_path=?1 WHERE id=?2 AND provenance='external_local' AND sha256=?3", rusqlite::params![path,id,actual]).map_err(|e| e.to_string())?;
    if changed != 1 {
        return Err("The saved reference changed. Reopen History and try again.".into());
    }
    transaction
        .execute(
            "UPDATE transcriptions SET media_path=?1, media_path_known=1 WHERE history_entry_id=?2",
            rusqlite::params![path, id],
        )
        .map_err(|e| e.to_string())?;
    transaction.commit().map_err(|e| e.to_string())?;
    entry.output_path = Some(path);
    Ok(entry)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempRoot;
    use rusqlite::params;
    use std::net::{Ipv4Addr, TcpListener};

    #[test]
    fn integration_optional_processing_keeps_independent_failures_and_honors_cancellation() {
        let fixture = Fixture::new();
        let mut job = fixture.job(Path::new("/media/clip.mp4"), "reference");
        job.request.transcribe = true;
        job.request.ocr = true;
        let ran_ocr = AtomicBool::new(false);
        let error = run_optional_processing(
            &job,
            || Err("Whisper model unavailable".into()),
            || {
                ran_ocr.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(ran_ocr.load(Ordering::SeqCst));
        assert!(error.contains("Media imported. Transcript: Whisper model unavailable"));
        let error = run_optional_processing(
            &job,
            || Err("transcript failed".into()),
            || Err("ocr failed".into()),
        )
        .unwrap_err();
        assert!(error.contains("Transcript: transcript failed; OCR: ocr failed"));
        ran_ocr.store(false, Ordering::SeqCst);
        let error = run_optional_processing(
            &job,
            || {
                job.cancel.store(true, Ordering::SeqCst);
                Err(CANCELLED.into())
            },
            || {
                ran_ocr.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .unwrap_err();
        assert_eq!(error, CANCELLED);
        assert!(!ran_ocr.load(Ordering::SeqCst));
    }

    struct Fixture {
        root: TempRoot,
        db: Database,
        probe: PathBuf,
        ffmpeg: PathBuf,
    }

    fn tool(name: &str) -> PathBuf {
        let executable = format!("{name}{}", std::env::consts::EXE_SUFFIX);
        let mut directories =
            vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/ffmpeg-runtime")];
        if let Some(directory) = std::env::var_os("PINEFETCH_TEST_FFMPEG_DIR") {
            directories.insert(0, directory.into());
        }
        if let Some(path) = std::env::var_os("PATH") {
            directories.extend(std::env::split_paths(&path));
        }
        directories.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
        directories.into_iter().map(|directory| directory.join(&executable))
            .find(|path| path.is_file())
            .unwrap_or_else(|| panic!("Real local import integration tests require {executable}; prepare the existing FFmpeg runtime or set PINEFETCH_TEST_FFMPEG_DIR"))
    }

    impl Fixture {
        fn new() -> Self {
            let root = TempRoot::new("local-import-service");
            let db = Database::new(crate::database::open(&root.path("history.sqlite3")).unwrap());
            Self {
                root,
                db,
                probe: tool("ffprobe"),
                ffmpeg: tool("ffmpeg"),
            }
        }

        fn media(&self, name: &str, video: bool) -> PathBuf {
            let path = self.root.path(name);
            let mut command = Command::new(&self.ffmpeg);
            command.args([
                "-hide_banner",
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
            ]);
            if video {
                command.args([
                    "color=c=blue:s=320x180:r=10",
                    "-t",
                    "0.5",
                    "-c:v",
                    "mpeg4",
                    "-metadata",
                    "title=Local fixture clip",
                ]);
            } else {
                command.args([
                    "sine=frequency=440:sample_rate=16000",
                    "-t",
                    "1",
                    "-c:a",
                    "pcm_s16le",
                    "-metadata",
                    "title=Local field recording",
                ]);
            }
            command.arg(&path);
            let output = process::run_command_output_limited(
                command,
                None,
                None,
                Some(Duration::from_secs(10)),
                64 * 1024,
            )
            .unwrap();
            assert!(
                output.status.success(),
                "generate real media: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            path
        }

        fn job(&self, path: &Path, storage: &str) -> ImportJob {
            let request = ImportRequest {
                paths: vec![path.to_string_lossy().into()],
                storage: storage.into(),
                output_dir: Some(self.root.path("managed").to_string_lossy().into()),
                transcribe: false,
                ocr: false,
            };
            ImportJob {
                revision: 0,
                id: Uuid::new_v4().to_string(),
                path: path.to_string_lossy().into(),
                filename: path.file_name().unwrap().to_string_lossy().into(),
                state: "queued".into(),
                percent: 0.0,
                history_id: None,
                duplicate: None,
                error: None,
                request,
                cancel: Arc::new(AtomicBool::new(false)),
                processes: Arc::new(ProcessState::default()),
            }
        }

        fn acquire(
            &self,
            job: &ImportJob,
            progress: &mut dyn FnMut(&str, f64),
            persist: impl FnOnce(&HistoryEntry) -> Result<(), String>,
        ) -> Result<Acquisition, String> {
            acquire_media(
                &AcquisitionContext {
                    db: &self.db,
                    probe: &self.probe,
                    ffmpeg: &self.ffmpeg,
                    artwork_directory: &self.root.path("artwork"),
                },
                job,
                progress,
                persist,
            )
        }

        fn import(&self, path: &Path, storage: &str) -> HistoryEntry {
            match self
                .acquire(&self.job(path, storage), &mut |_, _| {}, |entry| {
                    crate::history::insert_local_history_entry(&self.db, entry)
                })
                .unwrap()
            {
                Acquisition::Imported(entry) => entry,
                Acquisition::Duplicate(_) => panic!("expected a new import"),
            }
        }

        fn history_count(&self) -> i64 {
            self.db
                .lock()
                .unwrap()
                .query_row("SELECT count(*) FROM history_entries", [], |row| row.get(0))
                .unwrap()
        }

        fn files(&self, directory: &str) -> Vec<PathBuf> {
            let path = self.root.path(directory);
            if !path.exists() {
                return vec![];
            }
            fs::read_dir(path)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .collect()
        }
    }

    #[test]
    fn integration_real_probe_reads_content_and_embedded_metadata_and_rejects_network_playlists() {
        let fixture = Fixture::new();
        let audio = fixture.media("recording.wav", false);
        let renamed = fixture.root.path("audio-with-video-extension.mp4");
        fs::copy(&audio, &renamed).unwrap();
        let selection = inspect_path(&fixture.probe, renamed.to_str().unwrap()).unwrap();
        assert_eq!(selection.path, renamed.to_str().unwrap());
        assert_eq!(selection.media_type.as_deref(), Some("audio"));
        assert_eq!(selection.title.as_deref(), Some("Local field recording"));
        assert_eq!(selection.audio_codec.as_deref(), Some("pcm_s16le"));
        assert_eq!(selection.video_codec, None);
        assert_eq!(selection.width, None);
        assert_eq!(selection.duration_seconds, Some(1));
        let video = fixture.media("clip.mp4", true);
        let selection = inspect_path(&fixture.probe, video.to_str().unwrap()).unwrap();
        assert_eq!(selection.media_type.as_deref(), Some("video"));
        assert_eq!((selection.width, selection.height), (Some(320), Some(180)));
        assert_eq!(selection.video_codec.as_deref(), Some("mpeg4"));
        assert_eq!(selection.audio_codec, None);
        // M4V can also be an elementary MPEG-4 stream rather than a MOV/MP4
        // container, so verify its own demuxer with real encoded media.
        let elementary = fixture.root.path("elementary.m4v");
        let mut command = Command::new(&fixture.ffmpeg);
        command
            .args([
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=32x32:r=2:d=1",
                "-c:v",
                "mpeg4",
                "-f",
                "m4v",
            ])
            .arg(&elementary);
        let output = process::run_command_output_limited(
            command,
            None,
            None,
            Some(Duration::from_secs(10)),
            64 * 1024,
        )
        .unwrap();
        assert!(
            output.status.success(),
            "generate M4V: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let selection = inspect_path(&fixture.probe, elementary.to_str().unwrap()).unwrap();
        assert_eq!(selection.media_type.as_deref(), Some("video"));
        assert_eq!(selection.video_codec.as_deref(), Some("mpeg4"));
        assert_eq!((selection.width, selection.height), (Some(32), Some(32)));
        assert_eq!(selection.duration_seconds, None);
        let corrupt = fixture.root.path("not-a-video.mp4");
        fs::write(&corrupt, b"plain text is not media").unwrap();
        assert!(inspect_path(&fixture.probe, corrupt.to_str().unwrap()).is_err());
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let playlist = fixture.root.path("network.mp4");
        fs::write(&playlist, format!("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://{}/segment.ts\n#EXT-X-ENDLIST\n", listener.local_addr().unwrap())).unwrap();
        assert!(inspect_path(&fixture.probe, playlist.to_str().unwrap()).is_err());
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
            "inspection must not connect even to an embedded local HTTP URL"
        );
        assert_eq!(fixture.history_count(), 0);
    }

    #[test]
    fn integration_managed_import_keeps_original_handles_collision_and_finds_renamed_duplicate() {
        let fixture = Fixture::new();
        let source = fixture.media("clip.mp4", true);
        let original = fs::read(&source).unwrap();
        let digest = crate::hashing::sha256_hex(&original);
        fs::create_dir(fixture.root.path("managed")).unwrap();
        let collision = fixture.root.path("managed/clip.mp4");
        fs::write(&collision, b"existing unrelated file").unwrap();
        let entry = fixture.import(&source, "copy");
        assert_eq!(entry.provenance, "managed_local");
        assert_eq!(entry.filename.as_deref(), Some("clip (1).mp4"));
        assert_eq!(entry.sha256.as_deref(), Some(digest.as_str()));
        assert_eq!(entry.url, None);
        assert_eq!(entry.upload_date, None);
        assert_eq!(entry.timestamp, None);
        assert!(entry.imported_at.is_some());
        assert_eq!(fs::read(&source).unwrap(), original);
        assert_eq!(fs::read(&collision).unwrap(), b"existing unrelated file");
        assert_eq!(
            fs::read(entry.output_path.as_ref().unwrap()).unwrap(),
            original
        );
        assert!(fs::read(entry.thumbnail.as_ref().unwrap())
            .unwrap()
            .starts_with(b"\x89PNG\r\n\x1a\n"));
        let reopened =
            Database::new(crate::database::open(&fixture.root.path("history.sqlite3")).unwrap());
        let saved = crate::history::get_history_details_from_db(&reopened, &entry.id)
            .unwrap()
            .unwrap();
        assert!(saved.output_file_available);
        assert_eq!(saved.entry.sha256, entry.sha256);
        assert_eq!(saved.entry.width, Some(320));
        let renamed = fixture.root.path("completely-renamed.mov");
        fs::copy(&source, &renamed).unwrap();
        let duplicate = fixture
            .acquire(&fixture.job(&renamed, "copy"), &mut |_, _| {}, |_| {
                panic!("duplicates must never reach persistence")
            })
            .unwrap();
        assert!(matches!(duplicate, Acquisition::Duplicate(existing) if existing.id == entry.id));
        assert_eq!(fixture.history_count(), 1);
        assert_eq!(fixture.files("managed").len(), 2);
        assert_eq!(fixture.files("artwork").len(), 1);
    }

    #[test]
    fn integration_import_cancellation_at_hash_copy_and_publication_cleans_owned_files() {
        for cancel_phase in ["hashing", "copying", "saving"] {
            let fixture = Fixture::new();
            let source = fixture.media("clip.mp4", true);
            let original = fs::read(&source).unwrap();
            let job = fixture.job(&source, "copy");
            let result = fixture.acquire(
                &job,
                &mut |phase, _| {
                    if phase == cancel_phase {
                        job.cancel.store(true, Ordering::SeqCst);
                    }
                },
                |_| panic!("cancelled imports must not persist"),
            );
            assert!(
                matches!(result, Err(error) if error == CANCELLED),
                "phase {cancel_phase}"
            );
            assert_eq!(fixture.history_count(), 0);
            assert!(fixture.files("managed").is_empty(), "phase {cancel_phase}");
            assert!(fixture.files("artwork").is_empty(), "phase {cancel_phase}");
            assert_eq!(fs::read(source).unwrap(), original);
        }
    }

    #[test]
    fn integration_database_rejection_rolls_back_copy_and_artwork_and_retry_succeeds() {
        let fixture = Fixture::new();
        let source = fixture.media("clip.mp4", true);
        let original = fs::read(&source).unwrap();
        fixture.db.lock().unwrap().execute_batch("CREATE TRIGGER reject_import BEFORE INSERT ON history_entries BEGIN SELECT RAISE(ABORT,'injected persistence failure'); END;").unwrap();
        let result = fixture.acquire(&fixture.job(&source, "copy"), &mut |_, _| {}, |entry| {
            assert!(Path::new(entry.output_path.as_ref().unwrap()).is_file());
            assert!(Path::new(entry.thumbnail.as_ref().unwrap()).is_file());
            crate::history::insert_local_history_entry(&fixture.db, entry)
        });
        assert!(matches!(result, Err(error) if error.contains("injected persistence failure")));
        assert!(fixture.files("managed").is_empty());
        assert!(fixture.files("artwork").is_empty());
        assert_eq!(fixture.history_count(), 0);
        assert_eq!(fs::read(&source).unwrap(), original);
        fixture
            .db
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER reject_import")
            .unwrap();
        let entry = fixture.import(&source, "copy");
        assert!(Path::new(entry.output_path.as_ref().unwrap()).is_file());
        assert_eq!(fixture.history_count(), 1);
    }

    #[test]
    fn integration_duplicate_race_returns_existing_record_and_removes_uncommitted_artifacts() {
        let fixture = Fixture::new();
        let source = fixture.media("clip.mp4", true);
        let mut winner_id = String::new();
        let result = fixture
            .acquire(&fixture.job(&source, "copy"), &mut |_, _| {}, |entry| {
                let mut winner = entry.clone();
                winner.id = Uuid::new_v4().to_string();
                winner.provenance = "external_local".into();
                winner.output_path = Some(source.to_string_lossy().into());
                winner.thumbnail = None;
                winner_id.clone_from(&winner.id);
                crate::history::insert_local_history_entry(&fixture.db, &winner)?;
                crate::history::insert_local_history_entry(&fixture.db, entry)
            })
            .unwrap();
        assert!(
            matches!(result, Acquisition::Duplicate(existing) if existing.id == winner_id && existing.provenance == "external_local")
        );
        assert_eq!(fixture.history_count(), 1);
        assert!(source.is_file());
        assert!(fixture.files("managed").is_empty());
        assert!(fixture.files("artwork").is_empty());
    }

    #[test]
    fn integration_reference_relink_checks_hash_and_preserves_transcript_tags_and_atomicity() {
        let fixture = Fixture::new();
        let source = fixture.media("recording.wav", false);
        let original = fs::read(&source).unwrap();
        let entry = fixture.import(&source, "reference");
        assert_eq!(entry.provenance, "external_local");
        assert_eq!(
            entry.output_path,
            Some(fs::canonicalize(&source).unwrap().to_string_lossy().into())
        );
        assert!(fixture.files("managed").is_empty());
        crate::history::insert_transcription_in_db(
            &fixture.db,
            &entry.id,
            "Keep this exact transcript.",
            "text",
            "en",
        )
        .unwrap();
        let tag = crate::tags::create(
            &fixture.db,
            crate::tags::TagInput {
                name: "Research".into(),
                description: "".into(),
                color: "#123456".into(),
            },
        )
        .unwrap();
        crate::tags::assign(&fixture.db, &entry.id, &tag.id, true).unwrap();
        let moved = fixture.root.path("renamed.wav");
        fs::rename(&source, &moved).unwrap();
        assert!(crate::history::local_history_media_path(&fixture.db, &entry.id).is_err());
        let mismatch = fixture.root.path("different-valid.wav");
        let mut other = original.clone();
        let last = other.len() - 1;
        other[last] ^= 0x01;
        fs::write(&mismatch, other).unwrap();
        let error = relink_file(
            &fixture.db,
            &fixture.probe,
            &entry.id,
            mismatch.to_str().unwrap(),
        )
        .unwrap_err();
        assert!(error.contains("does not match the stored SHA-256"));
        assert_eq!(
            crate::history::get_history_details_from_db(&fixture.db, &entry.id)
                .unwrap()
                .unwrap()
                .entry
                .output_path,
            entry.output_path
        );
        fixture.db.lock().unwrap().execute_batch("CREATE TRIGGER reject_relink BEFORE UPDATE ON transcriptions BEGIN SELECT RAISE(ABORT,'injected relink failure'); END;").unwrap();
        assert!(relink_file(
            &fixture.db,
            &fixture.probe,
            &entry.id,
            moved.to_str().unwrap()
        )
        .unwrap_err()
        .contains("injected relink failure"));
        assert_eq!(
            crate::history::get_history_details_from_db(&fixture.db, &entry.id)
                .unwrap()
                .unwrap()
                .entry
                .output_path,
            entry.output_path
        );
        fixture
            .db
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER reject_relink")
            .unwrap();
        let restored = relink_file(
            &fixture.db,
            &fixture.probe,
            &entry.id,
            moved.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(restored.id, entry.id);
        assert_eq!(restored.sha256, entry.sha256);
        assert_eq!(restored.original_path, entry.original_path);
        assert_eq!(restored.imported_at, entry.imported_at);
        assert_eq!(
            crate::history::local_history_media_path(&fixture.db, &entry.id).unwrap(),
            fs::canonicalize(&moved).unwrap()
        );
        assert_eq!(
            crate::history::get_history_transcript_from_db(&fixture.db, &entry.id)
                .unwrap()
                .unwrap()
                .text,
            "Keep this exact transcript."
        );
        let saved_path: String = fixture
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT media_path FROM transcriptions WHERE history_entry_id=?1",
                [&entry.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            saved_path,
            fs::canonicalize(&moved).unwrap().to_str().unwrap()
        );
        assert_eq!(
            crate::tags::batch(&fixture.db, std::slice::from_ref(&entry.id)).unwrap()[0].tags[0].id,
            tag.id
        );
        crate::history::delete_history_entry_from_db(&fixture.db, &entry.id).unwrap();
        assert_eq!(
            fs::read(moved).unwrap(),
            original,
            "deleting History must not delete externally referenced media"
        );
    }

    #[test]
    fn integration_legacy_retained_transcript_and_unhashed_video_are_duplicates_without_provenance_changes(
    ) {
        for transcript in [true, false] {
            let fixture = Fixture::new();
            let retained = fixture.media("retained.mp4", true);
            let renamed = fixture.root.path("renamed.mov");
            fs::copy(&retained, &renamed).unwrap();
            let output = if transcript {
                let txt = fixture.root.path("retained.txt");
                fs::write(&txt, b"saved transcript").unwrap();
                txt
            } else {
                retained.clone()
            };
            let text_digest = transcript.then(|| crate::hashing::sha256_hex(b"saved transcript"));
            {
                let conn = fixture.db.lock().unwrap();
                conn.execute("INSERT INTO history_entries(id,url,title,output_path,filename,medium,source,sha256,created_at) VALUES('legacy','https://youtube.com/watch?v=abcdefghijk','Preserved legacy source',?1,?2,?3,'youtube',?4,1)", params![output.to_str(),output.file_name().unwrap().to_str(), if transcript { "transcript" } else { "video" }, text_digest]).unwrap();
                if transcript {
                    crate::history::insert_transcription_in_conn(
                        &conn,
                        "legacy",
                        "saved transcript",
                        "text",
                        "en",
                        Some(retained.to_str().unwrap()),
                    )
                    .unwrap();
                }
            }
            let result = fixture
                .acquire(&fixture.job(&renamed, "copy"), &mut |_, _| {}, |_| {
                    panic!("existing retained media must not be persisted twice")
                })
                .unwrap();
            assert!(
                matches!(result, Acquisition::Duplicate(entry) if entry.id == "legacy" && entry.provenance == "online" && entry.sha256 == text_digest && entry.url.is_some())
            );
            assert_eq!(fixture.history_count(), 1);
            assert!(fixture.files("managed").is_empty());
            assert!(fixture.files("artwork").is_empty());
        }
    }

    #[cfg(unix)]
    #[test]
    fn integration_selection_retains_parent_alias_and_rejects_symlink_source() {
        let fixture = Fixture::new();
        let source = fixture.media("recording.wav", false);
        let alias = fixture.root.path("directory-alias");
        std::os::unix::fs::symlink(fixture.root.root(), &alias).unwrap();
        let requested = alias.join("recording.wav");
        let selection = inspect_path(&fixture.probe, requested.to_str().unwrap()).unwrap();
        assert_eq!(selection.path, requested.to_str().unwrap());
        let source_link = fixture.root.path("source-link.wav");
        std::os::unix::fs::symlink(&source, &source_link).unwrap();
        assert!(validate_path(source_link.to_str().unwrap())
            .unwrap_err()
            .contains("symbolic link"));
        assert!(validate_path("relative.wav").is_err());
        let empty = fixture.root.path("empty.wav");
        fs::write(&empty, []).unwrap();
        assert!(validate_path(empty.to_str().unwrap()).is_err());
    }

    #[test]
    fn integration_publication_without_hardlinks_is_no_clobber_cancellable_and_owned() {
        let fixture = Fixture::new();
        let source = fixture.media("recording.wav", false);
        let original = fs::read(&source).unwrap();
        let directory = fixture.root.path("managed");
        fs::create_dir(&directory).unwrap();
        let collision = directory.join("recording.wav");
        fs::write(&collision, b"preexisting file").unwrap();
        let mut temporary =
            OwnedTemporaryFile::create_at(fixture.root.path("reserved.part")).unwrap();
        temporary.write_all(&original).unwrap();
        temporary.sync().unwrap();
        let unsupported =
            |_: &Path, _: &Path| Err(std::io::Error::from(std::io::ErrorKind::Unsupported));
        let published = publish_with_link(
            &temporary,
            &directory,
            "recording.wav",
            &mut || Ok(()),
            unsupported,
        )
        .unwrap();
        assert_eq!(published.path.file_name().unwrap(), "recording (1).wav");
        assert_eq!(fs::read(&published.path).unwrap(), original);
        assert_eq!(fs::read(&collision).unwrap(), b"preexisting file");
        let published_path = published.path.clone();
        drop(published);
        assert!(
            !published_path.exists(),
            "uncommitted fallback outputs must be cleaned"
        );
        let result = publish_with_link(
            &temporary,
            &directory,
            "recording.wav",
            &mut || {
                if fs::metadata(&published_path).is_ok_and(|metadata| metadata.len() > 0) {
                    Err(CANCELLED.into())
                } else {
                    Ok(())
                }
            },
            unsupported,
        );
        assert!(matches!(result, Err(error) if error == CANCELLED));
        assert!(
            !published_path.exists(),
            "cancellation after writing must clean the partial output"
        );
        assert_eq!(fs::read(&source).unwrap(), original);
        assert_eq!(fs::read(&collision).unwrap(), b"preexisting file");
        #[cfg(unix)]
        {
            let published = publish_with_link(
                &temporary,
                &directory,
                "recording.wav",
                &mut || Ok(()),
                unsupported,
            )
            .unwrap();
            let replacement = fixture.root.path("other-process-file");
            fs::write(&replacement, b"replacement owned by another process").unwrap();
            fs::rename(&replacement, &published.path).unwrap();
            let path = published.path.clone();
            drop(published);
            assert_eq!(
                fs::read(path).unwrap(),
                b"replacement owned by another process"
            );
        }
        assert!(publish_with_link(
            &temporary,
            &directory,
            "../escape.wav",
            &mut || Ok(()),
            unsupported
        )
        .is_err());
        assert!(!fixture.root.path("escape.wav").exists());
    }

    #[test]
    fn integration_shutdown_joins_worker_after_import_guards_are_cleaned() {
        let fixture = Arc::new(Fixture::new());
        let source = fixture.media("clip.mp4", true);
        let original = fs::read(&source).unwrap();
        let job = fixture.job(&source, "copy");
        let state = Arc::new(ImportState::default());
        state.jobs.lock().unwrap().push(job.clone());
        let finished = Arc::new(AtomicBool::new(false));
        let (ready, receive) = std::sync::mpsc::channel();
        let worker_state = state.clone();
        let worker_fixture = fixture.clone();
        let worker_finished = finished.clone();
        state
            .start_worker(move || {
                std::thread::Builder::new().spawn(move || {
                    let result = worker_fixture.acquire(
                        &job,
                        &mut |phase, _| {
                            if phase == "saving" {
                                ready.send(()).unwrap();
                                while !job.cancel.load(Ordering::SeqCst) {
                                    std::thread::park_timeout(Duration::from_millis(5));
                                }
                            }
                        },
                        |_| panic!("shutdown must cancel before committing"),
                    );
                    assert!(matches!(result, Err(error) if error == CANCELLED));
                    let mut jobs = worker_state.jobs.lock().unwrap();
                    finish_job(&mut jobs[0], Ok(()));
                    worker_state.working.store(false, Ordering::SeqCst);
                    worker_finished.store(true, Ordering::SeqCst);
                })
            })
            .unwrap();
        receive.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(
            !fixture.files("managed").is_empty(),
            "the worker must own a published copy before shutdown"
        );
        assert!(!fixture.files("artwork").is_empty());
        state.stop();
        assert!(
            finished.load(Ordering::SeqCst),
            "stop must wait for actual worker completion"
        );
        assert!(state.worker.lock().unwrap().is_none());
        assert_eq!(
            state.snapshot().unwrap()[0].state,
            "cancelled",
            "an accepted cancellation must override a late success result"
        );
        assert_eq!(fixture.history_count(), 0);
        assert!(fixture.files("managed").is_empty());
        assert!(fixture.files("artwork").is_empty());
        assert_eq!(fs::read(source).unwrap(), original);
        assert!(state
            .start_worker(|| panic!("shutdown must not start another worker"))
            .is_err());
    }

    #[test]
    fn integration_worker_spawn_failure_leaves_retryable_jobs_and_allows_restart() {
        let fixture = Fixture::new();
        let state = Arc::new(ImportState::default());
        state
            .jobs
            .lock()
            .unwrap()
            .push(fixture.job(&fixture.root.path("pending.wav"), "copy"));
        let error = state
            .start_worker(|| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "thread limit",
                ))
            })
            .unwrap_err();
        assert!(error.contains("thread limit"));
        assert!(!state.working.load(Ordering::SeqCst));
        let saved = state.snapshot().unwrap();
        assert_eq!(saved[0].state, "error");
        assert_eq!(saved[0].revision, 1);
        assert!(saved[0].error.as_ref().unwrap().contains("Retry"));
        assert!(state.worker.lock().unwrap().is_none());
        let worker_state = state.clone();
        let restarted = Arc::new(AtomicBool::new(false));
        let worker_restarted = restarted.clone();
        state
            .start_worker(move || {
                std::thread::Builder::new().spawn(move || {
                    worker_restarted.store(true, Ordering::SeqCst);
                    worker_state.working.store(false, Ordering::SeqCst);
                })
            })
            .unwrap();
        state.stop();
        assert!(restarted.load(Ordering::SeqCst));
    }
}
