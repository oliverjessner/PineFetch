import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTauriClient } from '../src/tauri-client.js';

const commands = {
    checkYoutubeCookieAccess: 'check_youtube_cookie_access',
    cacheLastDownloadUrl: 'cache_last_download_url',
    cancelDownload: 'cancel_download',
    clearHistory: 'clear_history',
    createLinkDumpSecret: 'create_link_dump_secret',
    deleteLinkDumpSecret: 'delete_link_dump_secret',
    enqueueDownload: 'enqueue_download',
    pickMediaFiles: 'pick_media_files',
    inspectLocalMedia: 'inspect_local_media',
    enqueueLocalImport: 'enqueue_local_import',
    getLocalImports: 'get_local_imports',
    cancelLocalImport: 'cancel_local_import',
    retryLocalImport: 'retry_local_import',
    relinkLocalMedia: 'relink_local_media',
    revealHistoryFile: 'reveal_history_file',
    enqueuePlaylist: 'enqueue_playlist',
    getConfig: 'get_config',
    getCodexDiagnostics: 'get_codex_diagnostics',
    getVideoAi: 'get_video_ai',
    analyzeVideo: 'analyze_video',
    askVideo: 'ask_video',
    cancelVideoAi: 'cancel_video_ai',
    getDownloadPresets: 'get_download_presets',
    getHistoryAccount: 'get_history_account',
    getTagChoices: 'get_tag_choices',
    listTags: 'list_tags',
    getTag: 'get_tag',
    createTag: 'create_tag',
    updateTag: 'update_tag',
    deleteTag: 'delete_tag',
    getHistoryTags: 'get_history_tags',
    getHistoryTagsBatch: 'get_history_tags_batch',
    addHistoryTag: 'add_history_tag',
    removeHistoryTag: 'remove_history_tag',
    getTagContent: 'get_tag_content',
    getTagAccounts: 'get_tag_accounts',
    loadHistoryAccountInsights: 'load_history_account_insights',
    loadHistoryAccountVideos: 'load_history_account_videos',
    getHistory: 'get_history',
    getHistoryCaption: 'get_history_caption',
    getHistorySubtitle: 'get_history_subtitle',
    getHistoryDetails: 'get_history_details',
    getHistoryMedia: 'get_history_media',
    releaseHistoryMedia: 'release_history_media',
    getHistoryKeywords: 'get_history_keywords',
    getHistoryKeywordOccurrences: 'get_history_keyword_occurrences',
    getHistoryKeywordSource: 'get_history_keyword_source',
    getHistorySocialInsights: 'get_history_social_insights',
    loadHistorySocialInsights: 'load_history_social_insights',
    getHistoryOcr: 'get_history_ocr',
    getHistoryOcrText: 'get_history_ocr_text',
    getHistoryOcrProgress: 'get_history_ocr_progress',
    getHistoryOcrFrame: 'get_history_ocr_frame',
    deleteHistoryOcrFrameText: 'delete_history_ocr_frame_text',
    previewHistoryOcrDuplicates: 'preview_history_ocr_duplicates',
    removeHistoryOcrDuplicates: 'remove_history_ocr_duplicates',
    startHistoryOcr: 'start_history_ocr',
    cancelHistoryOcr: 'cancel_history_ocr',
    getHistoryStats: 'get_history_stats',
    getHistoryTranscript: 'get_history_transcript',
    getHistoryTranscriptionStatus: 'get_history_transcription_status',
    startHistoryTranscription: 'start_history_transcription',
    cancelHistoryTranscription: 'cancel_history_transcription',
    getLinkDumpOverview: 'get_link_dump_overview',
    getNavigationRequest: 'get_navigation_request',
    takeAboutRequest: 'take_about_request',
    getQueue: 'get_queue',
    retryInterruptedDownload: 'retry_interrupted_download',
    getQueueStatus: 'get_queue_status',
    getYtDlpInstalledVersion: 'get_yt_dlp_installed_version',
    initializeCli: 'initialize_cli',
    loadInfo: 'load_info',
    openExternalUrl: 'open_external_url',
    openFilePath: 'open_file_path',
    openHistoryFile: 'open_history_file',
    openFolder: 'open_folder',
    patchConfig: 'patch_config',
    pauseQueue: 'pause_queue',
    pickOutputDir: 'pick_output_dir',
    pickTxtFile: 'pick_txt_file',
    readClipboardText: 'read_clipboard_text',
    removeHistoryEntry: 'remove_history_entry',
    restartLinkDumpServer: 'restart_link_dump_server',
    resumeQueue: 'resume_queue',
    revokeLinkDumpSecret: 'revoke_link_dump_secret',
    setQueueAutoStart: 'set_queue_auto_start',
    startQueue: 'start_queue',
    updateLinkDumpSettings: 'update_link_dump_settings',
};

