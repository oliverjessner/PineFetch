import { language as uiLanguage, t, setLabel } from './i18n.js';
import { formatHistorySource } from './formatters.js';
import { createHistorySocialInsightsView } from './history-social-insights-view.js';
import { createPlatformIcon } from './platform-icons.js';

export const createHistoryAccountView = ({ els, api, appendLog, openVideo, navigateToHistory, prepareDownload }) => {
    const state = {
        id: null,
        request: 0,
        offset: 0,
        cursor: null,
        reading: false,
        profile: '',
        openingProfile: false,
        remoteOffset: 0,
        remoteMore: false,
        remoteBusy: false,
        discovery: 'idle',
        identityVerified: null,
    };
    const pendingVideos = new Set();
    let rowSequence = 0;
    const socialEls = Object.fromEntries(
        ['LoadBtn', 'Results', 'Status', 'Meta', 'Metrics', 'Unavailable', 'UnavailableSummary', 'UnavailableList'].map(
            key => [`historySocial${key}`, els[`historyAccountSocial${key}`]]
        )
    );
    const status = (element, message = '', error = false) => {
        setLabel(element, message);
        element.hidden = !message;
        element.classList.toggle('oj-status-error', error);
    };
    const setProfile = url => {
        state.profile = url || '';
        els.historyAccountOpenBtn.disabled = !state.profile || !api.available || state.openingProfile;
        els.historyAccountOpenBtn.title =
            state.profile || t('Load Social Insights or browse videos to find this profile.');
        els.historyAccountProfileHint.hidden = Boolean(state.profile);
        if (state.profile) els.historyAccountOpenBtn.removeAttribute('aria-describedby');
        else els.historyAccountOpenBtn.setAttribute('aria-describedby', 'historyAccountProfileHint');
    };
    const social = createHistorySocialInsightsView({
        els: socialEls,
        profileMetrics: true,
        appendLog,
        api: {
            available: api.available,
            getHistorySocialInsights: async ({ id }) => (await api.getHistoryAccount({ id, offset: 0 })).insights,
            loadHistorySocialInsights: async ({ id }) => {
                const snapshot = await api.loadHistoryAccountInsights({ id });
                if (state.id === id) {
                    setProfile(snapshot.profile_url);
                    if (state.identityVerified === false) void loadSaved();
                }
                return snapshot;
            },
        },
    });
    const row = ({ title, filename, type, action, label, activate, url }) => {
        const item = document.createElement('li');
        item.className = 'pinefetch-account-video';
        if (url) item.dataset.url = url;
        const badge = document.createElement('span');
        badge.className = 'oj-badge pinefetch-account-filetype';
        badge.textContent = type;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'pinefetch-account-video-button';
        button.setAttribute('aria-label', `${label}: ${title}`);
        button.disabled = !api.available;
        const content = document.createElement('span');
        content.className = 'pinefetch-account-video-content';
        const heading = document.createElement('strong');
        heading.className = 'oj-truncate pinefetch-account-video-title';
        heading.textContent = title;
        heading.title = title;
        content.append(heading);
        if (filename) {
            const file = document.createElement('span');
            file.className = 'oj-caption oj-truncate pinefetch-account-filename';
            file.id = `history-account-file-${++rowSequence}`;
            button.setAttribute('aria-describedby', file.id);
            file.textContent = filename;
            file.title = filename;
            content.append(file);
        }
        const affordance = document.createElement('span');
        affordance.className = 'pinefetch-account-row-action';
        affordance.setAttribute('aria-hidden', 'true');
        setLabel(affordance, action);
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-arrow-right';
        affordance.append(icon);
        button.append(content, affordance);
        button.addEventListener('click', () => activate(button));
        item.append(badge, button);
        return item;
    };
    const savedRow = entry => {
        const item = row({
            title: entry.title || entry.filename || entry.url,
            filename: entry.filename || '',
            type:
                (entry.filename || entry.output_path || '').match(/\.([a-z0-9]{1,8})$/i)?.[1].toUpperCase() ||
                { video: 'VIDEO', audio: 'AUDIO', transcript: 'TEXT' }[entry.medium] ||
                'FILE',
            action: 'Details',
            label: t('Open video details'),
            activate: button => openVideo(entry.id, button),
        });
        item.dataset.historyId = entry.id;
        return item;
    };
    const loadSaved = async (append = false) => {
        if (!state.id || state.reading || !api.available) return;
        const id = state.id,
            request = state.request;
        state.reading = true;
        els.historyAccountRetryBtn.hidden = true;
        els.historyAccountMoreSavedBtn.disabled = true;
        setLabel(els.historyAccountMoreSavedBtn, 'Loading downloads…');
        els.historyAccountSavedList.setAttribute('aria-busy', 'true');
        status(els.historyAccountStatus, append ? t('Loading more saved downloads…') : t('Loading account…'));
        try {
            const page = await api.getHistoryAccount({
                id,
                ...(append && state.cursor
                    ? { cursor: state.cursor, offset: 0 }
                    : { offset: append ? state.offset : 0 }),
            });
            if (state.id !== id || state.request !== request) return;
            state.identityVerified = page.identity_verified !== false;
            const total = page.saved.total_count.toLocaleString(uiLanguage());
            els.historyAccountTitle.textContent = page.uploader;
            els.historyAccountBreadcrumbCurrent.textContent = page.uploader;
            els.historyAccountBreadcrumbCurrent.title = page.uploader;
            els.historyAccountMeta.textContent = formatHistorySource(page.source);
            const platformIcon = createPlatformIcon(page.source);
            if (platformIcon) els.historyAccountMeta.prepend(platformIcon);
            setLabel(els.historyAccountSummary, '{{value}} saved {{second}}', {
                value: total,
                second: page.saved.total_count === 1 ? t('download') : t('downloads'),
            });
            els.historyAccountSavedCount.textContent = total;
            els.historyAccountSavedCount.setAttribute('aria-label', t('{{value}} saved downloads', { value: total }));
            if (!append) els.historyAccountSavedList.replaceChildren();
            const visibleIds = new Set([...els.historyAccountSavedList.children].map(row => row.dataset.historyId));
            for (const entry of page.saved.entries) {
                if (visibleIds.has(entry.id)) continue;
                visibleIds.add(entry.id);
                els.historyAccountSavedList.append(savedRow(entry));
            }
            state.offset = (append ? state.offset : 0) + page.saved.entries.length;
            state.cursor = page.saved.next_cursor || null;
            els.historyAccountSavedEmpty.hidden = els.historyAccountSavedList.childElementCount > 0;
            els.historyAccountMoreSavedBtn.hidden = !page.saved.has_more;
            if (page.insights?.profile_url) setProfile(page.insights.profile_url);
            status(
                els.historyAccountStatus,
                page.identity_verified === false
                    ? t(
                          'Creator identity is unverified. Only this download is shown; loading the profile may verify a stable platform ID.'
                      )
                    : ''
            );
            if (!append) social.hydrate(id, page.insights);
        } catch (error) {
            appendLog(`[account] ${error}`, true);
            if (state.id === id && state.request === request) {
                status(
                    els.historyAccountStatus,
                    append
                        ? t('More saved downloads could not be loaded. Try again.')
                        : t('The account could not be loaded. Try again or return to History.'),
                    true
                );
                els.historyAccountRetryBtn.hidden = append;
            }
        } finally {
            if (state.id === id && state.request === request) {
                state.reading = false;
                els.historyAccountMoreSavedBtn.disabled = false;
                setLabel(els.historyAccountMoreSavedBtn, 'Load more saved videos');
                els.historyAccountSavedList.setAttribute('aria-busy', 'false');
            }
        }
    };
    const renderDiscovery = () => {
        const busy = state.remoteBusy || pendingVideos.has(state.id);
        if (busy) status(els.historyAccountVideosStatus, t('Loading profile videos…'));
        const populated = els.historyAccountRemoteList.childElementCount > 0;
        for (const button of [els.historyAccountVideosBtn, els.historyAccountMoreVideosBtn]) {
            button.disabled = busy || !state.id || !api.available;
            button.setAttribute('aria-busy', String(busy));
        }
        els.historyAccountVideosBtn.classList.toggle('oj-button-loading', busy);
        setLabel(
            els.historyAccountVideosBtn,
            state.discovery === 'error' ? 'Try again' : state.discovery === 'idle' ? 'Browse videos' : 'Refresh videos'
        );
        setLabel(els.historyAccountMoreVideosBtn, 'Load more videos');
        els.historyAccountMoreVideosBtn.hidden = !state.remoteMore;
        els.historyAccountRemoteList.setAttribute('aria-busy', String(busy));
        els.historyAccountVideosPlaceholder.hidden = populated;
        els.historyAccountVideosHint.hidden = !populated;
        els.historyAccountVideosLoading.hidden = !busy || populated;
        els.historyAccountVideosIcon.className = busy
            ? 'oj-spinner'
            : state.discovery === 'error'
              ? 'fa-solid fa-circle-exclamation'
              : 'fa-solid fa-cloud-arrow-down';
        const messages = busy
            ? ['', t('You can keep reviewing saved downloads while the public profile loads.')]
            : state.discovery === 'error'
              ? [
                    t('Profile videos are unavailable'),
                    t('Try again, or use Open profile to visit the account. Some platforms require sign-in.'),
                ]
              : state.discovery === 'empty'
                ? [
                      t('No public videos found'),
                      t('The profile returned no videos. You can refresh the list or open the profile.'),
                  ]
                : [
                      t('Discover more from this account'),
                      t('Browse public videos, then choose one to prepare a download. Your History stays unchanged.'),
                  ];
        setLabel(els.historyAccountVideosStateTitle, messages[0]);
        els.historyAccountVideosStateTitle.hidden = busy;
        setLabel(els.historyAccountVideosStateDescription, messages[1]);
    };
    const loadVideos = async (append = false) => {
        const id = state.id;
        if (!id || pendingVideos.has(id) || !api.available) return;
        const request = state.request;
        pendingVideos.add(id);
        state.remoteBusy = true;
        renderDiscovery();
        try {
            const page = await api.loadHistoryAccountVideos({ id, offset: append ? state.remoteOffset : 0 });
            if (id !== state.id || request !== state.request) return;
            setProfile(page.profile_url);
            if (state.identityVerified === false) void loadSaved();
            if (!append) els.historyAccountRemoteList.replaceChildren();
            const existing = new Set([...els.historyAccountRemoteList.children].map(item => item.dataset.url));
            for (const entry of page.entries) {
                if (existing.has(entry.url)) continue;
                existing.add(entry.url);
                els.historyAccountRemoteList.append(
                    row({
                        title: entry.title || entry.url,
                        type: 'WEB',
                        action: 'Download',
                        label: t('Prepare download'),
                        url: entry.url,
                        activate: () => prepareDownload(entry.url),
                    })
                );
            }
            state.remoteOffset = page.next_offset;
            state.remoteMore = page.has_more;
            const count = els.historyAccountRemoteList.childElementCount;
            state.discovery = count ? 'loaded' : 'empty';
            status(
                els.historyAccountVideosStatus,
                count
                    ? t(count === 1 ? '{{value}} public video loaded.' : '{{value}} public videos loaded.', {
                          value: count,
                      }) + (page.has_more ? t(' More are available.') : '')
                    : t('No public videos were returned by this profile.')
            );
        } catch (error) {
            appendLog(`[account videos] ${error}`, true);
            if (id === state.id && request === state.request) {
                state.discovery = 'error';
                status(
                    els.historyAccountVideosStatus,
                    t('Profile videos could not be loaded.{{value}}', {
                        value: els.historyAccountRemoteList.childElementCount
                            ? t(' Previously loaded videos are still shown.')
                            : t(' The platform may require sign-in or may not expose its video list.'),
                    }),
                    true
                );
            }
        } finally {
            pendingVideos.delete(id);
            if (state.id === id) {
                state.remoteBusy = false;
                if (request !== state.request) status(els.historyAccountVideosStatus);
                renderDiscovery();
            }
        }
    };
    const open = id => {
        state.id = id;
        state.request += 1;
        state.reading = false;
        state.openingProfile = false;
        state.remoteBusy = false;
        state.offset = 0;
        state.cursor = null;
        state.remoteOffset = 0;
        state.remoteMore = false;
        state.discovery = 'idle';
        setProfile('');
        els.historyAccountOpenBtn.setAttribute('aria-busy', 'false');
        setLabel(els.historyAccountTitle, 'Account');
        setLabel(els.historyAccountBreadcrumbCurrent, 'Account');
        els.historyAccountBreadcrumbCurrent.removeAttribute('title');
        setLabel(els.historyAccountMeta, 'Loading');
        els.historyAccountSummary.textContent = '';
        els.historyAccountSavedCount.textContent = '';
        els.historyAccountSavedList.replaceChildren();
        els.historyAccountRemoteList.replaceChildren();
        els.historyAccountSavedEmpty.hidden = true;
        els.historyAccountMoreSavedBtn.hidden = true;
        els.historyAccountRetryBtn.hidden = true;
        status(els.historyAccountVideosStatus);
        social.reset(id);
        renderDiscovery();
        void loadSaved();
        els.historyAccountTitle.focus({ preventScroll: true });
    };
    const bindEvents = () => {
        social.bindEvents();
        els.historyAccountHistoryBtn.addEventListener('click', navigateToHistory);
        els.historyAccountRetryBtn.addEventListener('click', () => void loadSaved());
        els.historyAccountMoreSavedBtn.addEventListener('click', () => void loadSaved(true));
        els.historyAccountVideosBtn.addEventListener('click', () => void loadVideos());
        els.historyAccountMoreVideosBtn.addEventListener('click', () => void loadVideos(true));
        els.historyAccountOpenBtn.addEventListener('click', async () => {
            if (!state.profile || state.openingProfile) return;
            const request = state.request;
            state.openingProfile = true;
            els.historyAccountOpenBtn.setAttribute('aria-busy', 'true');
            setProfile(state.profile);
            try {
                await api.openExternalUrl({ url: state.profile });
            } catch (error) {
                appendLog(`[account open] ${error}`, true);
                if (request === state.request)
                    status(els.historyAccountStatus, t('The profile could not be opened. Try again.'), true);
            } finally {
                if (request === state.request) {
                    state.openingProfile = false;
                    els.historyAccountOpenBtn.setAttribute('aria-busy', 'false');
                    setProfile(state.profile);
                }
            }
        });
    };
    const leave = () => {
        state.id = null;
        state.request += 1;
        state.reading = false;
        social.reset(null);
    };
    return Object.freeze({ open, bindEvents, leave });
};
