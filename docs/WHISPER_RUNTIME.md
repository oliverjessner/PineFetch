# Whisper runtime

PineFetch bundles standalone CPython and binary packages for local transcription.
The app fetches the selected model on first use. On Apple silicon, Whisper
requires macOS 14 or later. The app checks this before downloading media for a
transcription job.

## Prepare the bundle

Run these commands from the repository root with the Apple command line tools
available, including `install_name_tool` and `codesign`.

```sh
npm run prepare:whisper-runtime
node --test test/whisper-build.test.mjs test/whisper-portability.test.mjs
```

[Preparation](../scripts/prepare-whisper-runtime.mjs) verifies the interpreter
archive and wheel hashes, stages the runtime and checks native dependencies and
PCM decoding before and after publishing to `src-tauri/resources/whisper-runtime`.
A cached runtime must match the build inputs and pass validation again.

For upgrades, review the [Python targets and checksums](../scripts/whisper-python.json),
[faster-whisper](../scripts/whisper-runtime.version) and [PyAV](../scripts/whisper-av.version)
pins together with the [wheel hashes](../scripts/whisper-requirements.txt) and
[Python license notices and provenance](licenses/python-standalone/README.md).
The Node tests cover build and portability fixtures. Run real inference separately.

## Test a relocated runtime on macOS

Install the Samantha voice for `/usr/bin/say` and check that
`/usr/bin/sandbox-exec` is available. To test the prepared runtime, run
`npm run test:whisper-runtime -- --keep`. To test the copy shipped in the app,
build the bundle first. `npm run build:check` stops before packaging.

```sh
npm run build -- --bundles app
npm run test:whisper-runtime -- \
  --runtime src-tauri/target/release/bundle/macos/PineFetch.app/Contents/Resources/resources/whisper-runtime \
  --keep
```

The [acceptance test](../scripts/test-whisper-runtime.mjs) fetches the tiny model
before sandboxing. For an offline run, add `--model /absolute/path/to/model`
pointing to a CTranslate2 directory with `model.bin`, `config.json` and
`tokenizer.json`. The test copies the runtime and model into a temporary path
containing spaces, audits native dependencies and transcribes generated speech
on CPU with int8. During decoding and inference the sandbox blocks networking and
reads from the real home directory, checkout, Homebrew and external Python frameworks.

Inspect the printed `summary.json` path and child logs on failure. `--keep`
also retains the test directory on success. Verify signing and launch on a clean
Mac separately.
