# Find text in video frames

Open a saved video in **History → OCR Text**, then choose **Start OCR Analysis**.
You can also right-click a History item and choose **Open OCR**, or select
**Run OCR** when importing local videos. Analysis runs locally on macOS and
continues when you switch tabs.

## Which files work?

PineFetch needs a readable local video. For transcript downloads, enable
**Keep video with transcript**. If the saved file is a TXT transcript, PineFetch
looks for exactly one video with the same filename stem in the same folder.
For example, `talk_timestamps.txt` pairs with `talk_timestamps.mp4`.
Previously saved text remains readable if the video becomes unavailable.

FFmpeg samples the first frame and then roughly one frame per second. Apple
Vision reads each sample on the device. Brief overlays can fall between
samples, and PineFetch skips text blocks shorter than four normalized characters.

## Review and clean up results

Each row contains the text blocks from one frame in reading order. Select a row
to seek to its timestamp. If playback fails, PineFetch can show a still frame
from the local video.

- **Search text** searches all saved rows. **Show more frames** loads the next
  page. **Copy All Text** copies the entire result in time order, even during
  a search.
- **Delete frame text** removes all text blocks for the selected frame after
  confirmation. The video stays unchanged.
- **Remove All Duplicates** previews how many rows would be removed across the
  entire result, including hidden rows. Confirm to keep only the first frame
  in each run of consecutive samples with identical text. Repeated whitespace
  is ignored. Case and punctuation matter. A gap or different text starts a
  new run.

**Run OCR Again** replaces the saved result on success, so deleted text may
return. Cancellation or failure leaves the last successful result intact.
Use [Keywords](KEYWORDS.md) to compare the remaining text with other sources.

## Storage and runtime

The local SQLite table `history_ocr` tracks the latest attempt separately from
the last successful result. Rows in `history_ocr_frames` have stable IDs,
millisecond timestamps, full text and ordered blocks. PineFetch checks the
result revision and frame ID before previewing or deleting a frame.

The schema 4 migration grouped older observations by timestamp and preserved
untimed text in `history_ocr` without inventing timestamps. At build time,
`src-tauri/build.rs` invokes `scripts/prepare-ocr-runtime.sh` to compile
`native/vision-ocr.swift` into the Vision helper bundled with PineFetch.
