import { createHistoryOpenTabs } from './history-open-tabs.js';
import { language as uiLanguage, t, setLabel } from './i18n.js';
import { createTagController } from './tags.js';
import { createTagsView } from './tags-view.js';
import { createHistoryFilters } from './history-filters.js';
import { confirmDialog } from './vendor/oli-designsystem/index.js';
import { createDropdownChoice } from './dropdown-choice.js';
import { formatHistorySource, formatLocalDateTime, formatUploadDate } from './formatters.js';
import { createHistoryAccountView } from './history-account-view.js';
import { createHistoryDetailsView } from './history-details-view.js';
import { createHistoryOcrJobs, ocrActive } from './history-ocr-jobs.js';
import { createHistoryTranscriptionJobs } from './history-transcription-jobs.js';
import { createPlatformIcon } from './platform-icons.js';
import { historyThumbnailSource } from './history-media-view.js';

export const createHistoryView = ({
    els,
    api,
    appendLog,
    formatFileSize,
    formatDuration,
    detectPlatform,
    isActive,
    activeSection,
    navigate,
    prepareDownload,
}) => {
    const state = Object.seal({
        historyOffset: 0,
        historyCursor: null,
        historyHasMore: false,
        historyTotalCount: null,
        historyLoading: false,
        historyLoaded: false,
        historyDirty: true,
        historyRevision: 0,
        historyQuery: '',
        historySearchField: 'title',
        historySource: '',
        historyExactUser: false,
        historyCreatorEntryId: null,
        historyTagId: null,
        tagContext: null,
        historyClearing: false,
        historyRemoving: false,
        historyRemovalFocus: null,
        historyViewRevision: 0,
        historyFilterRevision: 0,
        page: 'list',
        historyReturnId: null,
        returnToThumbnail: false,
        windowScroll: 0,
        scrollTop: 0,
    });
    const historyPageSize = 20;
    const historyEntries = new Map();
    const historySearchDelayMs = 250;
    let historySearchTimer = null;
    let historySources = [];
    let historyStatsRequest = 0;
    const jobs = createHistoryOcrJobs({ api, appendLog });
    const transcriptionJobs = createHistoryTranscriptionJobs({ api, appendLog });
    const searchFieldChoice = createDropdownChoice({
        menu: els.historySearchFieldMenu,
        value: els.historySearchFieldValue,
    });
    searchFieldChoice.setOptions([
        { value: 'title', label: 'Title' },
        { value: 'description', label: 'Description' },
        { value: 'user', label: 'User' },
        { value: 'transcript', label: 'Transcript' },
    ]);
    const sourceChoice = createDropdownChoice({ menu: els.historySourceMenu, value: els.historySourceValue });
    sourceChoice.setOptions([{ value: '', label: 'All sources' }]);
    let tagsView;
    const toTags = id => navigate('tags', { tagId: id });
    const returnToTag = () => {
        historyDetailsView.leave();
        accountView.leave();
        state.page = 'tags';
        activate();
        tagsView.resume();
    };
    const tagBackButtons = [els.historyDetailsView, els.historyAccountView].map(root => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'oj-button oj-button-ghost oj-button-compact pinefetch-tag-return';
        button.addEventListener('click', returnToTag);
        root.prepend(button);
        return button;
    });
    const tags = createTagController({
        api,
        appendLog,
        detailsRoot: els.historyDetailsTags,
        openTag: tag => toTags(tag.id),
        onChange: event => {
            const deletedFilter = event.deleted && state.historyTagId === event.tagId;
            const membershipFilter = event.historyId && state.historyTagId === event.tagId;
            if (deletedFilter) {
                state.historyTagId = null;
                els.historyTagFilter.value = '';
                filters.update();
            }
            if (deletedFilter || membershipFilter || state.historyLoading) {
                invalidateHistoryCache();
                if (isActive() && state.page === 'list') void renderHistory({ force: true });
            } else void refreshVisibleTagChips(event.historyId);
            if (!event.historyId) void refreshTagOptions();
            void tags.refreshDetails();
            tagsView?.changed(event);
        },
    });
    const refreshVisibleTagChips = async historyId => {
        const ids = [...historyEntries.keys()].filter(id => !historyId || id === historyId);
        try {
            for (let offset = 0; offset < ids.length; offset += 500) await tags.batch(ids.slice(offset, offset + 500));
            for (const row of els.historyList.children)
                if (!historyId || row.dataset.historyId === historyId)
                    row.querySelector('[data-tag-history-id]')?.replaceWith(tags.chips(row.dataset.historyId));
        } catch (error) {
            appendLog(`[Tags] ${error}`, true);
            setHistoryActionStatus(t('Tag labels could not be refreshed. Reopen History to retry.'), true);
        }
    };
    let tagOptionsRequest = 0;
    const refreshTagOptions = async () => {
        const request = ++tagOptionsRequest;
        if (!api.available) return;
        try {
            const definitions = await tags.choices();
            if (request !== tagOptionsRequest) return;
            const selected = state.historyTagId;
            els.historyTagFilter.replaceChildren(
                new Option(t('All Tags'), ''),
                ...definitions.map(tag => new Option(tag.name, tag.id))
            );
            state.historyTagId = definitions.some(tag => tag.id === selected) ? selected : null;
            els.historyTagFilter.value = state.historyTagId || '';
            filters.update();
        } catch (error) {
            appendLog(`[Tags] ${error}`, true);
        }
    };
    const filters = createHistoryFilters({
        els,
        values: () => ({
            searchField: state.historySearchField,
            source: state.historySource,
            tagId: state.historyTagId,
        }),
        clear: () => {
            state.historySearchField = 'title';
            searchFieldChoice.setValue('title');
            els.historySearchInput.placeholder = t('Search titles');
            state.historySource = '';
            sourceChoice.setValue('');
            state.historyExactUser = false;
            state.historyCreatorEntryId = null;
            state.historyTagId = null;
            els.historyTagFilter.value = '';
            filters.update();
            state.historyFilterRevision++;
            invalidateHistoryCache();
            void renderHistory({ force: true });
        },
    });
    const rememberList = () => {
        if (els.historyView.hidden) return;
        state.scrollTop = els.historyList.scrollTop;
        state.windowScroll = window.scrollY;
    };
    const restoreList = () => {
        els.historyList.scrollTop = state.scrollTop;
        window.scrollTo(0, state.windowScroll);
    };
    const returnToHistory = keepFocus => {
        historyDetailsView.leave();
        accountView.leave();
        state.page = 'list';
        state.tagContext = null;
        activate();
        const revision = state.historyViewRevision;
        void renderHistory().then(() => {
            if (revision !== state.historyViewRevision || state.page !== 'list' || !isActive()) return;
            restoreList();
            if (keepFocus) return;
            const row = [...els.historyList.children].find(item => item.dataset.historyId === state.historyReturnId);
            const selector = state.returnToThumbnail
                ? '.pinefetch-history-thumbnail-btn'
                : '.pinefetch-history-open-btn';
            (row?.querySelector(selector) || els.historySearchInput).focus({ preventScroll: true });
        });
    };
    const openAccount = (id, uploader) => {
        rememberList();
        historyDetailsView.leave();
        state.page = 'account';
        const tab = openTabs.open('account', id, uploader);
        activate();
        accountView.open(id, tab);
    };
    const selectTab = (tab, keepFocus) => {
        if (!tab.kind) return returnToHistory(keepFocus);
        if (tab.kind === 'account') return openAccount(tab.id);
        void historyDetailsView.open(tab.id);
    };
    const openTabs = createHistoryOpenTabs(els, (tab, keepFocus) => {
        if (isActive()) selectTab(tab, keepFocus);
        else navigate('history', { tab, keepFocus });
    });
    const historyDetailsView = createHistoryDetailsView({
        els,
        api,
        appendLog,
        formatFileSize,
        formatDuration,
        detectPlatform,
        showSavedVideosByCreator: creator => showSavedVideosByCreator(creator),
        jobs,
        transcriptionJobs,
        tags,
        openAccount,
        removeMissingEntry: id => {
            invalidateHistoryCache();
            openTabs.remove(id);
            setHistoryActionStatus(t('This history entry is no longer available.'), true);
        },
        navigateToDetails: (id, opener) => {
            if (state.page === 'tags') {
                state.tagContext = tagsView.current();
                tagsView.remember();
            }
            rememberList();
            if (els.historyList.contains(opener)) {
                state.historyReturnId = id;
                state.returnToThumbnail = opener.matches('.pinefetch-history-thumbnail-btn');
            }
            accountView.leave();
            state.page = 'detail';
            const entry = historyEntries.get(id);
            const tab = openTabs.open('detail', id, entry?.title || entry?.filename, entry?.medium);
            activate();
            return tab;
        },
    });

    const accountView = createHistoryAccountView({
        els,
        api,
        appendLog,
        prepareDownload,
        openVideo: (id, button) => void historyDetailsView.open(id, button),
    });

    const activate = () => {
        state.historyViewRevision += 1;
        state.historyRemovalFocus = null;
        const archiveActive = isActive() || activeSection() === 'tags';
        const detail = archiveActive && state.page === 'detail';
        const account = archiveActive && state.page === 'account';
        const list = isActive() && state.page === 'list';
        const tagPage = activeSection() === 'tags' && state.page === 'tags';
        if (!els.tagsView.hidden && !tagPage) tagsView?.remember();
        if (!list) filters.close();
        openTabs.show(list || detail || account, list || (tagPage && Boolean(state.tagContext)));
        els.tagsView.hidden = !tagPage;
        if (!tagPage) tagsView?.deactivate();
        for (const button of tagBackButtons) {
            button.hidden = !(detail || account) || !state.tagContext;
            setLabel(button, 'Back to {{value}}', { value: state.tagContext?.name || 'Tag' });
        }
        els.historyAccountView.hidden = !account;
        els.historyDetailsView.hidden = !detail;
        els.historyView.hidden = !list;
        els.historySummaryView.hidden = !list;
        // Keep short lists ready for immediate return. Rebuild longer lists
        // from the loaded pages without retaining thousands of hidden nodes.
        if (!list && historyEntries.size > 2 * historyPageSize) els.historyList.replaceChildren();
        if (list && !els.historyList.childElementCount && historyEntries.size) {
            const fragment = document.createDocumentFragment();
            for (const entry of historyEntries.values()) fragment.append(createHistoryItem(entry));
            els.historyList.replaceChildren(fragment);
        }
        els.historyView
            .closest('.pinefetch-split')
            .classList.toggle('pinefetch-history-details-active', detail || account);
        els.tagsView.closest('.pinefetch-split').classList.toggle('pinefetch-tags-active', tagPage);
        updateHistoryResultCount();
        historyDetailsView.hideContextMenu();
        historyDetailsView.activate();
    };

    const formatHistoryDate = timestamp => {
        if (!timestamp) return '-';
        const date = new Date(timestamp);
        const now = new Date();
        const diffMs = now - date;
        const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

        if (diffDays === 0) {
            return date.toLocaleTimeString(uiLanguage(), { hour: '2-digit', minute: '2-digit' });
        } else if (diffDays === 1) {
            return t('Yesterday');
        } else if (diffDays < 7) {
            return date.toLocaleDateString(uiLanguage(), { weekday: 'short' });
        } else {
            return date.toLocaleDateString(uiLanguage(), { month: 'short', day: 'numeric' });
        }
    };

    const formatUploadTimestamp = timestamp => {
        const seconds = Number(timestamp);
        if (!Number.isFinite(seconds) || seconds <= 0) return null;

        const date = new Date(seconds * 1000);
        if (Number.isNaN(date.getTime())) return null;

        return formatLocalDateTime(date);
    };

    const updateHistoryMutationControls = () => {
        const busy = state.historyClearing || state.historyRemoving;
        els.clearHistoryBtn.disabled = !api.available || state.historyLoading || busy;
        for (const button of els.historyList.querySelectorAll('.pinefetch-history-item-remove-btn')) {
            button.disabled = !api.available || busy;
        }
    };
    const setHistoryLoading = isLoading => {
        state.historyLoading = isLoading;
        els.loadMoreHistoryBtn.disabled = isLoading;
        updateHistoryMutationControls();
        setLabel(els.loadMoreHistoryBtn, isLoading ? 'Loading...' : 'Load more');
    };

    const canReturnHistoryFocus = (context, opener) =>
        isActive() &&
        state.page === 'list' &&
        context.view === state.historyViewRevision &&
        context.filter === state.historyFilterRevision &&
        (document.activeElement === document.body ||
            document.activeElement === opener ||
            !document.activeElement?.isConnected);
    const restoreHistoryRemovalFocus = () => {
        if (state.historyLoading || !state.historyRemovalFocus) return;
        const focus = state.historyRemovalFocus;
        state.historyRemovalFocus = null;
        if (!canReturnHistoryFocus(focus, focus.opener)) return;
        const rows = [...els.historyList.children];
        const row = focus.ids.map(id => rows.find(row => row.dataset.historyId === id)).find(Boolean);
        const target = focus.clear
            ? els.clearHistoryBtn
            : row?.querySelector(focus.remove ? '.pinefetch-history-item-remove-btn' : '.pinefetch-history-open-btn') ||
              rows[0]?.querySelector('.pinefetch-history-open-btn') ||
              els.historySearchInput;
        target.focus({ preventScroll: true });
    };

    const updateHistoryResultCount = () => {
        const hasCount = Boolean(state.historyQuery || state.historyTagId) && state.historyTotalCount !== null;
        els.historyResultCount.textContent = hasCount
            ? t('{{value}} found', { value: state.historyTotalCount.toLocaleString(uiLanguage()) })
            : '';
        els.historyResultCount.hidden = !isActive() || state.page !== 'list' || !hasCount;
    };

    const updateHistoryActions = () => {
        els.loadMoreHistoryBtn.hidden = !state.historyHasMore;
        updateHistoryResultCount();
    };

    const setHistoryActionStatus = (message, isError = false) => {
        setLabel(els.historyActionStatus, message);
        els.historyActionStatus.hidden = !message;
        els.historyActionStatus.classList.toggle('oj-status-error', isError);
        els.historyActionStatus.classList.toggle('oj-status-success', Boolean(message && !isError));
    };

    const renderHistorySources = sourceCounts => {
        const fragment = document.createDocumentFragment();
        for (const entry of Array.isArray(sourceCounts) ? sourceCounts : []) {
            const count = Number(entry?.count);
            if (!Number.isFinite(count) || count <= 0) continue;
            const row = document.createElement('li');
            row.className = 'oj-list-item';
            const name = document.createElement('span');
            name.className = 'oj-inline pinefetch-history-source-name';
            name.textContent = formatHistorySource(entry?.source);
            const icon = createPlatformIcon(entry?.source);
            if (icon) name.prepend(icon);
            const value = document.createElement('strong');
            value.textContent = count.toLocaleString(uiLanguage());
            row.append(name, value);
            fragment.appendChild(row);
        }
        els.historySourcesList.replaceChildren(fragment);
        els.historySourcesEmpty.hidden = els.historySourcesList.childElementCount > 0;
    };

    const updateHistorySourceOptions = () => {
        const sources = [...historySources];
        if (state.historyExactUser && state.historySource && !sources.includes(state.historySource)) {
            sources.push(state.historySource);
        }
        sourceChoice.setOptions([
            { value: '', label: 'All sources' },
            ...sources.map(source => ({ value: source, label: formatHistorySource(source) })),
        ]);
    };

    const renderHistorySourceOptions = sourceCounts => {
        const sources = [];
        const seen = new Set();
        for (const entry of Array.isArray(sourceCounts) ? sourceCounts : []) {
            const source = `${entry?.source || ''}`.trim().toLowerCase();
            if (!source || seen.has(source)) continue;
            seen.add(source);
            sources.push(source);
        }

        historySources = sources;
        const previousSource = state.historySource;
        updateHistorySourceOptions();
        state.historySource = sourceChoice.getValue();
        filters.update();
        return state.historySource !== previousSource;
    };

    const renderHistoryStats = async () => {
        if (!api.available) return;
        const request = ++historyStatsRequest;
        const requestedRevision = state.historyRevision;

        try {
            const stats = await api.getHistoryStats();
            if (request !== historyStatsRequest || requestedRevision !== state.historyRevision) return;
            els.historyVideoCount.textContent = Number(stats?.video_count || 0).toLocaleString(uiLanguage());
            els.historyTotalSize.textContent = formatFileSize(stats?.total_file_size_bytes);
            els.historyTotalDuration.textContent = formatDuration(Number(stats?.total_duration_seconds || 0));
            renderHistorySources(stats?.source_counts);
            if (renderHistorySourceOptions(stats?.source_counts)) {
                invalidateHistoryCache();
                if (!state.historyLoading && isActive()) void renderHistory({ force: true });
            }
        } catch (err) {
            appendLog(`[history] ${err}`, true);
        }
    };

    const invalidateHistoryCache = () => {
        state.historyDirty = true;
        state.historyCursor = null;
        state.historyRevision += 1;
        state.historyTotalCount = null;
        updateHistoryResultCount();
    };

    const createHistoryItem = (entry, { tagId = null, open, account, reportError } = {}) => {
        const item = document.createElement('div');
        item.className = 'oj-panel oj-panel-compact oj-panel-interactive pinefetch-history-item';
        item.dataset.historyId = entry.id;
        item.dataset.historyUrl = entry.url || '';
        item.dataset.historyUploader = `${entry.uploader || ''}`.trim();
        item.dataset.historySource = `${entry.source || ''}`.trim().toLowerCase();
        item.dataset.historyMedium = entry.medium || '';
        const entryLabel = entry.title || entry.filename || entry.url || 'download';
        const body = document.createElement('div');
        body.className = 'pinefetch-history-card-body';
        const mediaActions = document.createElement('div');
        mediaActions.className = 'pinefetch-history-media-actions';
        if (tagId && !entry.thumbnail) item.classList.add('pinefetch-history-no-media-actions');
        item.append(body);
        if (entry.thumbnail || !tagId) item.append(mediaActions);
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'pinefetch-history-open-btn';
        openBtn.setAttribute('aria-label', t('Open video details: {{value}}', { value: entryLabel }));
        openBtn.setAttribute('aria-haspopup', 'menu');
        openBtn.setAttribute('aria-controls', 'historyContextMenu');

        openBtn.onclick = open || (() => void historyDetailsView.open(entry.id, openBtn));

        const content = document.createElement('div');
        content.className = 'pinefetch-history-content';

        const title = document.createElement('div');
        title.className = 'pinefetch-history-title';
        title.textContent = entryLabel;
        title.title = entryLabel;
        content.appendChild(title);

        const meta = document.createElement('div');
        meta.className = 'oj-caption pinefetch-history-meta';
        const dateStr = formatHistoryDate(entry.completed_at);
        const source = entry.source || entry.platform || detectPlatform(entry.url) || 'unknown';
        const sourceLabel = document.createElement('span');
        sourceLabel.className = 'oj-truncate pinefetch-history-platform';
        sourceLabel.title = formatHistorySource(source);
        const sourceIcon = createPlatformIcon(source);
        if (sourceIcon) {
            const name = document.createElement('span');
            name.className = 'oj-sr-only';
            name.textContent = sourceLabel.title;
            sourceLabel.append(sourceIcon, name);
        } else {
            setLabel(sourceLabel, sourceLabel.title);
        }
        const medium = document.createElement('span');
        medium.className = 'pinefetch-history-meta-group';
        medium.append(sourceLabel, document.createTextNode(t(entry.medium || '')));
        meta.append(medium);
        const appendMeta = (text, className) => {
            if (!text) return;
            const group = document.createElement('span');
            group.className = `pinefetch-history-meta-group ${className}`;
            const separator = document.createElement('span');
            separator.className = 'pinefetch-history-meta-separator';
            separator.textContent = '·';
            separator.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');
            label.className = 'oj-truncate';
            label.textContent = text;
            label.title = text;
            group.append(separator, label);
            meta.append(group);
        };
        const uploadDate = formatUploadTimestamp(entry.timestamp) || formatUploadDate(entry.upload_date);
        appendMeta(entry.uploader ? t('by {{creator}}', { creator: entry.uploader }) : '', 'pinefetch-history-creator');
        appendMeta(entry.filename || '', 'pinefetch-history-filename');
        appendMeta(uploadDate ? t('uploaded {{date}}', { date: uploadDate }) : '', 'pinefetch-history-upload-date');
        appendMeta(dateStr, 'pinefetch-history-saved-date');
        content.appendChild(meta);
        const ocrIndicator = document.createElement('span');
        ocrIndicator.className = 'oj-caption pinefetch-history-ocr-indicator';
        ocrIndicator.dataset.ocrHistoryId = entry.id;
        renderOcrIndicator(ocrIndicator, jobs.get(entry.id));
        content.appendChild(ocrIndicator);

        openBtn.appendChild(content);

        if (entry.thumbnail) {
            const thumbnailButton = document.createElement('button');
            thumbnailButton.type = 'button';
            thumbnailButton.className = 'pinefetch-history-thumbnail-btn';
            thumbnailButton.setAttribute(
                'aria-label',
                t('Open video details from thumbnail: {{value}}', { value: entryLabel })
            );
            thumbnailButton.setAttribute('aria-haspopup', 'menu');
            thumbnailButton.setAttribute('aria-controls', 'historyContextMenu');
            thumbnailButton.onclick = open || (() => void historyDetailsView.open(entry.id, thumbnailButton));
            const thumb = document.createElement('div');
            thumb.className = 'pinefetch-media-thumbnail pinefetch-history-thumb';
            thumb.style.backgroundImage = `url(${JSON.stringify(historyThumbnailSource(entry, api))})`;
            thumbnailButton.append(thumb);
            mediaActions.append(thumbnailButton);
        }
        body.append(openBtn, tags.chips(entry.id));
        const actions = document.createElement('div');
        actions.className = 'oj-cluster pinefetch-history-card-actions';
        if (account || tagId) body.append(actions);
        if (account && entry.uploader) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'oj-button oj-button-ghost oj-button-compact';
            setLabel(button, 'View creator: {{value}}', { value: entry.uploader });
            button.addEventListener('click', account);
            actions.append(button);
        }
        if (tagId) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'oj-button oj-button-ghost oj-button-compact';
            setLabel(button, 'Remove this tag');
            button.setAttribute('aria-label', t('Remove this tag from {{value}}', { value: entryLabel }));
            button.addEventListener('click', async () => {
                if (button.disabled) return;
                button.disabled = true;
                try {
                    await tags.assignEntry(entry.id, tagId, false);
                } catch (error) {
                    if (reportError) reportError(error);
                    else setHistoryActionStatus(String(error), true);
                    button.disabled = false;
                }
            });
            actions.append(button);
            return item;
        }

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'oj-icon-button oj-button-danger pinefetch-history-item-remove-btn';
        const removeIcon = document.createElement('i');
        removeIcon.className = 'fa-solid fa-xmark';
        removeIcon.setAttribute('aria-hidden', 'true');
        removeBtn.appendChild(removeIcon);
        removeBtn.title = t('Remove from history');
        removeBtn.setAttribute('aria-label', t('Remove from history: {{value}}', { value: entryLabel }));
        removeBtn.disabled = !api.available || state.historyClearing || state.historyRemoving;
        removeBtn.onclick = async event => {
            event.stopPropagation();
            if (!api.available || state.historyRemoving || state.historyClearing) return;
            state.historyRemoving = true;
            const context = { view: state.historyViewRevision, filter: state.historyFilterRevision };
            let removed = false;
            try {
                removeBtn.focus({ preventScroll: true });
                updateHistoryMutationControls();
                if (
                    !(await confirmDialog({
                        title: t('Remove from history?'),
                        message:
                            t('Remove “') +
                            entryLabel +
                            t(
                                "” from History and delete its saved transcripts, captions, creator subtitles, OCR results and Social Insights? Saved account insights are also removed if this is the account's last History entry. This cannot be undone. Media files will stay on disk."
                            ),
                        cancelLabel: t('Cancel'),
                        confirmLabel: t('Remove from history'),
                        variant: 'danger',
                    }))
                )
                    return;
                if (!isActive() || state.page !== 'list' || context.view !== state.historyViewRevision) return;
                updateHistoryMutationControls();
                setHistoryActionStatus(t('Removing history entry...'));
                const rows = [...els.historyList.children];
                const index = rows.findIndex(row => row.dataset.historyId === entry.id);
                const neighbours = [...rows.slice(index + 1), ...rows.slice(0, index).reverse()].map(
                    row => row.dataset.historyId
                );
                await api.removeHistoryEntry({ id: entry.id });
                removed = true;
                historyEntries.delete(entry.id);
                openTabs.remove(entry.id);
                const returnFocus = canReturnHistoryFocus(context, removeBtn);
                const currentRow = [...els.historyList.children].find(row => row.dataset.historyId === entry.id);
                if (currentRow) {
                    currentRow.remove();
                    state.historyOffset = Math.max(0, state.historyOffset - 1);
                }
                invalidateHistoryCache();
                if (returnFocus)
                    state.historyRemovalFocus = {
                        ...context,
                        ids: neighbours,
                        opener: removeBtn,
                    };
                await renderHistory({ force: true });
                setHistoryActionStatus(t('History entry removed. Media files remain on disk.'));
            } catch (err) {
                setHistoryActionStatus(t('Could not remove this history entry. Try again.'), true);
                appendLog(`[history] ${err}`, true);
            } finally {
                state.historyRemoving = false;
                updateHistoryMutationControls();
                if (!removed && canReturnHistoryFocus(context, removeBtn))
                    state.historyRemovalFocus = { ...context, ids: [entry.id], opener: removeBtn, remove: true };
                restoreHistoryRemovalFocus();
            }
        };
        mediaActions.appendChild(removeBtn);

        return item;
    };

    const renderHistory = async ({ append = false, force = false } = {}) => {
        updateHistoryResultCount();
        if (state.page !== 'list') return;
        if (!append && !force && state.historyLoaded && !state.historyDirty) return;

        if (!api.available) {
            historyEntries.clear();
            els.historyList.replaceChildren();
            els.historyHint.hidden = true;
            state.historyHasMore = false;
            state.historyTotalCount = null;
            state.historyLoaded = true;
            state.historyDirty = false;
            updateHistoryActions();
            return;
        }

        if (state.historyLoading) return;

        if (!append) void renderHistoryStats();
        const requestedRevision = state.historyRevision;
        const requestedQuery = state.historyQuery;
        const requestedSearchField = state.historySearchField;
        const requestedSource = state.historySource;
        const requestedExactUser = state.historyExactUser;
        const requestedCreatorEntryId = state.historyCreatorEntryId;
        const requestedTagId = state.historyTagId;
        let needsFollowUpRefresh = false;
        const offset = append ? state.historyOffset : 0;
        setHistoryLoading(true);

        try {
            const page = await api.getHistory({
                limit: historyPageSize,
                ...(append && state.historyCursor ? { cursor: state.historyCursor, offset: 0 } : { offset }),
                ...(requestedQuery ? { query: requestedQuery } : {}),
                searchField: requestedSearchField,
                ...(requestedSource ? { source: requestedSource } : {}),
                ...(requestedExactUser ? { exactUser: true } : {}),
                ...(requestedCreatorEntryId ? { creatorEntryId: requestedCreatorEntryId } : {}),
                ...(requestedTagId ? { tagId: requestedTagId } : {}),
            });
            if (state.historyRevision !== requestedRevision) {
                needsFollowUpRefresh = true;
                return;
            }
            const entries = Array.isArray(page) ? page : page?.entries || [];
            try {
                await tags.batch(entries.map(entry => entry.id));
            } catch (error) {
                appendLog(`[Tags] ${error}`, true);
                setHistoryActionStatus(t('Tag labels could not be loaded. Reopen History to retry.'), true);
            }
            if (state.historyRevision !== requestedRevision) {
                needsFollowUpRefresh = true;
                return;
            }
            jobs.adoptSummaries(page?.ocr_statuses);
            const hasMore = Array.isArray(page)
                ? entries.length === historyPageSize
                : Boolean(page?.has_more ?? page?.hasMore);
            const totalCount = Number(page?.total_count);
            state.historyTotalCount = Number.isSafeInteger(totalCount) && totalCount >= 0 ? totalCount : null;

            const fragment = document.createDocumentFragment();
            if (!append) historyEntries.clear();
            for (const entry of entries) {
                if (historyEntries.has(entry.id)) continue;
                historyEntries.set(entry.id, entry);
                if (!els.historyView.hidden) fragment.appendChild(createHistoryItem(entry));
            }
            if (els.historyView.hidden) {
                els.historyList.replaceChildren();
            } else if (append) {
                els.historyList.appendChild(fragment);
            } else {
                els.historyList.replaceChildren(fragment);
            }

            if (requestedQuery && requestedSource) {
                setLabel(els.historyHint, 'No {{value}} results for “{{second}}”.', {
                    value: formatHistorySource(requestedSource),
                    second: requestedQuery,
                });
            } else if (requestedQuery) {
                setLabel(els.historyHint, 'No history results for “{{value}}”.', { value: requestedQuery });
            } else if (requestedSource) {
                setLabel(els.historyHint, 'No history from {{value}}.', {
                    value: formatHistorySource(requestedSource),
                });
            } else {
                setLabel(els.historyHint, 'No history yet. Downloaded and imported media will appear here.');
            }
            els.historyHint.hidden = entries.length > 0 || append;
            state.historyOffset = offset + entries.length;
            state.historyCursor = page?.next_cursor || null;
            state.historyHasMore = hasMore;
            state.historyLoaded = true;
            needsFollowUpRefresh = state.historyRevision !== requestedRevision;
            state.historyDirty = needsFollowUpRefresh;
        } catch (err) {
            appendLog(`[history] ${err}`, true);
            state.historyDirty = true;
        } finally {
            setHistoryLoading(false);
            updateHistoryActions();
            if (needsFollowUpRefresh && isActive()) {
                void renderHistory({ force: true });
            } else {
                restoreHistoryRemovalFocus();
            }
        }
    };

    const showSavedVideosByCreator = ({ uploader, source, entryId }) => {
        if (!uploader || !source) return;
        if (activeSection() === 'tags') {
            state.tagContext = tagsView.current();
            tagsView.remember();
            openAccount(entryId, uploader);
            return;
        }
        state.historyFilterRevision += 1;
        if (historySearchTimer !== null) clearTimeout(historySearchTimer);
        historySearchTimer = null;
        els.historySearchInput.value = uploader;
        searchFieldChoice.setValue('user');
        els.historySearchInput.placeholder = t('Search users');
        state.historyQuery = uploader;
        state.historySearchField = 'user';
        state.historySource = source;
        state.historyExactUser = true;
        state.historyCreatorEntryId = entryId;
        state.historyOffset = 0;
        updateHistorySourceOptions();
        sourceChoice.setValue(source);
        filters.update();
        invalidateHistoryCache();
        els.historySearchInput.focus({ preventScroll: true });
        void renderHistory({ force: true });
    };

    tagsView = createTagsView({
        root: els.tagsView,
        api,
        tags,
        createItem: createHistoryItem,
        appendLog,
        openVideo: (id, tag) => {
            state.tagContext = tag;
            void historyDetailsView.open(id);
        },
        openAccount: (id, tag) => {
            state.tagContext = tag;
            openAccount(id);
        },
    });
    const selectSection = (section, { tagId, tab, keepFocus, entryId } = {}) => {
        if (!els.tagsView.hidden) tagsView.remember();
        historyDetailsView.leave();
        accountView.leave();
        // A second click on History still goes to the list. Returning from a
        // different section resumes the last History document.
        const resume = state.page === 'list' || state.page === 'tags';
        state.tagContext = null;
        state.page = section === 'tags' ? 'tags' : 'list';
        if (section === 'history') {
            if (entryId) return historyDetailsView.open(entryId);
            if (tab) return selectTab(tab, keepFocus);
            if (resume && openTabs.current.kind) return selectTab(openTabs.current);
        }
        activate();
        if (section === 'tags') {
            if (tagId) void tagsView.openTag(tagId);
            else tagsView.resume();
        } else if (section === 'history') restoreList();
    };
    const searchPlaceholders = {
        title: 'Search titles',
        description: 'Search descriptions',
        user: 'Search users',
        transcript: 'Search transcripts',
    };
    const bindEvents = () => {
        void refreshTagOptions();
        els.historyTagFilter.addEventListener('change', () => {
            state.historyTagId = els.historyTagFilter.value || null;
            state.historyFilterRevision++;
            filters.update();
            invalidateHistoryCache();
            void renderHistory({ force: true });
        });
        jobs.bindEvents();
        transcriptionJobs.bindEvents();
        const unsubscribeJobs = jobs.subscribe((id, record) => {
            for (const indicator of els.historyList.querySelectorAll('[data-ocr-history-id]')) {
                if (indicator.dataset.ocrHistoryId === id) renderOcrIndicator(indicator, record);
            }
        });
        window.addEventListener(
            'pagehide',
            () => {
                unsubscribeJobs();
                jobs.dispose();
                transcriptionJobs.dispose();
            },
            { once: true }
        );
        historyDetailsView.bindEvents();
        accountView.bindEvents();
        const applyHistoryFilters = () => {
            const query = els.historySearchInput.value.trim();
            const searchField = searchFieldChoice.getValue();
            const source = sourceChoice.getValue();
            if (
                query === state.historyQuery &&
                searchField === state.historySearchField &&
                source === state.historySource &&
                !state.historyExactUser
            )
                return;
            state.historyFilterRevision += 1;
            state.historyQuery = query;
            state.historySearchField = searchField;
            state.historySource = source;
            filters.update();
            state.historyExactUser = false;
            state.historyCreatorEntryId = null;
            invalidateHistoryCache();
            void renderHistory({ force: true });
        };
        const applySelectFilters = () => {
            if (historySearchTimer !== null) clearTimeout(historySearchTimer);
            historySearchTimer = null;
            els.historySearchInput.placeholder = t(
                searchPlaceholders[searchFieldChoice.getValue()] || 'Search history'
            );
            applyHistoryFilters();
        };

        els.loadMoreHistoryBtn.addEventListener('click', () => {
            void renderHistory({ append: true });
        });
        els.historySearchInput.addEventListener('input', () => {
            if (historySearchTimer !== null) clearTimeout(historySearchTimer);
            historySearchTimer = setTimeout(() => {
                historySearchTimer = null;
                applyHistoryFilters();
            }, historySearchDelayMs);
        });
        for (const [dropdown, choice] of [
            [els.historySearchFieldDropdown, searchFieldChoice],
            [els.historySourceDropdown, sourceChoice],
        ]) {
            dropdown.addEventListener('oj:select', event => {
                if (event.target !== dropdown || !choice.hasValue(event.detail?.value)) return;
                choice.setValue(event.detail.value);
                applySelectFilters();
            });
        }
        els.clearHistoryBtn.addEventListener('click', async () => {
            if (!api.available || state.historyClearing || state.historyRemoving) return;
            state.historyClearing = true;
            const context = { view: state.historyViewRevision, filter: state.historyFilterRevision };
            let cleared = false;
            try {
                els.clearHistoryBtn.focus({ preventScroll: true });
                updateHistoryMutationControls();
                if (
                    !(await confirmDialog({
                        title: t('Clear history?'),
                        message: t(
                            'Delete all History entries and their saved transcripts, captions, creator subtitles, OCR results and Social Insights, including saved account insights? This cannot be undone. Media files will stay on disk.'
                        ),
                        cancelLabel: t('Cancel'),
                        confirmLabel: t('Clear history'),
                        variant: 'danger',
                    }))
                )
                    return;
                updateHistoryMutationControls();
                setHistoryActionStatus(t('Deleting history...'));
                await api.clearHistory();
                cleared = true;
                historyEntries.clear();
                els.historyList.replaceChildren();
                openTabs.remove();
                if (historySearchTimer !== null) clearTimeout(historySearchTimer);
                historySearchTimer = null;
                els.historySearchInput.value = '';
                searchFieldChoice.setValue('title');
                els.historySearchInput.placeholder = t(searchPlaceholders.title);
                sourceChoice.setValue('');
                state.historyQuery = '';
                state.historySearchField = 'title';
                state.historySource = '';
                filters.update();
                state.historyExactUser = false;
                state.historyCreatorEntryId = null;
                invalidateHistoryCache();
                await renderHistory({ force: true });
                setHistoryActionStatus(t('History deleted. Media files remain on disk.'));
            } catch (err) {
                setHistoryActionStatus(t('Could not delete history: {{value}}', { value: err }), true);
                appendLog(`[history] ${err}`, true);
            } finally {
                state.historyClearing = false;
                updateHistoryMutationControls();
                if (!cleared && canReturnHistoryFocus(context, els.clearHistoryBtn))
                    state.historyRemovalFocus = { ...context, ids: [], opener: els.clearHistoryBtn, clear: true };
                restoreHistoryRemovalFocus();
            }
        });
    };

    const onChanged = () => {
        historyDetailsView.hideContextMenu();
        invalidateHistoryCache();
        void refreshTagOptions();
        tagsView.changed({});
        if (isActive() && state.page === 'list') void renderHistory({ force: true });
    };

    const renderOcrIndicator = (element, record) => {
        const labels = {
            queued: t('OCR pending'),
            running: t('OCR processing'),
            completed: t('OCR completed'),
            failed: t('OCR failed'),
            cancelled: t('OCR cancelled'),
            interrupted: t('OCR interrupted'),
        };
        const label = labels[record?.status];
        element.hidden = !label;
        element.replaceChildren();
        if (!label) return;
        element.title = label;
        const icon = document.createElement('i');
        icon.className = ocrActive(record.status)
            ? 'oj-spinner'
            : record.status === 'completed'
              ? 'fa-solid fa-font'
              : 'fa-solid fa-circle-exclamation';
        icon.setAttribute('aria-hidden', 'true');
        element.append(icon, document.createTextNode(label));
    };
    return Object.freeze({
        updateLanguage() {
            openTabs.updateLanguage();
            tagsView.changed({});
            invalidateHistoryCache();
            updateHistorySourceOptions();
            filters.update();
            els.historySearchInput.placeholder = t(
                searchPlaceholders[searchFieldChoice.getValue()] || 'Search history'
            );
            const allTags = els.historyTagFilter.querySelector('option[value=""]');
            if (allTags) setLabel(allTags, 'All Tags');
        },
        render: renderHistory,
        bindEvents,
        onChanged,
        rememberList,
        selectSection,
        openEntry: entryId => navigate('history', { entryId }),
    });
};