const events = {
    onLocalImports: 'local:imports',
    onFileDrop: 'tauri://drag-drop',
    onFileDragEnter: 'tauri://drag-enter',
    onFileDragLeave: 'tauri://drag-leave',
    onDownloadLog: 'download:log',
    onDownloadProgress: 'download:progress',
    onDownloadState: 'download:state',
    onHistoryChanged: 'history:changed',
    onHistoryOcr: 'history:ocr',
    onHistoryTranscription: 'history:transcription',
    onLinkDumpServerStatus: 'link-dump:server-status',
    onNavigationRequested: 'navigation:requested',
    onAboutRequested: 'about:requested',
    onQueueStatus: 'queue:status',
    onQueueUpdate: 'queue:update',
};

test('every command forwards its existing name, payload and result unchanged', async () => {
    const calls = [];
    const response = { synthetic: true };
    const client = createTauriClient({
        core: {
            invoke: async (command, args) => {
                calls.push({ command, args });
                return response;
            },
        },
    });
    const payload = { id: 'synthetic-job', mediaPath: '/synthetic/Grüße 🌲.mp4', changes: { yt_dlp_path: null } };
    const separateMethods = new Set([
        'fileSource',
        'readClipboardPlugin',
        'setMenuLanguage',
        'getAppName',
        'getAppVersion',
        ...Object.keys(events),
    ]);
    assert.deepEqual(
        Object.entries(client)
            .filter(([name, value]) => typeof value === 'function' && !separateMethods.has(name))
            .map(([name]) => name)
            .sort(),
        Object.keys(commands).sort(),
        'The command table must cover every public invoke wrapper'
    );
    for (const [method, command] of Object.entries(commands)) {
        assert.equal(await client[method](payload), response);
        assert.equal(calls.at(-1).command, command);
        assert.equal(calls.at(-1).args, payload);
    }
    await client.getConfig();
    assert.equal(calls.at(-1).args, undefined);
    assert.equal(client.available, true);
    assert.equal(client.eventsAvailable, false);
});

test('runtime name and version use the public Tauri app API and preserve native failures', async () => {
    const calls = [];
    const error = new Error('synthetic app metadata failure');
    const app = {
        async getName() {
            assert.equal(this, app);
            calls.push('name');
            return 'Native app fixture';
        },
        async getVersion() {
            assert.equal(this, app);
            calls.push('version');
            throw error;
        },
    };
    const client = createTauriClient({ app });
    assert.equal(await client.getAppName(), 'Native app fixture');
    await assert.rejects(client.getAppVersion(), candidate => candidate === error);
    assert.deepEqual(calls, ['name', 'version']);
    const missing = createTauriClient(undefined);
    await assert.rejects(missing.getAppName(), /Tauri app name API is unavailable/);
    await assert.rejects(missing.getAppVersion(), /Tauri app version API is unavailable/);
});

test('subscriptions preserve names, callbacks and unsubscribe functions', async () => {
    const handler = () => {};
    const unsubscribe = () => {};
    const calls = [];
    const client = createTauriClient({
        event: {
            listen: async (...args) => {
                calls.push(args);
                return unsubscribe;
            },
        },
    });
    for (const [method, event] of Object.entries(events)) {
        assert.equal(await client[method](handler), unsubscribe);
        assert.deepEqual(calls.at(-1), [event, handler]);
    }
});

test('backend failures reach callers and missing bridges keep browser fallback available', async () => {
    const error = new Error('synthetic persistence failure');
    const client = createTauriClient({
        core: {
            invoke: async () => {
                throw error;
            },
        },
    });
    await assert.rejects(client.enqueueDownload({ request: {} }), candidate => candidate === error);
    const browser = createTauriClient(undefined);
    assert.equal(browser.available, false);
    assert.equal(browser.eventsAvailable, false);
    assert.equal(browser.readClipboardPlugin(), '');
    const clipboard = createTauriClient({ clipboard: { readText: async () => 'synthetic clipboard' } });
    assert.equal(await clipboard.readClipboardPlugin(), 'synthetic clipboard');
});

test('out-of-order command replies remain attached to their originating request', async () => {
    const pending = [];
    const client = createTauriClient({
        core: {
            invoke: (command, args) =>
                new Promise((resolve, reject) => pending.push({ command, args, resolve, reject })),
        },
    });
    const earlier = client.loadInfo({ url: 'https://example.com/earlier' });
    const later = client.loadInfo({ url: 'https://example.com/later' });
    pending[1].resolve({ title: 'later' });
    assert.deepEqual(await later, { title: 'later' });
    pending[0].resolve({ title: 'earlier' });
    assert.deepEqual(await earlier, { title: 'earlier' });
    assert.equal(pending[0].args.url, 'https://example.com/earlier');
    assert.equal(pending[1].args.url, 'https://example.com/later');
    const failure = client.getHistory({ offset: 25 });
    const rejected = assert.rejects(failure, /controlled query failure/);
    pending[2].reject(new Error('controlled query failure'));
    await rejected;
});
