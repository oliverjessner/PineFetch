import { setLabel, t } from './i18n.js';
import { formatFileSize } from './formatters.js';
import { toast } from './vendor/oli-designsystem/index.js';

const activeStates = new Set(['queued', 'inspecting', 'hashing', 'copying', 'saving', 'transcribing', 'ocr']);
const labels = {
    queued: 'Waiting',
    inspecting: 'Inspecting media',
    hashing: 'Checking SHA-256',
    copying: 'Copying file',
    saving: 'Saving to History',
    transcribing: 'Generating transcript',
    ocr: 'Running OCR',
    success: 'Imported',
    duplicate: 'Already in History',
    error: 'Import failed',
    cancelled: 'Cancelled',
};

export const importJobActive = job => activeStates.has(job?.state);
export const localSelectionSummary = files => {
    const valid = files.filter(file => !file.error && !file.inspecting);
    const bytes = files.reduce((total, file) => total + (Number(file.file_size_bytes) || 0), 0);
    return { valid, bytes, videos: valid.filter(file => file.media_type === 'video').length };
};

// Native paths are inspected in Rust; no media bytes or remote URLs cross this view.
export const createLocalMediaImportView = ({ root, api, isActive, openHistory, appendLog }) => {
    const byId = id => root.querySelector(`#${id}`);
    const elements = Object.fromEntries(
        [
            'sourceOnline',
            'sourceLocal',
            'onlineSourceControls',
            'localSourceControls',
            'onlineQueueView',
            'localImportsQueue',
            'localMediaDropzone',
            'localMediaBrowseBtn',
            'localMediaSelectionStatus',
            'localMediaSelection',
            'localMediaTranscribe',
            'localMediaOcr',
            'localMediaOcrHint',
            'localMediaImportBtn',
            'localMediaImportStatus',
            'localImportsQueueStatus',
            'localImportsList',
            'outputDir',
            'pickDirBtn',
            'openFolderBtn',
            'infoBadge',
            'queueBadge',
        ].map(id => [id, byId(id)])
    );
    const selection = new Map();
    const skipped = new Set();
    const jobs = new Map();
    let source = 'online';
    let submitting = false;
    let browsing = false;
    let revision = 0;
    let disposed = false;
    const unsubscribers = [];
    const status = (element, message, error = false) => {
        setLabel(element, message);
        element.classList.toggle('oj-status-error', error);
    };
    const updateDropzoneBusy = () =>
        elements.localMediaDropzone.setAttribute(
            'aria-busy',
            String(browsing || [...selection.values()].some(file => file.inspecting))
        );
    const action = (label, callback, { disabled = false, secondary = false } = {}) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `oj-button ${secondary ? 'oj-button-secondary' : 'oj-button-ghost'} oj-button-compact`;
        setLabel(button, label);
        button.disabled = disabled;
        button.addEventListener('click', callback);
        return button;
    };
    const renderSelection = () => {
        updateDropzoneBusy();
        const files = [...selection.values()];
        const { valid, bytes, videos } = localSelectionSummary(files);
        const fragment = document.createDocumentFragment();
        for (const file of files) {
            const item = document.createElement('li');
            item.className = 'pinefetch-local-file';
            const copy = document.createElement('div');
            const filename = document.createElement('p');
            filename.className = 'oj-text pinefetch-local-filename';
            filename.textContent = file.filename;
            filename.title = file.path;
            const meta = document.createElement('p');
            meta.className = `oj-helper${file.error ? ' oj-status-error' : ''}`;
            meta.textContent =
                file.error ||
                (file.inspecting
                    ? t('Inspecting media…')
                    : `${file.media_type === 'video' ? 'Video' : 'Audio'} · ${formatFileSize(file.file_size_bytes)}`);
            copy.append(filename, meta);
            const remove = action(t('Remove'), () => {
                selection.delete(file.path);
                const next = [...selection.keys()][0];
                renderSelection();
                const button = [...elements.localMediaSelection.querySelectorAll('button')].find(
                    button => button.dataset.path === next
                );
                (button || elements.localMediaBrowseBtn).focus({ preventScroll: true });
            });
            remove.dataset.path = file.path;
            remove.setAttribute('aria-label', t('Remove {{value}}', { value: file.filename }));
            item.append(copy, remove);
            fragment.append(item);
        }
        elements.localMediaSelection.replaceChildren(fragment);
        const inspecting = files.some(file => file.inspecting);
        const rejected = files.filter(file => file.error).length;
        status(
            elements.localMediaSelectionStatus,
            files.length
                ? t('{{value}} {{second}} selected · {{third}}{{fourth}}', {
                      value: files.length,
                      second: files.length === 1 ? t('file') : t('files'),
                      third: formatFileSize(bytes),
                      fourth: inspecting
                          ? t(' · Checking media…')
                          : rejected
                            ? t(' · {{value}} unsupported or unavailable', { value: rejected })
                            : '',
                  })
                : t('No files selected.')
        );
        elements.localMediaOcr.disabled = videos === 0 || !api.available;
        if (!videos) elements.localMediaOcr.checked = false;
        setLabel(
            elements.localMediaOcrHint,
            videos ? 'OCR runs on selected video files. Audio files are skipped.' : 'OCR is available for video files.'
        );
        elements.localMediaImportBtn.disabled = !api.available || submitting || inspecting || valid.length === 0;
        elements.localMediaImportBtn.setAttribute('aria-busy', String(submitting));
        setLabel(elements.localMediaImportBtn, submitting ? 'Adding imports…' : 'Import files');
    };
    const renderJobs = () => {
        const focused = document.activeElement?.closest('[data-import-id]');
        const focusId = focused?.dataset.importId;
        const focusAction = document.activeElement?.dataset.importAction;
        const rows = [...jobs.values()].filter(job => !skipped.has(job.id));
        const fragment = document.createDocumentFragment();
        for (const job of rows) {
            const item = document.createElement('section');
            item.className = 'oj-panel oj-panel-compact pinefetch-import-job oj-stack';
            item.dataset.importId = job.id;
            const title = document.createElement('h3');
            title.className = 'oj-heading-3 pinefetch-local-filename';
            title.textContent = job.filename;
            const state = document.createElement('p');
            state.className = `oj-helper${job.state === 'error' ? ' oj-status-error' : ''}`;
            setLabel(state, labels[job.state] || job.state);
            item.append(title, state);
            if (importJobActive(job)) {
                const progress = document.createElement('progress');
                progress.className = 'oj-progress';
                progress.max = 100;
                if (['hashing', 'copying'].includes(job.state))
                    progress.value = Math.max(0, Math.min(100, Number(job.percent) || 0));
                progress.setAttribute('aria-label', `${t(labels[job.state])}: ${job.filename}`);
                item.append(progress);
            }
            if (job.error) {
                const error = document.createElement('p');
                error.className = 'oj-status oj-status-error';
                error.textContent = job.error;
                item.append(error);
            }
            if (job.duplicate) {
                const duplicate = document.createElement('p');
                duplicate.className = 'oj-text';
                setLabel(duplicate, 'Identical media: {{value}}', {
                    value: job.duplicate.title || job.duplicate.filename || t('History entry'),
                });
                item.append(duplicate);
            }
            const controls = document.createElement('div');
            controls.className = 'oj-cluster';
            const addAction = (key, label, callback, secondary = false) => {
                const button = action(label, callback, { secondary });
                button.dataset.importAction = key;
                controls.append(button);
            };
            const historyId = job.duplicate?.id || job.history_id;
            if (historyId) addAction('history', t('Open History entry'), () => openHistory(historyId), true);
            if (job.state === 'duplicate')
                addAction('skip', t('Skip duplicate'), () => {
                    skipped.add(job.id);
                    renderJobs();
                });
            if (importJobActive(job))
                addAction('cancel', t('Cancel'), async event => {
                    event.currentTarget.disabled = true;
                    try {
                        applyJobs(await api.cancelLocalImport({ id: job.id }));
                    } catch (error) {
                        status(
                            elements.localMediaImportStatus,
                            t('Could not cancel import: {{value}}', { value: error }),
                            true
                        );
                        renderJobs();
                    }
                });
            if (['error', 'cancelled'].includes(job.state))
                addAction('retry', t('Retry'), async event => {
                    event.currentTarget.disabled = true;
                    const request = revision;
                    jobs.set(job.id, { ...job, state: 'queued', error: null, percent: 0 });
                    renderJobs();
                    try {
                        const snapshot = await api.retryLocalImport({ id: job.id });
                        applyJobs(snapshot);
                    } catch (error) {
                        if (request === revision) jobs.set(job.id, job);
                        status(
                            elements.localMediaImportStatus,
                            t('Could not retry import: {{value}}', { value: error }),
                            true
                        );
                        renderJobs();
                    }
                });
            item.append(controls);
            fragment.append(item);
        }
        elements.localImportsList.replaceChildren(fragment);
        const active = rows.filter(importJobActive).length;
        const complete = rows.filter(job => job.state === 'success').length;
        status(
            elements.localImportsQueueStatus,
            rows.length
                ? t('{{value}} pending or processing · {{second}} imported', { value: active, second: complete })
                : t('Imported files will appear in History.')
        );
        if (focusId && focusAction) {
            const current = [...elements.localImportsList.querySelectorAll('[data-import-id]')].find(
                item => item.dataset.importId === focusId
            );
            (
                current?.querySelector(`[data-import-action="${focusAction}"]`) ||
                current?.querySelector('button') ||
                elements.localImportsList.querySelector('button') ||
                elements.localMediaBrowseBtn
            ).focus({ preventScroll: true });
        }
    };
    const applyJobs = snapshot => {
        if (disposed || !Array.isArray(snapshot)) return;
        revision++;
        for (const job of snapshot) {
            if (!job?.id) continue;
            const previous = jobs.get(job.id);
            const versioned = Number.isSafeInteger(job.revision) && Number.isSafeInteger(previous?.revision);
            if (versioned && job.revision < previous.revision) continue;
            if (
                previous &&
                !importJobActive(previous) &&
                importJobActive(job) &&
                (!versioned || job.revision <= previous.revision)
            )
                continue;
            jobs.set(job.id, job);
            if (job.state === 'success' && previous?.state !== 'success')
                toast(t('{{value}} imported.', { value: job.filename }), {
                    type: 'success',
                    dismissLabel: t('Dismiss notification'),
                });
        }
        renderJobs();
    };
    const addPaths = async paths => {
        const incoming = [
            ...new Set((Array.isArray(paths) ? paths : []).filter(path => typeof path === 'string' && path)),
        ].filter(path => !selection.has(path));
        if (!incoming.length) return;
        for (const path of incoming)
            selection.set(path, { path, filename: path.split(/[\\/]/).pop() || path, inspecting: true });
        renderSelection();
        try {
            const inspected = await api.inspectLocalMedia({ paths: incoming });
            if (disposed) return;
            for (const path of incoming) {
                if (!selection.has(path)) continue;
                const result = inspected.find(file => file.path === path);
                selection.set(path, {
                    ...selection.get(path),
                    ...result,
                    path,
                    inspecting: false,
                    error:
                        result?.error ||
                        (!result?.media_type ? t('This file could not be inspected as video or audio.') : null),
                });
            }
        } catch (error) {
            appendLog(`[local media inspection] ${error}`, true);
            for (const path of incoming)
                if (selection.has(path))
                    selection.set(path, {
                        ...selection.get(path),
                        inspecting: false,
                        error: t('Could not inspect this file. Check access and select it again.'),
                    });
        }
        renderSelection();
    };
    const syncOutputDirectory = () => {
        const reference =
            source === 'local' && root.querySelector('input[name="localStorage"]:checked')?.value === 'reference';
        for (const control of [elements.outputDir, elements.pickDirBtn, elements.openFolderBtn])
            control.disabled = reference;
    };
    const setSource = next => {
        source = next === 'local' ? 'local' : 'online';
        const local = source === 'local';
        elements.sourceLocal.checked = local;
        elements.sourceOnline.checked = !local;
        elements.onlineSourceControls.hidden = local;
        elements.localSourceControls.hidden = !local;
        elements.onlineQueueView.hidden = local;
        elements.localImportsQueue.hidden = !local;
        syncOutputDirectory();
        if (isActive()) {
            elements.infoBadge.style.display = local ? 'none' : 'inline-flex';
            elements.queueBadge.style.display = local ? 'none' : 'inline-flex';
        }
    };
    const bindEvents = () => {
        for (const option of root.querySelectorAll('input[name="localStorage"]'))
            option.addEventListener('change', syncOutputDirectory);
        elements.sourceOnline.addEventListener('change', () => setSource('online'));
        elements.sourceLocal.addEventListener('change', () => setSource('local'));
        elements.localMediaDropzone.setAttribute('aria-disabled', String(!api.available));
        elements.localMediaBrowseBtn.disabled = !api.available;
        elements.localMediaTranscribe.disabled = !api.available;
        elements.localMediaBrowseBtn.addEventListener('click', async () => {
            if (browsing) return;
            browsing = true;
            updateDropzoneBusy();
            elements.localMediaBrowseBtn.disabled = true;
            try {
                await addPaths(await api.pickMediaFiles());
            } catch (error) {
                appendLog(`[local media picker] ${error}`, true);
                status(elements.localMediaImportStatus, t('The file picker could not be opened. Try again.'), true);
            } finally {
                browsing = false;
                updateDropzoneBusy();
                elements.localMediaBrowseBtn.disabled = !api.available;
                if (isActive() && source === 'local') elements.localMediaBrowseBtn.focus({ preventScroll: true });
            }
        });
        elements.localMediaImportBtn.addEventListener('click', async () => {
            const { valid } = localSelectionSummary([...selection.values()]);
            if (submitting || !valid.length) return;
            submitting = true;
            status(elements.localMediaImportStatus, t('Adding local files…'));
            renderSelection();
            try {
                const snapshot = await api.enqueueLocalImport({
                    request: {
                        paths: valid.map(file => file.path),
                        storage: root.querySelector('input[name="localStorage"]:checked').value,
                        output_dir: elements.outputDir.value.trim() || null,
                        transcribe: elements.localMediaTranscribe.checked,
                        ocr: elements.localMediaOcr.checked,
                    },
                });
                applyJobs(snapshot);
                for (const file of valid) selection.delete(file.path);
                status(
                    elements.localMediaImportStatus,
                    t('{{value}} {{second}} to local imports.', {
                        value: valid.length,
                        second: valid.length === 1 ? t('file added') : t('files added'),
                    })
                );
            } catch (error) {
                appendLog(`[local import] ${error}`, true);
                status(elements.localMediaImportStatus, t('Could not add imports: {{value}}', { value: error }), true);
            } finally {
                submitting = false;
                renderSelection();
            }
        });
        // WebView drag events alone expose no native Finder paths. Tauri supplies them below.
        for (const name of ['dragenter', 'dragover', 'drop'])
            elements.localMediaDropzone.addEventListener(name, event => event.preventDefault());
        renderSelection();
        renderJobs();
    };
    const initialize = async () => {
        if (!api.available || !api.eventsAvailable) return;
        const subscribe = async (method, callback) => {
            try {
                const cleanup = await api[method](callback);
                if (disposed) cleanup?.();
                else unsubscribers.push(cleanup);
            } catch (error) {
                appendLog(`[local import events] ${error}`, true);
            }
        };
        await subscribe('onLocalImports', event => applyJobs(event.payload));
        await subscribe('onFileDrop', event => {
            delete elements.localMediaDropzone.dataset.ojState;
            if (isActive() && source === 'local') void addPaths(event.payload?.paths);
        });
        await subscribe('onFileDragEnter', () => {
            if (isActive() && source === 'local') elements.localMediaDropzone.dataset.ojState = 'drag-active';
        });
        await subscribe('onFileDragLeave', () => delete elements.localMediaDropzone.dataset.ojState);
        const request = revision;
        try {
            const snapshot = await api.getLocalImports();
            if (request === revision) applyJobs(snapshot);
        } catch (error) {
            appendLog(`[local import queue] ${error}`, true);
            status(
                elements.localMediaImportStatus,
                t('Local import progress could not be loaded. Reopen PineFetch to retry.'),
                true
            );
        }
        window.addEventListener(
            'pagehide',
            () => {
                disposed = true;
                unsubscribers.forEach(cleanup => cleanup?.());
            },
            { once: true }
        );
    };
    return Object.freeze({
        bindEvents,
        initialize,
        updateLanguage() {
            renderSelection();
            renderJobs();
        },
        setSource,
        activate: () => setSource(source),
        isOnline: () => source === 'online',
    });
};
