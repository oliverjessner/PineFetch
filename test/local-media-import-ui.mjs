import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';
import { captureBrowserFailure } from '../scripts/browser-failure.mjs';

// Native replies are isolated fixtures. No actual user files, jobs or database are touched.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
const videoBytes = await readFile(new URL('./fixtures/history-preview.mp4', import.meta.url));
const audioBytes = Buffer.alloc(44 + 16000 * 2);
audioBytes.write('RIFF', 0);
audioBytes.writeUInt32LE(audioBytes.length - 8, 4);
audioBytes.write('WAVEfmt ', 8);
audioBytes.writeUInt32LE(16, 16);
audioBytes.writeUInt16LE(1, 20);
audioBytes.writeUInt16LE(1, 22);
audioBytes.writeUInt32LE(16000, 24);
audioBytes.writeUInt32LE(32000, 28);
audioBytes.writeUInt16LE(2, 32);
audioBytes.writeUInt16LE(16, 34);
audioBytes.write('data', 36);
audioBytes.writeUInt32LE(audioBytes.length - 44, 40);
const installImportFixture = () => {
    const invoke = globalThis.__TAURI__.core.invoke;
    const listen = globalThis.__TAURI__.event.listen;
    const listeners = new Map();
    const history = [
        {
            id: 'local-video',
            title: 'Field recording',
            filename: 'Field recording.mov',
            medium: 'video',
            provenance: 'managed_local',
            width: 1920,
            height: 1080,
        },
        {
            id: 'local-audio',
            title: 'Interview',
            filename: 'Interview.wav',
            medium: 'audio',
            provenance: 'external_local',
        },
        {
            id: 'local-unusual',
            title: 'Unusual media filename',
            filename: 'recording.command',
            medium: 'video',
            provenance: 'external_local',
        },
        {
            id: 'local-missing',
            title: 'Missing interview',
            filename: 'Missing interview.wav',
            medium: 'audio',
            provenance: 'external_local',
        },
    ].map(entry => ({
        ...entry,
        url: null,
        source: 'local',
        platform: null,
        original_path: `/media/${entry.filename}`,
        output_path: `/media/${entry.filename}`,
        imported_at: '1796301000000',
        completed_at: 1796301000000,
        created_at: 1796301000000,
        file_size_bytes: 4096,
        duration_seconds: 30,
        sha256: 'a'.repeat(64),
        audio_codec: 'pcm_s16le',
        video_codec: entry.medium === 'video' ? 'h264' : null,
    }));
    const jobs = [];
    const ui = {
        calls: [],
        clipboard: '',
        picker: [],
        missing: true,
        hashMismatch: false,
        holdInspect: false,
        finishInspect: null,
        emit(name, payload) {
            for (const handler of listeners.get(name) || []) handler({ payload: structuredClone(payload) });
        },
        setJob(id, state, extra = {}) {
            const job = jobs.find(job => job.id === id);
            Object.assign(job, { state, revision: (job.revision || 0) + 1 }, extra);
            ui.emit('local:imports', jobs);
        },
    };
    globalThis.__localImportUi = ui;
    globalThis.__TAURI__.core.convertFileSrc = path =>
        path.includes('.wav') ? '/fixture/audio.wav' : '/fixture/video.mp4';
    globalThis.__TAURI__.event.listen = async (name, handler) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(handler);
        const cleanup = await listen(name, handler);
        return () => {
            listeners.get(name).delete(handler);
            cleanup();
        };
    };
    globalThis.__TAURI__.core.invoke = async (command, args = {}) => {
        ui.calls.push({ command, args: structuredClone(args) });
        if (command === 'read_clipboard_text') return ui.clipboard;
        if (command === 'load_info') return { title: 'Online source still works', duration: 30, thumbnail: null };
        if (command === 'pick_media_files') return structuredClone(ui.picker);
        if (command === 'inspect_local_media') {
            if (ui.holdInspect)
                await new Promise(resolve => {
                    ui.finishInspect = resolve;
                });
            return args.paths.map(path => ({
                path,
                filename: path.split('/').pop(),
                file_size_bytes: 4096,
                media_type: path.endsWith('.txt') ? null : path.endsWith('.wav') ? 'audio' : 'video',
                error: path.endsWith('.txt') ? 'This file contains no supported audio or video.' : null,
            }));
        }
        if (command === 'get_local_imports') {
            // Move focus during startup, before the deferred URL focus runs.
            globalThis.document.getElementById('sourceOnline').focus();
            return structuredClone(jobs);
        }
        if (command === 'enqueue_local_import') {
            for (const path of args.request.paths)
                jobs.push({
                    id: `import-${jobs.length + 1}`,
                    path,
                    filename: path.split('/').pop(),
                    state: 'hashing',
                    revision: 1,
                    percent: 45,
                    history_id: null,
                    duplicate: null,
                    error: null,
                });
            return structuredClone(jobs);
        }
        if (command === 'cancel_local_import') {
            ui.setJob(args.id, 'cancelled');
            return structuredClone(jobs);
        }
        if (command === 'retry_local_import') {
            ui.setJob(args.id, 'hashing', { error: null });
            const stale = structuredClone(jobs);
            if (ui.retryCompletes) ui.setJob(args.id, 'success', { history_id: 'local-audio' });
            return stale;
        }
        if (command === 'get_history') {
            const entries = history.filter(() => !args.source || args.source === 'local');
            return { entries: structuredClone(entries), has_more: false, total_count: entries.length };
        }
        if (command === 'get_history_stats')
            return {
                video_count: history.length,
                total_file_size_bytes: 12288,
                total_duration_seconds: 90,
                source_counts: [{ source: 'local', count: history.length }],
            };
        if (command === 'get_history_details') {
            const entry = history.find(entry => entry.id === args.id);
            return {
                entry: structuredClone(entry),
                output_file_available: entry.id !== 'local-missing' || !ui.missing,
                file_extension: entry.medium === 'audio' ? 'wav' : 'mov',
                transcript: null,
                captions: [],
                subtitles: [],
            };
        }
        if (command === 'get_history_media') {
            if (args.id === 'local-missing' && ui.missing) throw new Error('Missing local file');
            return {
                path: args.id === 'local-video' ? '/media/Field recording.mov' : '/media/Interview.wav',
                lease_id: null,
                source_start_seconds: 0,
            };
        }
        if (command === 'get_history_transcription_status')
            return { can_transcribe: true, transcript_available: false, progress: null };
        if (command === 'relink_local_media') {
            if (ui.hashMismatch) throw new Error('The selected file does not match the saved SHA-256.');
            ui.missing = false;
            return structuredClone(history.find(entry => entry.id === args.id));
        }
        if (['reveal_history_file', 'open_file_path', 'open_history_file'].includes(command)) return true;
        return invoke(command, args);
    };
};

