//! Pure FFmpeg/Whisper arguments and transcription stdout interpretation.
// Local containers only. In particular playlists and network-backed inputs
// cannot turn a saved/imported media operation into an external request.
pub(crate) const LOCAL_MEDIA_DEMUXERS: &str = "matroska,webm,mov,mp4,avi,asf,flv,live_flv,mpeg,mpegvideo,mpegts,m4v,ogg,rm,nut,mp3,wav,flac,aac";
pub(crate) const LOCAL_MEDIA_INPUT_ARGS: [&str; 4] = [
    "-protocol_whitelist",
    "file,pipe",
    "-format_whitelist",
    LOCAL_MEDIA_DEMUXERS,
];
use std::ffi::OsStr;
use std::path::Path;

#[cfg(any(target_os = "macos", test))]
pub(crate) fn validate_whisper_macos_version(version: &str) -> Result<(), String> {
    let major = version
        .trim()
        .split('.')
        .next()
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(|| {
            "Could not determine the macOS version for local transcription".to_string()
        })?;
    if major < 14 {
        return Err("Local transcription requires macOS 14 or later.".to_string());
    }
    Ok(())
}

pub(crate) fn build_cut_args<'a>(
    input: &'a str,
    output: &'a str,
    timestamp: &'a str,
) -> [&'a str; 13] {
    [
        "-hide_banner",
        "-y",
        "-ss",
        timestamp,
        "-i",
        input,
        "-map",
        "0",
        "-c",
        "copy",
        "-avoid_negative_ts",
        "make_zero",
        output,
    ]
}

pub(crate) fn build_transcription_audio_args<'a>(input: &'a str, output: &'a str) -> [&'a str; 18] {
    [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-protocol_whitelist",
        "file,pipe",
        "-format_whitelist",
        LOCAL_MEDIA_DEMUXERS,
        "-i",
        input,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        output,
    ]
}

pub(crate) fn build_transcription_args<'a>(
    input: &'a Path,
    output: &'a str,
    model: &'a str,
    timestamps: bool,
) -> [&'a OsStr; 8] {
    [
        OsStr::new("-I"),
        OsStr::new("-B"),
        OsStr::new("-c"),
        OsStr::new(FASTER_WHISPER_TRANSCRIBE_SNIPPET),
        input.as_os_str(),
        OsStr::new(output),
        OsStr::new(model),
        OsStr::new(if timestamps { "1" } else { "0" }),
    ]
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TranscriptionLine<'a> {
    Language(Option<String>),
    Segment(crate::transcript_timing::TranscriptSegment),
    Log(&'a str),
}

pub(crate) fn parse_transcription_line(line: &str) -> TranscriptionLine<'_> {
    if let Some(raw) = line.strip_prefix("pinefetch_segment:") {
        if let Ok(segment) =
            serde_json::from_str::<crate::transcript_timing::TranscriptSegment>(raw)
        {
            if segment.end_ms >= segment.start_ms && !segment.text.is_empty() {
                return TranscriptionLine::Segment(segment);
            }
        }
    }
    match line.strip_prefix("pinefetch_language:") {
        Some(raw) => {
            let language = raw.trim().to_ascii_lowercase();
            TranscriptionLine::Language((!language.is_empty()).then_some(language))
        }
        None => TranscriptionLine::Log(line),
    }
}

pub(crate) fn transcription_failure_message(code: i32, stderr_line: &str) -> String {
    let detail: String = stderr_line.trim().chars().take(1024).collect();
    if detail.is_empty() {
        format!("faster-whisper failed (exit code {code}); see Settings → Terminal Log for details")
    } else {
        format!("faster-whisper failed (exit code {code}): {detail}")
    }
}

const FASTER_WHISPER_TRANSCRIBE_SNIPPET: &str = r#"
import sys
import json
from pathlib import Path

if sys.platform == "darwin":
    import platform
    if tuple(int(part) for part in platform.mac_ver()[0].split(".")[:2]) < (14, 0):
        print("Local transcription requires macOS 14 or later.", file=sys.stderr)
        raise SystemExit(1)

try:
    from faster_whisper import WhisperModel
except Exception as exc:
    print(f"Failed to import faster_whisper: {exc}", file=sys.stderr)
    raise

audio_path = sys.argv[1]
output_path = Path(sys.argv[2])
model_name = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else "base"
include_timestamps = len(sys.argv) > 4 and sys.argv[4] == "1"

def format_timestamp(seconds):
    total_seconds = max(0, int(round(seconds)))
    hours, remainder = divmod(total_seconds, 3600)
    minutes, seconds = divmod(remainder, 60)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}"

model = WhisperModel(model_name, compute_type="int8")
segments, info = model.transcribe(audio_path, beam_size=5)
print(f"pinefetch_language:{info.language}", flush=True)
lines = []
for segment in segments:
    text = segment.text.strip()
    if text:
        print("pinefetch_segment:" + json.dumps({
            "id": f"segment-{len(lines)}", "start_ms": max(0, round(segment.start * 1000)),
            "end_ms": max(0, round(segment.end * 1000)), "text": text
        }, ensure_ascii=False), flush=True)
        if include_timestamps:
            start = format_timestamp(segment.start)
            end = format_timestamp(segment.end)
            lines.append(f"[{start} → {end}] {text}")
        else:
            lines.append(text)

content = "\n".join(lines).strip()
if content:
    content += "\n"
output_path.write_text(content, encoding="utf-8")
print(str(output_path))
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integration_whisper_segment_output_is_independent_of_txt_timestamp_preference() {
        use crate::test_support::TempRoot;
        use std::process::Command;
        let root = TempRoot::new("whisper-citation-timing");
        // Execute the production snippet with a deterministic local model stub;
        // no model download, inference or external request is involved.
        let stub = r#"
import sys, types
segments = [types.SimpleNamespace(start=0.0,end=1.234,text=' First 🌲 '),
            types.SimpleNamespace(start=3600.001,end=3603.125,text='Repeat')]
module = types.ModuleType('faster_whisper')
module.WhisperModel = lambda *a, **k: types.SimpleNamespace(transcribe=lambda *a, **k: (segments, types.SimpleNamespace(language='de')))
sys.modules['faster_whisper'] = module
"#;
        for (timestamps, expected) in [
            (false, "First 🌲\nRepeat\n"),
            (
                true,
                "[00:00:00 → 00:00:01] First 🌲\n[01:00:00 → 01:00:03] Repeat\n",
            ),
        ] {
            let path = root.path(if timestamps { "timed.txt" } else { "plain.txt" });
            let result = Command::new("python3")
                .args(["-I", "-B", "-c"])
                .arg(format!("{stub}\n{FASTER_WHISPER_TRANSCRIBE_SNIPPET}"))
                .arg(root.path("unused-audio.wav"))
                .arg(&path)
                .args(["base", if timestamps { "1" } else { "0" }])
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert_eq!(std::fs::read_to_string(path).unwrap(), expected);
            let stdout = String::from_utf8(result.stdout).unwrap();
            let timed: Vec<_> = stdout
                .lines()
                .filter_map(|line| match parse_transcription_line(line) {
                    TranscriptionLine::Segment(segment) => Some(segment),
                    _ => None,
                })
                .collect();
            assert_eq!(timed.len(), 2);
            assert_eq!(timed[0].start_ms, 0);
            assert_eq!(timed[0].end_ms, 1234);
            assert_eq!(timed[0].text, "First 🌲");
            assert_eq!(timed[1].start_ms, 3600001);
            assert_eq!(timed[1].end_ms, 3603125);
        }
    }
}
