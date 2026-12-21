import { t, setLabel } from './i18n.js';
import { formatHistorySource, formatLocalDateTime, formatUploadDate } from './formatters.js';
import { initTabs, toast } from './vendor/oli-designsystem/index.js';
import { createHistoryOcrView } from './history-ocr-view.js';
import { createHistorySocialInsightsView } from './history-social-insights-view.js';
import { createHistoryKeywordsView } from './history-keywords-view.js';
import { createHistorySubtitlesView } from './history-subtitles-view.js';
import { copyAllText, createTextReader } from './history-text-view.js';
import { createHistoryMediaView, historyThumbnailSource, canOpenImportedFile } from './history-media-view.js';
import { createHistoryAiView } from './history-ai-view.js';
import { transcriptionActive, transcriptionErrorMessage } from './history-transcription-jobs.js';

export const createHistoryDetailsView = ({
    els,
    api,
    appendLog,
    formatFileSize,
    formatDuration,
    detectPlatform,
    showSavedVideosByCreator,
    openAccount,
    jobs,
    transcriptionJobs,
    navigateToDetails,
    removeMissingEntry,
    tags,
}) => {
    const state = {
        contextEntryId: null,
        contextEntryUrl: '',
        contextCreator: null,
        contextReturnFocus: null,
        details: null,
        detailsRequestId: 0,
        transcript: undefined,
        transcriptLoading: false,
        captions: new Map(),
        entryId: null,
        tab: null,
    };
    const localEntry = entry =>
        entry?.source === 'local' || ['managed_local', 'external_local'].includes(entry?.provenance);
    const citationContext = () => {
        const entry = state.details?.entry;
        const local = localEntry(entry);
        return {
            title: entry?.title,
            publisher: local ? null : entry?.uploader,
            url: local ? null : entry?.url,
            filename: entry?.filename,
        };
    };
    const overviewMedia = createHistoryMediaView({ root: els.historyLocalMediaPreview, api, appendLog });
    let transcriptReader;
    let ocrView;
    let subtitlesView;
    const transcriptMedia = createHistoryMediaView({
        root: els.historyTranscriptPreview,
        api,
        appendLog,
        onTime: seconds => transcriptReader?.sync(seconds),
    });
    const ocrMedia = createHistoryMediaView({
        root: els.historyOcrPreview,
        api,
        appendLog,
        onTime: seconds => ocrView?.syncTime(seconds),
    });
    const subtitleMedia = createHistoryMediaView({
        root: els.historySubtitlePreview,
        api,
        appendLog,
        onTime: seconds => subtitlesView?.syncTime(seconds),
    });
    transcriptReader = createTextReader({
        input: els.historyTranscriptSearchInput,
        copy: els.historyTranscriptCopyBtn,
        status: els.historyTranscriptStatus,
        count: els.historyTranscriptResultCount,
        viewport: els.historyTranscriptListViewport,
        list: els.historyTranscriptText,
        appendLog,
        onSelect: seconds => transcriptMedia.seek(seconds),
    });
    ocrView = createHistoryOcrView({ els, api, appendLog, jobs, media: ocrMedia });
    const socialView = createHistorySocialInsightsView({ els, api, appendLog });
    subtitlesView = createHistorySubtitlesView({
        els,
        api,
        appendLog,
        media: subtitleMedia,
        getCitationContext: citationContext,
    });
    const keywordsView = createHistoryKeywordsView({ els, api, appendLog });
    const aiView = createHistoryAiView({
        root: els.historyAiPanel,
        api,
        appendLog,
        onTranscribe: id => {
            if (id !== state.entryId) return;
            const requestId = state.detailsRequestId;
            els.historyTranscriptTab.click();
            els.historyTranscriptTab.focus({ preventScroll: true });
            void transcriptionJobs.load(id).then(() => {
                if (
                    id === state.entryId &&
                    requestId === state.detailsRequestId &&
                    document.activeElement === els.historyTranscriptTab &&
                    !els.historyTranscribeBtn.disabled
                )
                    els.historyTranscribeBtn.focus({ preventScroll: true });
            });
        },
    });
    let transcriptRefresh = null;

    const renderTranscription = () => {
        const record = transcriptionJobs.get(state.entryId);
        const progress = record?.progress;
        const active = transcriptionActive(progress);
        const saved = Boolean(state.details?.transcript);
        const controls = els.historyTranscriptionControls;
        controls.hidden = !state.details || saved;
        const button = els.historyTranscribeBtn;
        button.hidden = active;
        button.disabled = !api.available || !record?.can_transcribe || record.loading || active;
        button.setAttribute('aria-busy', String(active));
        const retry = Boolean(record?.error || ['failed', 'cancelled'].includes(progress?.status));
        button.querySelector('[data-transcription-label]').textContent = retry
            ? t('Retry Transcription')
            : state.details?.entry?.medium === 'audio'
              ? t('Transcribe Audio')
              : t('Transcribe Video');
        const cancel = els.historyTranscriptionCancelBtn;
        const restoreCancelFocus = document.activeElement === cancel && !active;
        cancel.hidden = !active;
        cancel.disabled = !progress?.attempt_id || record?.cancelling;
        cancel.textContent = record?.cancelling ? t('Cancelling…') : t('Cancel');
        els.historyTranscriptionRefreshBtn.hidden = active;
        els.historyTranscriptionRefreshBtn.disabled = Boolean(record?.loading) || !api.available;
        els.historyTranscriptionRefreshBtn.setAttribute('aria-busy', String(Boolean(record?.loading)));
        const status = els.historyTranscriptionStatus;
        const failed = progress?.status === 'failed';
        status.classList.toggle('oj-status-error', Boolean(record?.error || failed));
        setLabel(
            status,
            record?.error
                ? record.error
                : active
                  ? record?.cancelling
                      ? 'Cancelling transcription…'
                      : progress.phase === 'saving'
                        ? 'Saving transcript…'
                        : progress.phase === 'transcribing'
                          ? t('Transcribing locally{{value}}…', {
                                value: progress.model ? ` · Whisper ${progress.model}` : '',
                            })
                          : 'Preparing local transcription…'
                  : record?.loading
                    ? 'Checking saved video…'
                    : failed
                      ? transcriptionErrorMessage(progress.message)
                      : progress?.status === 'cancelled'
                        ? 'Transcription cancelled. You can try again.'
                        : record?.transcript_available
                          ? 'Loading saved transcript…'
                          : record && !record.can_transcribe
                            ? transcriptionErrorMessage(record.unavailable_reason)
                            : t('Transcribe the saved {{value}} locally with Whisper.', {
                                  value: t(state.details?.entry?.medium === 'audio' ? 'audio' : 'video'),
                              })
        );
        if (restoreCancelFocus && !button.disabled && els.historyTranscriptTab.getAttribute('aria-selected') === 'true')
            button.focus({ preventScroll: true });
    };

    const refreshSavedTranscript = async id => {
        const requestId = state.detailsRequestId;
        if (id !== state.entryId || (transcriptRefresh?.id === id && transcriptRefresh.requestId === requestId)) return;
        const refresh = { id, requestId };
        transcriptRefresh = refresh;
        try {
            const details = await api.getHistoryDetails({ id });
            if (id !== state.entryId || requestId !== state.detailsRequestId || !details) return;
            state.details = details;
            state.transcript = undefined;
            renderOverview(details);
            renderTranscription();
            if (els.historyTranscriptTab.getAttribute('aria-selected') === 'true') await loadTranscript();
            if (id !== state.entryId || requestId !== state.detailsRequestId) return;
            void aiView.refreshTranscript();
            if (els.historyKeywordsTab.getAttribute('aria-selected') === 'true') void keywordsView.load();
        } catch (error) {
            appendLog(`[transcription refresh] ${error}`, true);
            if (id === state.entryId && requestId === state.detailsRequestId)
                setLabel(els.historyTranscriptStatus, 'Transcript saved. Reopen this video to load it.');
        } finally {
            if (transcriptRefresh === refresh) transcriptRefresh = null;
        }
    };

    const formatDateTime = timestamp => {
        const date = new Date(Number(timestamp));
        if (!Number.isFinite(Number(timestamp)) || Number.isNaN(date.getTime())) return null;
        return formatLocalDateTime(date);
    };

    const hideContextMenu = ({ restoreFocus = false } = {}) => {
        const returnFocus = state.contextReturnFocus;
        returnFocus?.setAttribute('aria-expanded', 'false');
        state.contextEntryId = null;
        state.contextEntryUrl = '';
        state.contextCreator = null;
        state.contextReturnFocus = null;
        els.historyContextMenu.hidden = true;
        els.historyContextMenu.style.left = '';
        els.historyContextMenu.style.top = '';
        if (restoreFocus && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };

    const openContextMenu = (item, x, y, returnFocus) => {
        hideContextMenu();
        const entryId = item.dataset.historyId;
        state.contextEntryId = entryId;
        state.contextEntryUrl = item.dataset.historyUrl || '';
        state.contextCreator = {
            entryId,
            uploader: item.dataset.historyUploader || '',
            source: item.dataset.historySource || '',
        };
        state.contextReturnFocus = returnFocus;
        const local = item.dataset.historySource === 'local';
        els.historyOpenInBrowserBtn.hidden = local;
        els.historyShowCreatorVideosBtn.hidden = local;
        els.historyOpenOcrBtn.hidden = item.dataset.historyMedium === 'audio';
        els.historyOpenInBrowserBtn.disabled = !state.contextEntryUrl;
        els.historyShowCreatorVideosBtn.disabled = !state.contextCreator.uploader || !state.contextCreator.source;
        returnFocus?.setAttribute('aria-expanded', 'true');
        els.historyContextMenu.hidden = false;

        requestAnimationFrame(() => {
            if (els.historyContextMenu.hidden || state.contextEntryId !== entryId) return;
            const margin = 12;
            const left = Math.max(margin, Math.min(x, window.innerWidth - els.historyContextMenu.offsetWidth - margin));
            const top = Math.max(
                margin,
                Math.min(y, window.innerHeight - els.historyContextMenu.offsetHeight - margin)
            );
            els.historyContextMenu.style.left = `${left}px`;
            els.historyContextMenu.style.top = `${top}px`;
            els.historyShowMoreDataBtn.focus({ preventScroll: true });
        });
    };

    const addOverviewRow = (label, value, title = null) => {
        if (value === null || value === undefined || value === '') return;
        const term = document.createElement('dt');
        term.textContent = label;
        const description = document.createElement('dd');
        description.textContent = `${value}`;
        if (title) description.title = title;
        els.historyOverviewList.append(term, description);
    };

    const transcriptFileNotice = content => {
        if (content?.file_available) return null;
        if (content?.file_unavailable_reason === 'transcript_file_missing')
            return {
                label: t('transcript file missing'),
                message: t('The transcript file is missing. The saved text is still available.'),
            };
        if (content?.file_unavailable_reason === 'media_file_missing')
            return {
                label: t('media file missing'),
                message: t('The media file is missing. The saved AI transcript is still available.'),
            };
        return {
            label: t('saved file unavailable'),
            message: t('The saved file is unavailable. The saved text is still available.'),
        };
    };

    const renderOverview = details => {
        const entry = details.entry || {};
        const source = entry.source || detectPlatform(entry.url);
        const local = localEntry(entry);
        const platform = `${entry.platform || ''}`.trim();
        const uploaded =
            Number(entry.timestamp) > 0
                ? formatDateTime(Number(entry.timestamp) * 1000)
                : formatUploadDate(entry.upload_date);
        const downloaded = formatDateTime(entry.completed_at || entry.created_at);
        const transcript = details.transcript;
        const transcriptLabel = transcript
            ? [t('Saved'), transcript.language?.toUpperCase(), transcriptFileNotice(transcript)?.label]
                  .filter(Boolean)
                  .join(' · ')
            : null;
        const captionCount = Array.isArray(details.captions) ? details.captions.length : 0;

        els.historyOverviewList.replaceChildren();
        addOverviewRow(t('Source'), source ? formatHistorySource(source) : null);
        if (platform && platform.toLowerCase() !== `${source || ''}`.toLowerCase())
            addOverviewRow(t('Platform'), platform);
        addOverviewRow(t('Original URL'), entry.url, entry.url);
        addOverviewRow(t('Title'), entry.title);
        if (entry.uploader && !local) {
            const term = document.createElement('dt');
            setLabel(term, 'Creator');
            const description = document.createElement('dd');
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'oj-button oj-button-ghost pinefetch-account-link';
            button.textContent = entry.uploader;
            button.disabled = !source;
            button.addEventListener('click', () => openAccount(entry.id, entry.uploader));
            description.append(button);
            els.historyOverviewList.append(term, description);
        }
        addOverviewRow(
            local ? t('Imported') : t('Downloaded'),
            local ? formatDateTime(entry.imported_at || entry.completed_at || entry.created_at) : downloaded
        );
        if (!local) addOverviewRow(t('Uploaded'), uploaded);
        if (local) {
            addOverviewRow(
                t('Storage'),
                entry.provenance === 'external_local' ? t('Original location') : t('Managed local copy')
            );
            addOverviewRow(t('Original file'), entry.original_path);
        }
        if (local) {
            addOverviewRow(t('Filename'), entry.filename);
            addOverviewRow(t('File location'), entry.output_path);
            addOverviewRow(t('Resolution'), entry.width && entry.height ? `${entry.width} × ${entry.height}` : null);
            addOverviewRow(t('Video codec'), entry.video_codec);
            addOverviewRow(t('Audio codec'), entry.audio_codec);
            addOverviewRow('SHA-256', entry.sha256);
        }
        addOverviewRow(
            t('Duration'),
            entry.duration_seconds !== null &&
                entry.duration_seconds !== undefined &&
                Number(entry.duration_seconds) >= 0
                ? formatDuration(Number(entry.duration_seconds))
                : null
        );
        addOverviewRow(t('Media type'), t(entry.medium));
        if (entry.file_size_bytes != null) addOverviewRow(t('File size'), formatFileSize(entry.file_size_bytes));
        addOverviewRow(t('Thumbnail'), entry.thumbnail ? t('Available') : null);
        addOverviewRow(t('AI transcript'), transcriptLabel);
        addOverviewRow(
            t('Creator subtitles'),
            details.subtitles?.length
                ? `${details.subtitles.length} ${t(details.subtitles.length === 1 ? 'track' : 'tracks')}`
                : null
        );
        addOverviewRow(captionTitle(), captionCount ? t('{{value}} saved', { value: captionCount }) : null);
    };

    const renderTranscript = content => {
        els.historyTranscriptStatus.textContent = '';
        els.historyTranscriptNotice.hidden = true;
        transcriptReader.set(content?.text, {
            segments: content?.segments || [],
            citation: content
                ? {
                      ...citationContext(),
                      textSource: t('Automatically generated transcript (Whisper)'),
                      language: content.language,
                      timeBasis: 'file',
                      sourceOffsetSeconds: content.source_start_seconds,
                  }
                : null,
        });
        if (!content) {
            if (state.details?.transcript) setLabel(els.historyTranscriptStatus, 'Loading transcript…');
            return;
        }

        const notice = transcriptFileNotice(content);
        if (notice) {
            els.historyTranscriptNotice.textContent = notice.message;
            els.historyTranscriptNotice.hidden = false;
        }
        if (!content.text) {
            setLabel(els.historyTranscriptStatus, 'The stored transcript is empty.');
            return;
        }
    };

    const showTranscript = () => {
        if (!state.tab || els.historyTranscriptTab.getAttribute('aria-selected') !== 'true') return;
        renderTranscript(state.transcript);
        if (state.tab.reader && state.transcript?.text) transcriptReader.restore(state.tab.reader);
        state.tab.reader = null;
    };

    const loadTranscript = async () => {
        if (!state.details?.transcript) {
            renderTranscript(null);
            return;
        }
        if (state.transcript !== undefined) return showTranscript();
        const entryId = state.details?.entry?.id;
        if (!entryId || state.transcriptLoading) return;
        state.transcriptLoading = true;
        const requestId = state.detailsRequestId;
        setLabel(els.historyTranscriptStatus, 'Loading transcript...');
        els.historyTranscriptText.hidden = true;
        els.historyTranscriptCopyBtn.disabled = true;
        try {
            const content = await api.getHistoryTranscript({ id: entryId });
            if (
                requestId !== state.detailsRequestId ||
                state.entryId !== entryId ||
                state.details?.entry?.id !== entryId
            )
                return;
            state.transcript = content || null;
            showTranscript();
        } catch (err) {
            appendLog(`[history details] ${err}`, true);
            if (requestId === state.detailsRequestId && state.entryId === entryId) {
                setLabel(els.historyTranscriptStatus, 'Transcript could not be loaded.');
            }
        } finally {
            if (requestId === state.detailsRequestId) state.transcriptLoading = false;
        }
    };

    const captionTitle = () =>
        ['youtube', 'vimeo'].includes(state.details?.entry?.source || detectPlatform(state.details?.entry?.url))
            ? t('Video description')
            : t('Post caption');

    const renderCaptionOptions = captions => {
        const fragment = document.createDocumentFragment();
        captions.forEach((caption, index) => {
            const option = document.createElement('option');
            option.value = caption.media_path;
            option.textContent = `${captionTitle()} ${index + 1}`;
            fragment.appendChild(option);
        });
        els.historyCaptionTrackSelect.replaceChildren(fragment);
        els.historyCaptionTrackField.hidden = captions.length <= 1;
    };

    const renderCaption = content => {
        els.historyCaptionStatus.textContent = '';
        els.historyCaptionNotice.hidden = true;
        els.historyCaptionText.hidden = true;
        els.historyCaptionCopyBtn.disabled = true;
        if (!content) {
            setLabel(els.historyCaptionStatus, 'No saved {{value}} is available.', {
                value: document.documentElement.lang === 'de' ? captionTitle() : captionTitle().toLowerCase(),
            });
            return;
        }

        if (content.caption_path && !content.file_available) {
            setLabel(els.historyCaptionNotice, 'The saved text file is missing. The stored text is still available.');
            els.historyCaptionNotice.hidden = false;
        }
        if (!content.text) {
            setLabel(els.historyCaptionStatus, 'The saved text is empty.');
            return;
        }
        els.historyCaptionText.textContent = content.text;
        els.historyCaptionText.hidden = false;
        els.historyCaptionCopyBtn.disabled = false;
    };

    const loadSelectedCaption = async () => {
        const entryId = state.details?.entry?.id;
        const mediaPath = els.historyCaptionTrackSelect.value;
        if (!entryId || !mediaPath) return;
        const requestId = state.detailsRequestId;
        if (state.captions.has(mediaPath)) {
            renderCaption(state.captions.get(mediaPath));
            return;
        }
        renderCaption(null);
        setLabel(els.historyCaptionStatus, 'Loading saved text...');
        els.historyCaptionText.hidden = true;
        els.historyCaptionCopyBtn.disabled = true;
        try {
            const content = await api.getHistoryCaption({ id: entryId, mediaPath });
            if (
                requestId !== state.detailsRequestId ||
                state.entryId !== entryId ||
                state.details?.entry?.id !== entryId ||
                els.historyCaptionTrackSelect.value !== mediaPath
            )
                return;
            state.captions.set(mediaPath, content || null);
            renderCaption(content || null);
        } catch (err) {
            appendLog(`[history details] ${err}`, true);
            if (
                requestId === state.detailsRequestId &&
                state.entryId === entryId &&
                els.historyCaptionTrackSelect.value === mediaPath
            ) {
                setLabel(els.historyCaptionStatus, 'Saved text could not be loaded.');
            }
        }
    };

    // The document tabs share a single detail view. Invalidate all requests and
    // release the old view before binding it to another (even the same) ID.
    const reset = entryId => {
        if (state.tab && state.transcript?.text && !state.tab.reader) state.tab.reader = transcriptReader.position();
        state.detailsRequestId++;
        state.tab = null;
        tags.closeQuick();
        void tags.showDetails(null);
        state.entryId = entryId;
        state.details = null;
        state.transcript = undefined;
        state.transcriptLoading = false;
        state.captions.clear();
        els.historyCaptionText.replaceChildren();
        els.historyCaptionTrackSelect.replaceChildren();
        els.historyOverviewList.replaceChildren();
        renderTranscription();
        subtitlesView.reset();
        transcriptReader.reset();
        overviewMedia.setEntry(null);
        transcriptMedia.setEntry(null);
        ocrMedia.setEntry(null);
        subtitleMedia.setEntry(null);
        els.historyDetailsContent.hidden = true;
        els.historyOverviewTab.click();
        ocrView.reset(entryId);
        socialView.reset(entryId);
        keywordsView.reset(entryId);
        aiView.reset(entryId);
        setLabel(els.historyDetailsTitle, 'Video Details');
        els.historyDetailsCreatorBtn.hidden = true;
        els.historyDetailsCreatorBtn.textContent = '';
        els.historyDetailsCreatorBtn.removeAttribute('title');
        els.historyDetailsLocateBtn.disabled = false;
        els.historyDetailsSubtitle.textContent = '';
        els.historyDetailsThumbnail.hidden = true;
        els.historyDetailsThumbnail.removeAttribute('src');
        els.historyDetailsHeader.classList.add('pinefetch-no-media');
    };
    const openDetails = async (entryId, returnFocus, { ocr = false } = {}) => {
        reset(entryId);
        const requestId = state.detailsRequestId;
        const tab = navigateToDetails(entryId, returnFocus);
        state.tab = tab;
        setLabel(els.historyDetailsStatus, 'Loading details...');
        els.historyDetailsTitle.focus({ preventScroll: true });

        try {
            const details = await api.getHistoryDetails({ id: entryId });
            if (requestId !== state.detailsRequestId || state.entryId !== entryId) return;
            if (!details) {
                removeMissingEntry(entryId);
                return;
            }

            state.details = details;
            const title = details.entry?.title || details.entry?.filename || t('History entry');
            els.historyDetailsTitle.textContent = title;
            tab.describe(title, details.entry?.medium);
            els.historyDetailsSubtitle.textContent = [
                formatHistorySource(details.entry?.source || detectPlatform(details.entry?.url)),
            ]
                .filter(Boolean)
                .join(' · ');
            const account = details.entry?.uploader?.trim();
            const hasAccount = Boolean(
                !localEntry(details.entry) && account && (details.entry?.source || detectPlatform(details.entry?.url))
            );
            els.historyDetailsCreatorBtn.textContent = account || '';
            els.historyDetailsCreatorBtn.title = account || '';
            els.historyDetailsCreatorBtn.hidden = !hasAccount;
            if (details.entry?.thumbnail) {
                els.historyDetailsThumbnail.src = historyThumbnailSource(details.entry, api);
                els.historyDetailsThumbnail.hidden = false;
                els.historyDetailsHeader.classList.remove('pinefetch-no-media');
            }
            const local = localEntry(details.entry);
            const safeExternalOpen = !local || canOpenImportedFile(details.entry);
            els.historyDetailsOpenFileBtn.disabled = !details.output_file_available || !safeExternalOpen;
            if (!safeExternalOpen)
                els.historyDetailsOpenFileBtn.title = t(
                    'This filename cannot be opened safely in another app. Use playback or Reveal in Finder.'
                );
            else els.historyDetailsOpenFileBtn.removeAttribute('title');
            els.historyDetailsOpenBrowserBtn.hidden = local;
            els.historyDetailsOpenBrowserBtn.disabled = !details.entry?.url;
            els.historyDetailsRevealBtn.disabled = !details.output_file_available;
            els.historyDetailsLocateBtn.hidden =
                details.entry?.provenance !== 'external_local' || details.output_file_available;
            els.historyLocalMediaPreview.hidden = !local;
            els.historySocialTab.hidden = local;
            els.historySocialTab.disabled = local;
            els.historySubtitlesTab.hidden = local;
            els.historySubtitlesTab.disabled = local;
            els.historyOcrTab.hidden = details.entry?.medium === 'audio';
            els.historyOcrTab.disabled = details.entry?.medium === 'audio';
            els.historyDetailsStatus.textContent = '';
            els.historyCaptionsPanel.hidden = local;
            els.historyTranscriptStatus.textContent = '';
            els.historyTranscriptText.hidden = true;
            els.historyTranscriptCopyBtn.disabled = true;
            els.historyDetailsTabs.hidden = false;
            els.historyCaptionTitle.textContent = captionTitle();
            els.historyCaptionCopyBtn.setAttribute(
                'aria-label',
                t('Copy {{value}}', {
                    value: document.documentElement.lang === 'de' ? captionTitle() : captionTitle().toLowerCase(),
                })
            );
            els.historyCaptionDescription.textContent =
                captionTitle() === 'Video description'
                    ? t('Original video description saved with this download.')
                    : t('Original post text saved with this download.');
            renderTranscript(null);
            renderCaption(null);
            renderOverview(details);
            renderTranscription();
            if (!details.transcript) void transcriptionJobs.load(entryId);
            void tags.showDetails(entryId);
            renderCaptionOptions(details.captions || []);
            subtitlesView.reset(entryId, details.subtitles || []);
            const mediaEntry = { id: entryId, medium: details.entry?.medium, source: details.entry?.source };
            overviewMedia.setEntry(mediaEntry);
            transcriptMedia.setEntry(mediaEntry);
            ocrMedia.setEntry(mediaEntry);
            subtitleMedia.setEntry(mediaEntry);
            if (details.captions?.length) void loadSelectedCaption();
            els.historyDetailsContent.hidden = false;
            const openOcr = ocr || (!tab.panel && jobs.get(entryId)?.status === 'running');
            const preferred = openOcr ? els.historyOcrTab : els[tab.panel];
            if (preferred && preferred !== els.historyOverviewTab && !preferred.hidden && !preferred.disabled) {
                const focus = document.activeElement;
                preferred.click();
                if (els.historyOpenTabs.contains(focus)) focus.focus({ preventScroll: true });
            } else {
                tab.panel = els.historyOverviewTab.id;
                if (local) void overviewMedia.activate();
            }
        } catch (err) {
            appendLog(`[history details] ${err}`, true);
            if (requestId === state.detailsRequestId) {
                setLabel(els.historyDetailsStatus, 'History details could not be loaded.');
            }
        }
    };

    const bindEvents = () => {
        ocrView.bindEvents();
        socialView.bindEvents();
        keywordsView.bindEvents();
        aiView.bindEvents();
        const unsubscribeTranscription = transcriptionJobs.subscribe((id, record) => {
            if (!state.entryId || !state.details) return;
            if (id !== state.entryId) {
                const current = transcriptionJobs.get(state.entryId);
                if (
                    record?.progress &&
                    !transcriptionActive(record.progress) &&
                    /another.*transcri/i.test(current?.unavailable_reason || current?.error || '')
                )
                    void transcriptionJobs.load(state.entryId);
                return;
            }
            renderTranscription();
            if (record?.transcript_available && !state.details.transcript) void refreshSavedTranscript(id);
        });
        window.addEventListener('pagehide', unsubscribeTranscription, { once: true });
        els.historyTranscribeBtn.addEventListener('click', () => {
            if (state.entryId && !els.historyTranscribeBtn.disabled) void transcriptionJobs.start(state.entryId);
        });
        els.historyTranscriptionCancelBtn.addEventListener('click', () => {
            if (state.entryId) void transcriptionJobs.cancel(state.entryId);
        });
        els.historyTranscriptionRefreshBtn.addEventListener('click', () => {
            if (state.entryId) void transcriptionJobs.load(state.entryId);
        });
        subtitlesView.bindEvents();
        const cleanupTabs = initTabs(els.historyDetailsContent);
        window.addEventListener('pagehide', cleanupTabs, { once: true });

        const historyCardsRoot = els.historyList.closest('.pinefetch-split');
        historyCardsRoot.addEventListener('contextmenu', event => {
            const target = event.target instanceof Element ? event.target : null;
            const item = target?.closest('.pinefetch-history-item');
            if (!item || !historyCardsRoot.contains(item)) return;
            const interactive = target.closest('a, button, input, select, textarea, [contenteditable="true"]');
            if (interactive && !interactive.matches('.pinefetch-history-open-btn, .pinefetch-history-thumbnail-btn')) {
                hideContextMenu();
                return;
            }
            event.preventDefault();
            openContextMenu(
                item,
                event.clientX,
                event.clientY,
                interactive || item.querySelector('.pinefetch-history-open-btn')
            );
        });
        historyCardsRoot.addEventListener('keydown', event => {
            if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
            const target = event.target instanceof Element ? event.target : null;
            const opener = target?.closest('.pinefetch-history-open-btn, .pinefetch-history-thumbnail-btn');
            const item = opener?.closest('.pinefetch-history-item');
            if (!item || !historyCardsRoot.contains(item)) return;
            event.preventDefault();
            const rect = opener.getBoundingClientRect();
            openContextMenu(item, rect.left, rect.bottom, opener);
        });
        els.historyContextMenu.addEventListener('contextmenu', event => event.preventDefault());
        els.historyShowMoreDataBtn.addEventListener('click', () => {
            const entryId = state.contextEntryId;
            const returnFocus = state.contextReturnFocus;
            hideContextMenu();
            if (entryId) void openDetails(entryId, returnFocus);
        });
        els.historyOpenInBrowserBtn.addEventListener('click', async () => {
            const url = state.contextEntryUrl;
            hideContextMenu({ restoreFocus: true });
            if (!url || !api.available) return;
            try {
                await api.openExternalUrl({ url });
            } catch (err) {
                appendLog(`[open] ${err}`, true);
            }
        });
        els.historyShowCreatorVideosBtn.addEventListener('click', () => {
            const creator = state.contextCreator;
            hideContextMenu();
            if (creator?.uploader && creator.source) showSavedVideosByCreator(creator);
        });
        els.historyManageTagsBtn.addEventListener('click', () => {
            const id = state.contextEntryId;
            const opener = state.contextReturnFocus;
            hideContextMenu();
            if (id) void tags.manage(id, opener);
        });
        els.historyOpenOcrBtn.addEventListener('click', () => {
            const entryId = state.contextEntryId;
            const returnFocus = state.contextReturnFocus;
            hideContextMenu();
            if (entryId) void openDetails(entryId, returnFocus, { ocr: true });
        });
        document.addEventListener('pointerdown', event => {
            const target = event.target instanceof Element ? event.target : null;
            if (els.historyContextMenu.hidden || target?.closest('#historyContextMenu')) return;
            hideContextMenu();
        });
        document.addEventListener('contextmenu', event => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest('#historyContextMenu')) {
                event.preventDefault();
                return;
            }
            if (!target?.closest('.pinefetch-history-item')) hideContextMenu();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Tab' && !els.historyContextMenu.hidden) {
                hideContextMenu({ restoreFocus: true });
                return;
            }
            if (event.key === 'Escape' && !els.historyContextMenu.hidden) {
                event.preventDefault();
                hideContextMenu({ restoreFocus: true });
                return;
            }
            if (els.historyContextMenu.hidden || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            const items = Array.from(els.historyContextMenu.querySelectorAll('button')).filter(
                button => !button.disabled && !button.hidden
            );
            const index = items.indexOf(document.activeElement);
            let next;
            if (event.key === 'ArrowDown') next = items[(index + 1) % items.length];
            if (event.key === 'ArrowUp') next = items[(index - 1 + items.length) % items.length];
            if (event.key === 'Home') next = items[0];
            if (event.key === 'End') next = items.at(-1);
            event.preventDefault();
            next?.focus({ preventScroll: true });
        });
        window.addEventListener('resize', () => hideContextMenu());
        window.addEventListener('blur', () => hideContextMenu());
        // A queued scroll from a reader being cleared must not dismiss a menu
        // that has just been opened on the History list.
        historyCardsRoot.addEventListener(
            'scroll',
            event => {
                if (state.contextReturnFocus && event.target.contains(state.contextReturnFocus)) hideContextMenu();
            },
            { capture: true, passive: true }
        );

        els.historyDetailsCreatorBtn.addEventListener('click', () => {
            if (state.details?.entry?.id) openAccount(state.details.entry.id, state.details.entry.uploader);
        });
        els.historyDetailsThumbnail.addEventListener('error', () => {
            els.historyDetailsThumbnail.hidden = true;
            els.historyDetailsHeader.classList.add('pinefetch-no-media');
        });
        els.historyDetailsOpenFileBtn.addEventListener('click', async () => {
            const entry = state.details?.entry;
            const request = state.detailsRequestId;
            if (!entry?.output_path || !api.available || els.historyDetailsOpenFileBtn.disabled) return;
            try {
                const opened = localEntry(entry)
                    ? await api.openHistoryFile({ id: entry.id })
                    : await api.openFilePath({ path: entry.output_path });
                if (!opened && request === state.detailsRequestId)
                    toast(t('The saved file is no longer available.'), {
                        type: 'error',
                        dismissLabel: t('Dismiss notification'),
                    });
            } catch (error) {
                appendLog(`[open] ${error}`, true);
            }
        });
        els.historyDetailsRevealBtn.addEventListener('click', async () => {
            const id = state.details?.entry?.id;
            const request = state.detailsRequestId;
            if (!id || !api.available) return;
            try {
                await api.revealHistoryFile({ id });
            } catch (error) {
                appendLog(`[reveal] ${error}`, true);
                if (request !== state.detailsRequestId) return;
                toast(t('The media file could not be revealed. Check that it is available.'), {
                    type: 'error',
                    dismissLabel: t('Dismiss notification'),
                });
            }
        });
        els.historyDetailsLocateBtn.addEventListener('click', async () => {
            const id = state.details?.entry?.id;
            const request = state.detailsRequestId;
            if (!id || !api.available || state.details.entry.provenance !== 'external_local') return;
            els.historyDetailsLocateBtn.disabled = true;
            try {
                const paths = await api.pickMediaFiles();
                if (!paths?.length || id !== state.entryId || request !== state.detailsRequestId) return;
                if (paths.length !== 1) throw new Error(t('Select one replacement file.'));
                setLabel(els.historyDetailsStatus, 'Checking the replacement file against the saved SHA-256…');
                await api.relinkLocalMedia({ id, path: paths[0] });
                if (id !== state.entryId || request !== state.detailsRequestId) return;
                toast(t('File location restored.'), { type: 'success', dismissLabel: t('Dismiss notification') });
                await openDetails(id);
            } catch (error) {
                appendLog(`[relink] ${error}`, true);
                if (id === state.entryId && request === state.detailsRequestId) {
                    setLabel(els.historyDetailsStatus, 'File location could not be restored: {{value}}', {
                        value: error,
                    });
                    els.historyDetailsLocateBtn.focus({ preventScroll: true });
                }
            } finally {
                if (request === state.detailsRequestId) els.historyDetailsLocateBtn.disabled = false;
            }
        });
        els.historyDetailsOpenBrowserBtn.addEventListener('click', async () => {
            const url = state.details?.entry?.url;
            if (!url || !api.available) return;
            try {
                await api.openExternalUrl({ url });
            } catch (error) {
                appendLog(`[open] ${error}`, true);
            }
        });
        els.historyDetailsContent.addEventListener('oj:change', event => {
            if (event.target !== els.historyDetailsContent) return;
            if (state.details && state.tab) state.tab.panel = event.detail.tab.id;
            tags.closeQuick();
            overviewMedia.pause();
            transcriptMedia.pause();
            ocrMedia.pause();
            subtitleMedia.pause();
            if (event.detail.tab === els.historyOverviewTab) {
                if (localEntry(state.details?.entry)) void overviewMedia.activate();
                else void loadSelectedCaption();
            }
            if (event.detail.tab === els.historyTranscriptTab) {
                void loadTranscript();
                void transcriptMedia.activate();
                renderTranscription();
                if (!state.details?.transcript && state.entryId) void transcriptionJobs.load(state.entryId);
            } else transcriptReader.deactivate();
            if (event.detail.tab === els.historySubtitlesTab) {
                void subtitlesView.load();
                void subtitleMedia.activate();
            } else subtitlesView.deactivate();
            if (event.detail.tab === els.historyOcrTab) {
                void ocrView.load();
                void ocrMedia.activate();
            } else ocrView.deactivate();
            if (event.detail.tab === els.historySocialTab) void socialView.load();
            if (event.detail.tab === els.historyKeywordsTab) void keywordsView.load();
            else keywordsView.deactivate();
            if (event.detail.tab === els.historyAiTab) void aiView.load();
        });
        els.historyCaptionTrackSelect.addEventListener('change', () => void loadSelectedCaption());
        els.historyCaptionCopyBtn.addEventListener('click', () => {
            const requestId = state.detailsRequestId;
            const entryId = state.entryId;
            const mediaPath = els.historyCaptionTrackSelect.value;
            const content = state.captions.get(mediaPath);
            const label = captionTitle();
            void copyAllText({
                getText: () => content?.text,
                isCurrent: () =>
                    requestId === state.detailsRequestId &&
                    entryId === state.entryId &&
                    mediaPath === els.historyCaptionTrackSelect.value &&
                    !els.historyDetailsView.hidden &&
                    els.historyOverviewTab.getAttribute('aria-selected') === 'true',
                status: els.historyCaptionStatus,
                appendLog,
                successMessage: t('{{value}} copied.', { value: label }),
                errorMessage: t('{{value}} could not be copied.', { value: label }),
            });
        });
    };

    return Object.freeze({
        bindEvents,
        hideContextMenu,
        open: openDetails,
        activate: () => {
            if (!els.historyDetailsView.hidden) void ocrView.load();
            else ocrView.deactivate();
        },
        leave: () => {
            if (state.entryId) reset(null);
        },
    });
};
