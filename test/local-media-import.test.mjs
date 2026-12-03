import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importJobActive, localSelectionSummary } from '../src/local-media-import-view.js';
import { historyThumbnailSource, canOpenImportedFile } from '../src/history-media-view.js';

test('local selection totals preserve per-file failures and only enable OCR for inspected video', () => {
    const audio = { file_size_bytes: 4096, media_type: 'audio' };
    const video = { file_size_bytes: 8192, media_type: 'video' };
    const invalid = { file_size_bytes: 100, error: 'Invalid content' };
    const pending = { file_size_bytes: 200, inspecting: true };
    assert.deepEqual(localSelectionSummary([audio, video, invalid, pending]), {
        valid: [audio, video],
        bytes: 12588,
        videos: 1,
    });
    assert.equal(localSelectionSummary([audio]).videos, 0);
});
test('import controls remain cancellable through metadata, hash, copy and existing processing phases', () => {
    for (const state of ['queued', 'inspecting', 'hashing', 'copying', 'saving', 'transcribing', 'ocr'])
        assert(importJobActive({ state }));
    for (const state of ['success', 'duplicate', 'error', 'cancelled']) assert.equal(importJobActive({ state }), false);
});
test('only local artwork paths use the authorized asset bridge', () => {
    const api = { fileSource: path => `asset:${path}` };
    assert.equal(
        historyThumbnailSource({ source: 'local', thumbnail: '/cache/Grüße #1.jpg' }, api),
        'asset:/cache/Grüße #1.jpg'
    );
    assert.equal(
        historyThumbnailSource({ source: 'youtube', thumbnail: 'https://example.com/image.jpg' }, api),
        'https://example.com/image.jpg'
    );
    assert.equal(
        historyThumbnailSource({ source: 'local', thumbnail: 'data:image/png;base64,AAA=' }, api),
        'data:image/png;base64,AAA='
    );
    assert.equal(historyThumbnailSource({}, api), null);
});

test('external opening of imports requires a safe media suffix on both stored names', () => {
    assert(canOpenImportedFile({ filename: 'Grüße.MP4', output_path: '/media/Grüße.MP4' }));
    assert(canOpenImportedFile({ filename: 'Interview.opus', output_path: '/media/Interview.opus' }));
    for (const [filename, output_path] of [
        ['recording.command', '/media/recording.command'],
        ['safe.mp4', '/media/renamed.command'],
        ['name.command', '/media/safe.mp4'],
        ['no-extension', '/media/no-extension'],
        ['movie.mp4\n', '/media/movie.mp4'],
    ]) {
        assert.equal(canOpenImportedFile({ filename, output_path }), false);
    }
});
