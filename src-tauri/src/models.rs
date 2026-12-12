use crate::presets::DEFAULT_DOWNLOAD_PRESET_KEY;
use serde::Deserialize;
use serde::Serialize;

fn default_magic_import_enabled() -> bool {
    true
}

fn default_cut_at_timestamp_enabled() -> bool {
    true
}

fn default_faster_whisper_model() -> String {
    DEFAULT_FASTER_WHISPER_MODEL.to_string()
}

pub(crate) const DEFAULT_FASTER_WHISPER_MODEL: &str = "base";
pub(crate) const FASTER_WHISPER_MODELS: [&str; 4] = ["base", "small", "medium", "large-v3"];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct AppConfig {
    pub(crate) yt_dlp_path: Option<String>,
    #[serde(default)]
    pub(crate) youtube_cookie_browser: Option<String>,
    pub(crate) default_output_dir: Option<String>,
    #[serde(default)]
    pub(crate) selected_preset_key: Option<String>,
    #[serde(default = "default_faster_whisper_model")]
    pub(crate) faster_whisper_model: String,
    #[serde(default)]
    pub(crate) download_video_with_transcript: bool,
    #[serde(default, alias = "save_instagram_captions")]
    pub(crate) save_captions: bool,
    #[serde(default)]
    pub(crate) save_thumbnails: bool,
    #[serde(default)]
    pub(crate) save_creator_subtitles: bool,
    #[serde(default = "default_magic_import_enabled")]
    pub(crate) magic_import_enabled: bool,
    #[serde(default)]
    pub(crate) id_import_enabled: bool,
    #[serde(default = "default_cut_at_timestamp_enabled")]
    pub(crate) cut_at_timestamp_enabled: bool,
    #[serde(default)]
    pub(crate) last_download_url: Option<String>,
    #[serde(default)]
    pub(crate) notifications_enabled: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            yt_dlp_path: None,
            youtube_cookie_browser: None,
            default_output_dir: None,
            selected_preset_key: Some(DEFAULT_DOWNLOAD_PRESET_KEY.to_string()),
            faster_whisper_model: default_faster_whisper_model(),
            download_video_with_transcript: false,
            save_captions: false,
            save_thumbnails: false,
            save_creator_subtitles: false,
            magic_import_enabled: default_magic_import_enabled(),
            id_import_enabled: false,
            cut_at_timestamp_enabled: default_cut_at_timestamp_enabled(),
            last_download_url: None,
            notifications_enabled: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct DownloadRequest {
    pub(crate) url: String,
    pub(crate) format: String,
    pub(crate) output_dir: Option<String>,
    pub(crate) extract_audio: bool,
    pub(crate) audio_format: Option<String>,
    pub(crate) transcribe_text: bool,
    #[serde(default)]
    pub(crate) transcribe_timestamps: bool,
    #[serde(default = "default_cut_at_timestamp_enabled")]
    pub(crate) cut_at_timestamp_enabled: bool,
    #[serde(default)]
    pub(crate) cut_start_time: Option<f64>,
    #[serde(default)]
    pub(crate) filename_suffix: Option<String>,
    pub(crate) title: Option<String>,
    #[serde(default)]
    pub(crate) uploader: Option<String>,
    pub(crate) thumbnail: Option<String>,
    #[serde(default)]
    pub(crate) upload_date: Option<String>,
    #[serde(default)]
    pub(crate) timestamp: Option<i64>,
    #[serde(default)]
    pub(crate) duration_seconds: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(crate) struct DownloadJob {
    pub(crate) id: String,
    pub(crate) url: String,
    pub(crate) format: String,
    pub(crate) output_dir: String,
    pub(crate) extract_audio: bool,
    pub(crate) audio_format: Option<String>,
    pub(crate) transcribe_text: bool,
    pub(crate) transcribe_timestamps: bool,
    #[serde(default = "default_faster_whisper_model")]
    pub(crate) faster_whisper_model: String,
    #[serde(default)]
    pub(crate) download_video_with_transcript: bool,
    #[serde(default, alias = "save_instagram_captions")]
    pub(crate) save_captions: bool,
    #[serde(default)]
    pub(crate) save_thumbnails: bool,
    #[serde(default)]
    pub(crate) save_creator_subtitles: bool,
    pub(crate) title: Option<String>,
    pub(crate) uploader: Option<String>,
    pub(crate) thumbnail: Option<String>,
    pub(crate) upload_date: Option<String>,
    pub(crate) timestamp: Option<i64>,
    pub(crate) duration_seconds: Option<i64>,
    pub(crate) cut_start_time: Option<f64>,
    pub(crate) filename_suffix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct DownloadProgress {
    pub(crate) id: String,
    pub(crate) percent: Option<f32>,
    pub(crate) speed: Option<String>,
    pub(crate) eta: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct DownloadStateEvent {
    pub(crate) id: String,
    pub(crate) state: DownloadState,
    pub(crate) exit_code: Option<i32>,
    pub(crate) error: Option<String>,
    pub(crate) output_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LogEvent {
    pub(crate) id: String,
    pub(crate) line: String,
    pub(crate) is_error: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct InfoFormat {
    pub(crate) format_id: Option<String>,
    pub(crate) ext: Option<String>,
    pub(crate) vcodec: Option<String>,
    pub(crate) acodec: Option<String>,
    pub(crate) height: Option<i64>,
    pub(crate) width: Option<i64>,
    pub(crate) fps: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct InfoResponse {
    #[serde(default)]
    pub(crate) creator: crate::creator_identity::Metadata,
    pub(crate) title: Option<String>,
    pub(crate) uploader: Option<String>,
    pub(crate) duration: Option<i64>,
    pub(crate) thumbnail: Option<String>,
    pub(crate) upload_date: Option<String>,
    pub(crate) timestamp: Option<i64>,
    pub(crate) formats: Option<Vec<InfoFormat>>,
    pub(crate) description: Option<String>,
    pub(crate) id: Option<String>,
}

fn default_history_provenance() -> String {
    "online".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct HistoryEntry {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) url: Option<String>,
    #[serde(default = "default_history_provenance")]
    pub(crate) provenance: String,
    #[serde(default)]
    pub(crate) imported_at: Option<String>,
    #[serde(default)]
    pub(crate) original_path: Option<String>,
    #[serde(default)]
    pub(crate) width: Option<i64>,
    #[serde(default)]
    pub(crate) height: Option<i64>,
    #[serde(default)]
    pub(crate) video_codec: Option<String>,
    #[serde(default)]
    pub(crate) audio_codec: Option<String>,
    #[serde(default)]
    pub(crate) title: Option<String>,
    #[serde(default)]
    pub(crate) uploader: Option<String>,
    #[serde(default)]
    pub(crate) filename: Option<String>,
    #[serde(default)]
    pub(crate) thumbnail: Option<String>,
    #[serde(default)]
    pub(crate) upload_date: Option<String>,
    #[serde(default)]
    pub(crate) timestamp: Option<i64>,
    #[serde(default)]
    pub(crate) duration_seconds: Option<i64>,
    #[serde(default)]
    pub(crate) file_size_bytes: Option<i64>,
    #[serde(default)]
    pub(crate) sha256: Option<String>,
    #[serde(default)]
    pub(crate) medium: Option<String>,
    #[serde(default)]
    pub(crate) source: Option<String>,
    #[serde(default)]
    pub(crate) platform: Option<String>,
    #[serde(default)]
    pub(crate) output_path: Option<String>,
    #[serde(default)]
    pub(crate) pinefetch_version: Option<String>,
    pub(crate) created_at: u64,
    #[serde(default)]
    pub(crate) completed_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct HistoryPage {
    pub(crate) entries: Vec<HistoryEntry>,
    pub(crate) ocr_statuses: Vec<HistoryOcrSummary>,
    pub(crate) has_more: bool,
    pub(crate) total_count: u64,
    pub(crate) next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct HistoryOcrSummary {
    pub(crate) history_id: String,
    pub(crate) attempt_id: String,
    pub(crate) attempt_at: u64,
    pub(crate) status: String,
    pub(crate) result_created_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct HistoryDetails {
    pub(crate) entry: HistoryEntry,
    pub(crate) output_file_available: bool,
    pub(crate) file_extension: Option<String>,
    pub(crate) transcript: Option<HistoryTranscriptSummary>,
    pub(crate) captions: Vec<HistoryCaptionSummary>,
    pub(crate) subtitles: Vec<crate::subtitles::SubtitleSummary>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HistoryTranscriptFileUnavailableReason {
    TranscriptFileMissing,
    MediaFileMissing,
    FileUnavailable,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct HistoryTranscriptSummary {
    pub(crate) transcription_type: String,
    pub(crate) language: Option<String>,
    pub(crate) file_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) file_unavailable_reason: Option<HistoryTranscriptFileUnavailableReason>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct HistoryCaptionSummary {
    pub(crate) media_path: String,
    pub(crate) caption_path: Option<String>,
    pub(crate) format: Option<String>,
    pub(crate) sha256: Option<String>,
    pub(crate) created_at: u64,
    pub(crate) file_available: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub(crate) struct HistoryTranscriptContent {
    pub(crate) text: String,
    pub(crate) transcription_type: String,
    pub(crate) language: Option<String>,
    pub(crate) segments: Vec<crate::transcript_timing::TranscriptSegment>,
    pub(crate) source_start_seconds: Option<f64>,
    pub(crate) file_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) file_unavailable_reason: Option<HistoryTranscriptFileUnavailableReason>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct HistoryCaptionContent {
    pub(crate) media_path: String,
    pub(crate) caption_path: Option<String>,
    pub(crate) format: Option<String>,
    pub(crate) sha256: Option<String>,
    pub(crate) created_at: u64,
    pub(crate) file_available: bool,
    pub(crate) text: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct HistoryStats {
    pub(crate) video_count: u64,
    pub(crate) total_duration_seconds: u64,
    pub(crate) total_file_size_bytes: u64,
    pub(crate) source_counts: Vec<HistorySourceCount>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct HistorySourceCount {
    pub(crate) source: String,
    pub(crate) count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct InstalledYtDlpVersion {
    pub(crate) version: String,
    pub(crate) path: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct QueueStatus {
    pub(crate) auto_start: bool,
    pub(crate) worker_running: bool,
    pub(crate) paused: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct TxtImportFile {
    pub(crate) path: String,
    pub(crate) content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct LinkDumpSettings {
    pub(crate) server_enabled: bool,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct LinkDumpSecretView {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) created_at: String,
    pub(crate) last_used_at: Option<String>,
    pub(crate) revoked_at: Option<String>,
    pub(crate) deleted_at: Option<String>,
    pub(crate) status: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct GeneratedLinkDumpSecret {
    pub(crate) secret: String,
    pub(crate) connection: LinkDumpSecretView,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct LinkDumpServerStatus {
    pub(crate) status: String,
    pub(crate) url: String,
    pub(crate) error_message: Option<String>,
}

impl Default for LinkDumpServerStatus {
    fn default() -> Self {
        Self {
            status: "stopped".to_string(),
            url: format!(
                "http://{}:{}",
                LINK_DUMP_DEFAULT_HOST, LINK_DUMP_DEFAULT_PORT
            ),
            error_message: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct LinkDumpOverview {
    pub(crate) settings: LinkDumpSettings,
    pub(crate) secrets: Vec<LinkDumpSecretView>,
    pub(crate) server_status: LinkDumpServerStatus,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct LinkDumpSettingsPatch {
    pub(crate) server_enabled: Option<bool>,
    pub(crate) host: Option<String>,
    pub(crate) port: Option<u16>,
}

#[derive(Debug, Clone)]
pub(crate) struct ValidSecretResult {
    pub(crate) id: String,
}

#[derive(Debug, Clone)]
pub(crate) struct NormalizedVideoUrl {
    pub(crate) url: String,
    pub(crate) key: String,
    pub(crate) thumbnail: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct LinkDumpQueueSummary {
    pub(crate) received: usize,
    pub(crate) added: usize,
    pub(crate) skipped: usize,
    pub(crate) invalid: usize,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AddVideoLinkRequestBody {
    pub(crate) url: Option<String>,
    pub(crate) secret: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct AddVideoLinksRequestBody {
    pub(crate) urls: Option<Vec<String>>,
    pub(crate) secret: Option<String>,
}

#[derive(Debug)]
pub(crate) struct HttpRequest {
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) body: Vec<u8>,
}

#[derive(Debug, Clone)]
pub(crate) struct DownloadRunResult {
    pub(crate) exit_code: i32,
    pub(crate) output_path: Option<String>,
    pub(crate) error: Option<String>,
    pub(crate) info: Option<InfoResponse>,
    pub(crate) captions: Vec<SavedCaption>,
    pub(crate) subtitles: Vec<crate::subtitles::SavedSubtitle>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TranscriptionRunResult {
    pub(crate) transcript_path: String,
    pub(crate) language: String,
    pub(crate) segments: Vec<crate::transcript_timing::TranscriptSegment>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SavedCaption {
    pub(crate) media_path: String,
    pub(crate) caption_path: Option<String>,
    pub(crate) text: String,
}

pub(crate) const LINK_DUMP_DEFAULT_HOST: &str = "127.0.0.1";
pub(crate) const LINK_DUMP_DEFAULT_PORT: u16 = 2255;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DownloadState {
    Queued,
    Downloading,
    Transcribing,
    Cancelling,
    Cancelled,
    Success,
    Error,
}
impl DownloadStateEvent {
    pub(crate) fn apply_result(&mut self, result: Result<(), String>) {
        if let Err(error) = result {
            self.state = DownloadState::Error;
            self.error = Some(error);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct OcrProgress {
    pub(crate) history_id: String,
    pub(crate) attempt_id: String,
    pub(crate) attempt_at: u64,
    pub(crate) revision: u64,
    pub(crate) status: String,
    pub(crate) frames_checked: u64,
    pub(crate) observed_at_ms: Option<u64>,
    pub(crate) total_duration_ms: Option<u64>,
    pub(crate) total_frames: Option<u64>,
    pub(crate) total_frames_is_estimate: bool,
    pub(crate) message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct OcrContent {
    pub(crate) history_entry_id: String,
    pub(crate) text: Option<String>,
    // Only unstructured legacy text is returned here. Structured results are paged.
    pub(crate) result_format: Option<String>,
    pub(crate) frames: Vec<OcrFrameSummary>,
    pub(crate) total_count: u64,
    pub(crate) matched_count: u64,
    pub(crate) offset: u64,
    pub(crate) has_more: bool,
    pub(crate) result_revision: Option<String>,
    pub(crate) source_sha256: Option<String>,
    pub(crate) engine: Option<String>,
    pub(crate) engine_version: Option<String>,
    pub(crate) settings_json: Option<String>,
    pub(crate) result_created_at: Option<u64>,
    pub(crate) last_attempt_id: String,
    pub(crate) last_attempt_status: String,
    pub(crate) last_attempt_at: u64,
    pub(crate) last_error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OcrSelection {
    pub(crate) result_revision: String,
    pub(crate) frame_id: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct OcrDuplicatePreview {
    pub(crate) duplicate_count: u64,
    pub(crate) result_revision: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct OcrDuplicateRemoval {
    pub(crate) removed_count: u64,
    pub(crate) content: OcrContent,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub(crate) struct OcrFrameSummary {
    pub(crate) id: String,
    pub(crate) timestamp_ms: u64,
    pub(crate) frame_key: Option<u64>,
    pub(crate) full_text: String,
}

#[derive(Debug)]
pub(crate) struct OcrResult {
    pub(crate) frames: Vec<crate::ocr_rules::OcrFrame>,
    pub(crate) source_sha256: String,
    pub(crate) engine_version: String,
    pub(crate) settings_json: String,
}