const output = process.env.PINEFETCH_LOCAL_IMPORT_ARTIFACTS || '/tmp/pinefetch-local-import-qa';
await mkdir(output, { recursive: true });
const server = createDevServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
try {
    for (const engine of [chromium, webkit]) {
        const browser = await engine.launch();
        try {
            for (const colorScheme of ['dark', 'light']) {
                const context = await browser.newContext({
                    viewport: { width: 1400, height: 1000 },
                    colorScheme,
                    reducedMotion: 'reduce',
                });
                const external = [];
                await context.route('**/*', route => {
                    const url = new URL(route.request().url());
                    if (url.pathname === '/fixture/video.mp4')
                        return route.fulfill({ contentType: 'video/mp4', body: videoBytes });
                    if (url.pathname === '/fixture/audio.wav')
                        return route.fulfill({ contentType: 'audio/wav', body: audioBytes });
                    if (url.origin === origin) return route.continue();
                    external.push(url.href);
                    if (url.hostname === 'api.github.com') return route.fulfill({ json: { tag_name: 'fixture' } });
                    return route.abort('blockedbyclient');
                });
                await context.addInitScript({
                    content: `(${installScreenshotBridge.toString()})(${JSON.stringify({ version, videos: [] })});(${installImportFixture.toString()})();`,
                });
                const page = await context.newPage();
                const errors = [];
                page.on('pageerror', error => errors.push(error.message));
                await page.goto(origin);
                await page.waitForFunction(
                    () =>
                        globalThis.__pinefetchScreenshot.ready &&
                        globalThis.__localImportUi.calls.some(call => call.command === 'get_local_imports')
                );
                assert(await page.locator('#sourceOnline').isChecked());
                const dropzone = page.locator('#localMediaDropzone');
                await page.evaluate(() => {
                    globalThis.__localImportUi.emit('tauri://drag-enter', { paths: ['/media/ignored.mp4'] });
                    globalThis.__localImportUi.emit('tauri://drag-drop', { paths: ['/media/ignored.mp4'] });
                });
                assert.equal(await dropzone.getAttribute('data-oj-state'), null);
                await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(resolve)));
                assert.equal(await page.evaluate(() => globalThis.document.activeElement.id), 'sourceOnline');
                await page.keyboard.press('ArrowRight');
                assert(await page.locator('#sourceLocal').isChecked());
                assert(await page.locator('#onlineSourceControls').isHidden());
                assert(await page.locator('#loadInfoBtn').isHidden());
                assert.equal(await page.locator('#localMediaTranscribe').isChecked(), false);
                assert.equal(await page.locator('#localMediaOcr').isChecked(), false);
                assert(await page.locator('#localMediaOcr').isDisabled());
                assert(await dropzone.evaluate(element => element.classList.contains('oj-dropzone')));
                assert.equal(await dropzone.getAttribute('aria-disabled'), 'false');
                assert.equal(await dropzone.getAttribute('aria-busy'), 'false');
                const nativeCalls = await page.evaluate(() => globalThis.__localImportUi.calls.length);
                const prevented = await dropzone.evaluate(element =>
                    ['dragenter', 'dragover', 'drop'].map(name => {
                        const event = new Event(name, { bubbles: true, cancelable: true });
                        element.dispatchEvent(event);
                        return event.defaultPrevented;
                    })
                );
                assert.deepEqual(prevented, [true, true, true]);
                assert.equal(await page.evaluate(() => globalThis.__localImportUi.calls.length), nativeCalls);
                assert.equal(await dropzone.getAttribute('data-oj-state'), null);
                await dropzone.screenshot({ path: `${output}/${engine.name()}-${colorScheme}-dropzone-idle.png` });
                const copyChoice = page.locator('#localStorageCopy');
                const referenceChoice = page.locator('#localStorageReference');
                await copyChoice.focus();
                await page.keyboard.press('ArrowRight');
                assert(await referenceChoice.isChecked());
                await page.keyboard.press('ArrowLeft');
                assert(await copyChoice.isChecked());
                const transcribeChoice = page.locator('#localMediaTranscribe');
                await transcribeChoice.focus();
                await page.keyboard.press('Space');
                assert(await transcribeChoice.isChecked());
                await page.keyboard.press('Space');
                assert.equal(await transcribeChoice.isChecked(), false);
                for (const id of [
                    'localStorageCopy',
                    'localStorageReference',
                    'localMediaTranscribe',
                    'localMediaOcr',
                ]) {
                    const choice = page.locator(`#${id}`);
                    const hint = await choice.getAttribute('aria-describedby');
                    assert(hint && (await page.locator(`#${hint}`).textContent()).trim());
                    assert.equal(
                        await choice.locator('..').evaluate(node => globalThis.getComputedStyle(node).userSelect),
                        'none'
                    );
                }
                assert.equal(
                    await page
                        .locator('#localStorageCopyHelp')
                        .evaluate(node => globalThis.getComputedStyle(node).userSelect),
                    'text'
                );
                assert.equal(
                    await page
                        .locator('#localMediaOcr')
                        .locator('..')
                        .evaluate(node => globalThis.getComputedStyle(node).cursor),
                    'not-allowed'
                );
                const networkBefore = external.length;
                await page.evaluate(() => {
                    globalThis.__localImportUi.clipboard = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
                    globalThis.dispatchEvent(new Event('focus'));
                });
                await page.waitForTimeout(100);
                assert.equal(await page.locator('#urlInput').inputValue(), '');
                assert.equal(
                    await page.evaluate(
                        () => globalThis.__localImportUi.calls.filter(call => call.command === 'load_info').length
                    ),
                    0
                );
                await page.evaluate(() => {
                    globalThis.__localImportUi.picker = ['/media/Interview.wav', '/media/readme.txt'];
                    globalThis.__localImportUi.holdInspect = true;
                });
                await page.locator('#localMediaBrowseBtn').click();
                await page.waitForFunction(() => typeof globalThis.__localImportUi.finishInspect === 'function');
                assert(await page.locator('#localMediaBrowseBtn').isDisabled());
                assert.equal(await dropzone.getAttribute('aria-busy'), 'true');
                assert.equal(await dropzone.getAttribute('aria-disabled'), 'false');
                assert.equal(
                    await dropzone.evaluate(element => globalThis.getComputedStyle(element).cursor),
                    'progress'
                );
                await dropzone.screenshot({ path: `${output}/${engine.name()}-${colorScheme}-dropzone-busy.png` });
                await page.evaluate(() => {
                    globalThis.__localImportUi.holdInspect = false;
                    globalThis.__localImportUi.finishInspect();
                });
                await page.waitForFunction(() => !globalThis.document.getElementById('localMediaBrowseBtn').disabled);
                assert.equal(await dropzone.getAttribute('aria-busy'), 'false');
                await page.waitForFunction(() =>
                    globalThis.document
                        .getElementById('localMediaSelectionStatus')
                        .textContent.includes('2 files selected')
                );
                assert.match(await page.locator('#localMediaSelection').textContent(), /no supported audio or video/);
                assert(await page.locator('#localMediaOcr').isDisabled());
                await page.locator('#localMediaSelection button[aria-label="Remove readme.txt"]').click();
                assert.match(
                    await page.locator('#localMediaSelectionStatus').textContent(),
                    /1 file selected · 4.00 KB/
                );
                assert.equal(
                    await page.evaluate(() => globalThis.document.activeElement.getAttribute('aria-label')),
                    'Remove Interview.wav'
                );
                await page.evaluate(() =>
                    globalThis.__localImportUi.emit('tauri://drag-enter', { paths: ['/media/Field recording.mov'] })
                );
                assert.equal(await dropzone.getAttribute('data-oj-state'), 'drag-active');
                assert.equal(
                    await dropzone.evaluate(element => globalThis.getComputedStyle(element).borderTopStyle),
                    'solid'
                );
                await dropzone.screenshot({ path: `${output}/${engine.name()}-${colorScheme}-dropzone-drag.png` });
                await dropzone.dispatchEvent('dragover');
                assert.equal(await dropzone.getAttribute('data-oj-state'), 'drag-active');
                await page.evaluate(() => globalThis.__localImportUi.emit('tauri://drag-leave', {}));
                assert.equal(await dropzone.getAttribute('data-oj-state'), null);
                await page.evaluate(() =>
                    globalThis.__localImportUi.emit('tauri://drag-enter', { paths: ['/media/Field recording.mov'] })
                );
                await page.evaluate(() => {
                    globalThis.__localImportUi.holdInspect = true;
                    globalThis.__localImportUi.finishInspect = null;
                    globalThis.__localImportUi.emit('tauri://drag-drop', {
                        paths: ['/media/Field recording.mov', '/media/Interview.wav'],
                    });
                });
                await page.waitForFunction(() => typeof globalThis.__localImportUi.finishInspect === 'function');
                assert.equal(await dropzone.getAttribute('data-oj-state'), null);
                assert.equal(await dropzone.getAttribute('aria-busy'), 'true');
                assert.equal(await dropzone.getAttribute('aria-disabled'), 'false');
                assert(await page.locator('#localMediaBrowseBtn').isEnabled());
                await page.evaluate(() => {
                    globalThis.__localImportUi.holdInspect = false;
                    globalThis.__localImportUi.finishInspect();
                });
                await page.waitForFunction(() => !globalThis.document.getElementById('localMediaOcr').disabled);
                assert.equal(await dropzone.getAttribute('data-oj-state'), null);
                assert.equal(await dropzone.getAttribute('aria-busy'), 'false');
                assert.equal(await page.locator('#localMediaSelection li').count(), 2);
                await page.locator('#localMediaImportBtn').click();
                await page.locator('[data-import-id="import-1"]').waitFor();
                const request = await page.evaluate(
                    () =>
                        globalThis.__localImportUi.calls.find(call => call.command === 'enqueue_local_import').args
                            .request
                );
                assert.deepEqual(request, {
                    paths: ['/media/Interview.wav', '/media/Field recording.mov'],
                    storage: 'copy',
                    output_dir: '/Users/demo/Downloads/PineFetch',
                    transcribe: false,
                    ocr: false,
                });
                await page.locator('[data-import-id="import-1"] [data-import-action="cancel"]').click();
                await page.locator('[data-import-id="import-1"] [data-import-action="retry"]').click();
                await page.waitForFunction(() =>
                    globalThis.document.querySelector('[data-import-id="import-1"] progress')
                );
                for (const [phase, label] of [
                    ['saving', 'Saving to History'],
                    ['transcribing', 'Generating transcript'],
                    ['ocr', 'Running OCR'],
                ]) {
                    await page.evaluate(phase => globalThis.__localImportUi.setJob('import-1', phase), phase);
                    assert.match(await page.locator('[data-import-id="import-1"]').textContent(), new RegExp(label));
                    assert(await page.locator('[data-import-id="import-1"] [data-import-action="cancel"]').isVisible());
                }
                await page.evaluate(() => {
                    const ui = globalThis.__localImportUi;
                    ui.setJob('import-1', 'error', {
                        error: 'File became inaccessible. Retry after restoring access.',
                    });
                    ui.setJob('import-2', 'success', { history_id: 'local-video' });
                });
                assert.match(await page.locator('[data-import-id="import-1"]').textContent(), /inaccessible/);
                await page.evaluate(() => {
                    globalThis.__localImportUi.retryCompletes = true;
                });
                await page.locator('[data-import-id="import-1"] [data-import-action="retry"]').click();
                assert(await page.locator('[data-import-id="import-1"] [data-import-action="history"]').isVisible());
                assert.equal(await page.locator('[data-import-id="import-1"] progress').count(), 0);
                await page.evaluate(() =>
                    globalThis.__localImportUi.setJob('import-1', 'error', {
                        history_id: null,
                        error: 'File became inaccessible. Retry after restoring access.',
                    })
                );

                assert(await page.locator('[data-import-id="import-2"] [data-import-action="history"]').isVisible());
                await page.evaluate(() => {
                    const ui = globalThis.__localImportUi;
                    ui.picker = ['/media/renamed-video.mp4'];
                });
                await page.locator('#localMediaBrowseBtn').click();
                await page.waitForFunction(() => !globalThis.document.getElementById('localMediaImportBtn').disabled);
                await page.locator('input[name="localStorage"][value="reference"]').check();
                await page.locator('#localMediaTranscribe').check();
                await page.locator('#localMediaOcr').check();
                await page.locator('#localMediaImportBtn').click();
                await page.evaluate(() =>
                    globalThis.__localImportUi.setJob('import-3', 'duplicate', {
                        duplicate: { id: 'local-video', title: 'Field recording' },
                    })
                );
                await page.locator('[data-import-id="import-3"] [data-import-action="history"]').click();
                await page.locator('#historyDetailsContent').waitFor();
                assert.equal(await page.locator('#historyDetailsTitle').textContent(), 'Field recording');
                assert(await page.locator('#historyDetailsOpenBrowserBtn').isHidden());
                assert(await page.locator('#historyDetailsCreatorBtn').isHidden());
                assert(await page.locator('#historySocialTab').isHidden());
                assert(await page.locator('#historySubtitlesTab').isHidden());
                assert.match(await page.locator('#historyOverviewList').textContent(), /Managed local copy/);
                assert.match(await page.locator('#historyOverviewList').textContent(), /1920 × 1080/);
                assert.match(await page.locator('#historyOverviewList').textContent(), /SHA-256/);
                assert.doesNotMatch(await page.locator('#historyOverviewList').textContent(), /Uploaded|Original URL/);
                await page.locator('#historyDetailsRevealBtn').click();
                await page.locator('#viewDownloadBtn').click();
                assert.equal(await page.locator('#historyDetailsView video[src]').count(), 0);
                await page.locator('[data-import-id="import-3"] [data-import-action="skip"]').click();
                assert.equal(await page.locator('[data-import-id="import-3"]').count(), 0);
                assert.equal(external.length, networkBefore);
                const onlineCalls = await page.evaluate(() =>
                    globalThis.__localImportUi.calls.filter(call =>
                        ['load_info', 'enqueue_download', 'enqueue_playlist'].includes(call.command)
                    )
                );
                assert.deepEqual(onlineCalls, []);
                // A URL debounce scheduled while online cannot fire after switching to Local File.
                await page.locator('label:has(#sourceOnline)').click();
                await page.locator('#urlInput').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
                await page.locator('label:has(#sourceLocal)').click();
                await page.waitForTimeout(700);
                assert.equal(
                    await page.evaluate(
                        () => globalThis.__localImportUi.calls.filter(call => call.command === 'load_info').length
                    ),
                    0
                );
                // Screenshots use the real production layout, including an independently failed file.
                await page.evaluate(() => {
                    globalThis.__localImportUi.picker = ['/media/Interview.wav', '/media/Field recording.mov'];
                });
                await page.locator('#localMediaBrowseBtn').click();
                await page.waitForFunction(() => !globalThis.document.getElementById('localMediaImportBtn').disabled);
                await page
                    .locator('.oj-toast-dismiss')
                    .evaluateAll(buttons => buttons.forEach(button => button.click()));
                for (const width of [1400, 520]) {
                    await page.setViewportSize({ width, height: 1000 });
                    // Responsive navigation moves overflow links after a resize.
                    await page.waitForFunction(
                        () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth
                    );
                    assert(
                        await page.evaluate(
                            () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth
                        )
                    );
                    const processingLayout = await page.locator('#localMediaTranscribe').evaluate(input => {
                        const label = input.closest('label').getBoundingClientRect();
                        const helper = input.closest('label').nextElementSibling.getBoundingClientRect();
                        const text = input.nextElementSibling.getBoundingClientRect();
                        return {
                            labelBottom: label.bottom,
                            helperTop: helper.top,
                            textRight: text.right,
                            labelRight: label.right,
                        };
                    });
                    assert(processingLayout.helperTop >= processingLayout.labelBottom);
                    assert(processingLayout.textRight <= processingLayout.labelRight + 1);
                    await page.screenshot({
                        path: `${output}/${engine.name()}-${colorScheme}-${width}.png`,
                        fullPage: true,
                    });
                }
                await page.setViewportSize({ width: 1400, height: 1000 });
                await page.locator('#viewHistoryBtn').click();
                await page.locator('#historyDetailsContent').waitFor();
                assert.equal(await page.locator('#historyDetailsTitle').textContent(), 'Field recording');
                await page.locator('#historyHomeTab').click();
                const importedRow = page.locator('[data-history-id="local-audio"]');
                await importedRow.waitFor();
                const savedDate = await importedRow.locator('.pinefetch-history-saved-date .oj-truncate').textContent();
                assert(savedDate.trim());
                assert.doesNotMatch(savedDate, /Invalid Date/);
                await page.locator('#historyFiltersBtn').click();
                await page.locator('#historySourceTrigger').click();
                await page.locator('#historySourceMenu [data-oj-value="local"]').click();
                assert.equal(await page.locator('#historySourceValue').textContent(), 'Local File');
                await page.locator('#historyFiltersBtn').click();
                await page.locator('[data-history-id="local-audio"] .pinefetch-history-open-btn').click();
                await page.waitForFunction(() => {
                    const player = globalThis.document.querySelector('#historyLocalMediaPreview video');
                    return (
                        player.readyState >= 2 &&
                        !globalThis.document.querySelector('#historyLocalMediaPreview [data-media-status]').hidden ===
                            false
                    );
                });
                assert(await page.locator('#historyOcrTab').isHidden());
                assert.equal(
                    await page.locator('#historyLocalMediaPreview video').evaluate(video => video.videoWidth),
                    0
                );
                await page.locator('#historyDetailsOpenFileBtn').click();
                assert(
                    await page.evaluate(() =>
                        globalThis.__localImportUi.calls.some(
                            call => call.command === 'open_history_file' && call.args.id === 'local-audio'
                        )
                    )
                );
                assert.equal(
                    await page.evaluate(
                        () => globalThis.__localImportUi.calls.filter(call => call.command === 'open_file_path').length
                    ),
                    0
                );
                await page.locator('#viewHistoryBtn').click();
                await page.locator('[data-history-id="local-unusual"] .pinefetch-history-open-btn').click();
                await page.waitForFunction(() => {
                    const player = globalThis.document.querySelector('#historyLocalMediaPreview video');
                    return player.readyState >= 2 && !player.hidden;
                });
                assert(await page.locator('#historyDetailsOpenFileBtn').isDisabled());
                assert.equal(
                    await page.locator('#historyDetailsOpenFileBtn').getAttribute('title'),
                    'This filename cannot be opened safely in another app. Use playback or Reveal in Finder.'
                );
                assert.equal(await page.locator('#historyDetailsRevealBtn').isDisabled(), false);
                await page.locator('#viewHistoryBtn').click();
                await page.locator('[data-history-id="local-missing"] .pinefetch-history-open-btn').click();
                await page.locator('#historyDetailsLocateBtn').waitFor({ state: 'visible' });
                await page.evaluate(() => {
                    globalThis.__localImportUi.picker = ['/media/wrong.wav'];
                    globalThis.__localImportUi.hashMismatch = true;
                });
                await page.locator('#historyDetailsLocateBtn').click();
                await page.waitForFunction(() =>
                    globalThis.document
                        .getElementById('historyDetailsStatus')
                        .textContent.includes('does not match the saved SHA-256')
                );
                assert(await page.locator('#historyDetailsLocateBtn').isVisible());
                await page.evaluate(() => {
                    globalThis.__localImportUi.picker = ['/media/restored.wav'];
                    globalThis.__localImportUi.hashMismatch = false;
                });
                await page.locator('#historyDetailsLocateBtn').click();
                await page.locator('#historyDetailsLocateBtn').waitFor({ state: 'hidden' });
                assert.equal(await page.locator('#historyDetailsOpenFileBtn').isDisabled(), false);
                await page.locator('#historyHomeTab').click();
                await page.locator('#viewDownloadBtn').click();
                await page.locator('label:has(#sourceLocal)').click();
                assert(await page.locator('#sourceLocal').isChecked());
                await page.locator('label:has(#sourceOnline)').click();
                await page.locator('#urlInput').fill('');
                await page.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
                await page.waitForFunction(() =>
                    globalThis.__localImportUi.calls.some(call => call.command === 'load_info')
                );
                assert.equal(
                    await page.locator('#urlInput').inputValue(),
                    'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
                );
                assert.deepEqual(errors, []);
                console.log(
                    `[test:local-import-ui] ${engine.name()} ${colorScheme}: picker, Finder drop, batch failure, duplicates, cancellation/retry, local History, audio, relink and responsive screenshots passed.`
                );
                await context.close();

                const unavailable = await browser.newContext({
                    viewport: { width: 1400, height: 1000 },
                    colorScheme,
                    reducedMotion: 'reduce',
                });
                try {
                    await unavailable.route('**/*', route =>
                        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
                    );
                    const fallback = await unavailable.newPage();
                    const fallbackErrors = [];
                    fallback.on('pageerror', error => fallbackErrors.push(error.message));
                    await fallback.goto(origin);
                    await fallback.waitForFunction(
                        () =>
                            globalThis.document.getElementById('localMediaDropzone').getAttribute('aria-disabled') ===
                            'true'
                    );
                    await fallback.locator('#sourceLocal').check();
                    assert(await fallback.locator('#localMediaDropzone').isVisible());
                    assert(await fallback.locator('#localMediaBrowseBtn').isDisabled());
                    assert.equal(await fallback.locator('#localMediaDropzone').getAttribute('aria-busy'), 'false');
                    assert.equal(await fallback.locator('#localMediaSelection li').count(), 0);
                    await fallback.locator('#localMediaDropzone').screenshot({
                        path: `${output}/${engine.name()}-${colorScheme}-dropzone-disabled.png`,
                    });
                    assert.deepEqual(fallbackErrors, []);
                } catch (error) {
                    await captureBrowserFailure(browser, origin, 'unavailable');
                    throw error;
                } finally {
                    await unavailable.close();
                }
            }
        } catch (error) {
            await captureBrowserFailure(browser, origin);
            throw error;
        } finally {
            await browser.close();
        }
    }
} finally {
    await new Promise(resolve => server.close(resolve));
}
