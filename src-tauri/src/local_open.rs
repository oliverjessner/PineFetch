//! Imported media can use internal playback regardless of its filename. Launching
//! the system's default application additionally requires a passive media suffix
//! and must never hand a script or executable header to an OS launcher.
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::Path;

const UNSAFE_NAME: &str = "Default-app opening is unavailable for this filename. Use PineFetch playback or Reveal in Finder.";
const EXECUTABLE: &str = "This file has an executable header and cannot be opened in its default application. Use PineFetch playback or Reveal in Finder.";
const UNAVAILABLE: &str = "The imported media is missing or unreadable. Locate the file again.";

pub(crate) fn has_safe_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            matches!(
                value.to_ascii_lowercase().as_str(),
                "mp4"
                    | "mov"
                    | "mkv"
                    | "webm"
                    | "avi"
                    | "m4v"
                    | "mp3"
                    | "wav"
                    | "m4a"
                    | "flac"
                    | "aac"
                    | "ogg"
                    | "opus"
            )
        })
}

fn executable_header(bytes: &[u8]) -> bool {
    let prefix = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    let first = prefix
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(prefix.len());
    if prefix[first..].starts_with(b"#!") {
        return true;
    }
    let Some(magic) = bytes.get(..4) else {
        return bytes.starts_with(b"MZ");
    };
    magic == b"\x7fELF"
        || bytes.starts_with(b"MZ")
        || matches!(
            magic,
            [0xfe, 0xed, 0xfa, 0xce]
                | [0xce, 0xfa, 0xed, 0xfe]
                | [0xfe, 0xed, 0xfa, 0xcf]
                | [0xcf, 0xfa, 0xed, 0xfe]
                | [0xca, 0xfe, 0xba, 0xbe]
                | [0xbe, 0xba, 0xfe, 0xca]
                | [0xca, 0xfe, 0xba, 0xbf]
                | [0xbf, 0xba, 0xfe, 0xca]
        )
}

fn open_regular_file(path: &Path) -> Result<File, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| UNAVAILABLE)?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err(UNAVAILABLE.into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path).map_err(|_| UNAVAILABLE)?;
    if !file.metadata().map_err(|_| UNAVAILABLE)?.is_file() {
        return Err(UNAVAILABLE.into());
    }
    Ok(file)
}

pub(crate) fn validate(path: &Path) -> Result<(), String> {
    if !path.is_absolute() || !has_safe_extension(path) {
        return Err(UNSAFE_NAME.into());
    }
    let file = open_regular_file(path)?;
    let mut prefix = Vec::new();
    file.take(4096)
        .read_to_end(&mut prefix)
        .map_err(|_| UNAVAILABLE)?;
    if prefix.is_empty() {
        return Err(UNAVAILABLE.into());
    }
    if executable_header(&prefix) {
        return Err(EXECUTABLE.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_media_suffixes_are_case_insensitive_and_unknown_handlers_are_rejected() {
        for extension in [
            "MP4", "mov", "mkv", "webm", "avi", "m4v", "mp3", "wav", "m4a", "flac", "aac", "ogg",
            "opus",
        ] {
            assert!(has_safe_extension(
                &Path::new("/media").join(format!("clip.{extension}"))
            ));
        }
        for extension in [
            "command", "sh", "exe", "bat", "cmd", "app", "desktop", "webloc", "url", "bin", "txt",
        ] {
            let path = Path::new("/media").join(format!("clip.{extension}"));
            assert_eq!(validate(&path).unwrap_err(), UNSAFE_NAME);
        }
    }

    #[test]
    fn executable_headers_are_rejected_even_when_named_as_safe_media() {
        let root = crate::test_support::TempRoot::new("local-open-executables");
        for (index, header) in [
            b"#!/bin/sh\nexit 0\n".as_slice(),
            b"\xef\xbb\xbf#!/bin/sh\n",
            b" \n#!/bin/sh\n",
            b"\x7fELF",
            b"MZ",
            b"\xfe\xed\xfa\xce",
            b"\xce\xfa\xed\xfe",
            b"\xfe\xed\xfa\xcf",
            b"\xcf\xfa\xed\xfe",
            b"\xca\xfe\xba\xbe",
            b"\xbe\xba\xfe\xca",
            b"\xca\xfe\xba\xbf",
            b"\xbf\xba\xfe\xca",
        ]
        .iter()
        .enumerate()
        {
            let path = root.path(format!("untrusted-{index}.mp3"));
            let mut bytes = header.to_vec();
            bytes.extend_from_slice(b"ID3 synthetic media payload");
            fs::write(&path, bytes).unwrap();
            assert_eq!(validate(&path).unwrap_err(), EXECUTABLE);
        }
        let safe = root.path("ordinary.WAV");
        fs::write(&safe,b"RIFF\x26\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x40\x1f\x00\x00\x80\x3e\x00\x00\x02\x00\x10\x00data\x02\x00\x00\x00\x00\x00").unwrap();
        validate(&safe).unwrap();
    }

    #[test]
    fn missing_empty_and_symbolic_link_paths_are_not_launchable() {
        let root = crate::test_support::TempRoot::new("local-open-unavailable");
        let missing = root.path("missing.mp4");
        assert_eq!(validate(&missing).unwrap_err(), UNAVAILABLE);
        fs::write(&missing, []).unwrap();
        assert_eq!(validate(&missing).unwrap_err(), UNAVAILABLE);
        #[cfg(unix)]
        {
            let target = root.path("target.mp3");
            fs::write(&target, b"ID3 passive audio").unwrap();
            let link = root.path("link.mp3");
            std::os::unix::fs::symlink(target, &link).unwrap();
            assert_eq!(validate(&link).unwrap_err(), UNAVAILABLE);
        }
    }

    #[test]
    fn integration_ffprobe_accepted_script_audio_is_never_passed_to_a_launcher() {
        use crate::process;
        use std::process::Command;
        use std::time::Duration;
        let (Some(ffmpeg), Some(ffprobe)) = (
            crate::runtime::find_in_path(crate::runtime::ffmpeg_tool_name()),
            crate::runtime::find_in_path(crate::runtime::ffprobe_tool_name()),
        ) else {
            eprintln!("Script/audio guard integration requires FFmpeg and ffprobe in PATH.");
            return;
        };
        let root = crate::test_support::TempRoot::new("local-open-polyglot");
        let ordinary = root.path("ordinary.mp3");
        let mut generate = Command::new(ffmpeg);
        generate
            .args([
                "-nostdin",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=44100:cl=mono",
                "-t",
                "0.3",
                "-c:a",
                "libmp3lame",
            ])
            .arg(&ordinary);
        let output =
            process::run_command_output(generate, None, None, Some(Duration::from_secs(10)))
                .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        validate(&ordinary).unwrap();
        let mut payload = b"#!/bin/sh\nexit 0\n".to_vec();
        payload.extend(fs::read(&ordinary).unwrap());
        for extension in ["command", "mp3"] {
            let path = root.path(format!("script-audio.{extension}"));
            fs::write(&path, &payload).unwrap();
            let mut probe = Command::new(&ffprobe);
            probe
                .args(crate::media_tools::LOCAL_MEDIA_INPUT_ARGS)
                .args(["-v", "error", "-show_streams", "-of", "json"])
                .arg(&path);
            let output =
                process::run_command_output(probe, None, None, Some(Duration::from_secs(10)))
                    .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let streams: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_eq!(streams["streams"][0]["codec_type"], "audio");
            assert!(validate(&path).is_err());
        }
        // Only FFmpeg/ffprobe read fixture bytes above. No native opener, shell
        // or imported file is executed by this regression.
    }
}
