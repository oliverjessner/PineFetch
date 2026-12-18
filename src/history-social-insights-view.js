import { language as uiLanguage, setLabel, t } from './i18n.js';
import { formatLocalDateTime, formatHistorySource } from './formatters.js';
import { toast } from './vendor/oli-designsystem/index.js';

const labels = {
    views: 'Views',
    likes: 'Likes',
    comments: 'Comments',
    shares: 'Shares',
    saves: 'Saves',
    followers: 'Followers',
    following: 'Following',
    posts: 'Posts',
    subscribers: 'Subscribers',
    score: 'Score',
    stars: 'Stars',
    forks: 'Forks',
    karma: 'Karma',
};
const optionalMetrics = new Set(['score', 'stars', 'forks', 'karma']);
const signedMetrics = new Set(['score', 'karma']);
const metricAvailable = (name, value) => Number.isSafeInteger(value) && (value >= 0 || signedMetrics.has(name));
const reasons = {
    unsupported: 'Not supported',
    not_exposed: 'Not exposed publicly',
    login_required: 'Login required',
    blocked: 'Access blocked',
    extraction_error: 'Could not extract',
    identity_mismatch: 'Video identity could not be verified',
};
const statuses = {
    available: 'Available public metrics',
    partial: 'Some public metrics are unavailable.',
    unavailable: 'No public metrics were exposed.',
    unsupported: 'Social Insights are not supported for this platform or URL.',
    login_required: 'This platform requires a signed-in session. Public metrics are unavailable.',
    blocked: 'The platform blocked this request. Try refreshing later.',
    extraction_error: 'The platform data could not be read. Try refreshing later.',
};

export const createHistorySocialInsightsView = ({ els, api, appendLog, profileMetrics = false }) => {
    const pending = new Map();
    const state = { id: null, request: 0, content: undefined, reading: false, error: '' };
    const render = () => {
        const content = state.content;
        const loading = pending.has(state.id);
        els.historySocialLoadBtn.disabled = !api.available || !state.id || state.reading || loading;
        setLabel(els.historySocialLoadBtn, content ? 'Refresh Social Insights' : 'Load Social Insights');
        els.historySocialLoadBtn.setAttribute('aria-busy', String(loading));
        els.historySocialLoadBtn.classList.toggle('oj-button-loading', loading);
        els.historySocialStatus.classList.toggle('oj-status-error', Boolean(state.error));
        els.historySocialResults.setAttribute('aria-busy', String(state.reading || loading));
        setLabel(
            els.historySocialStatus,
            state.error ||
                (state.reading
                    ? 'Loading saved insights…'
                    : loading
                      ? 'Fetching public metrics…'
                      : content
                        ? statuses[content.data.status] || 'Saved Social Insights'
                        : 'No Social Insights saved. Load them when you need them.')
        );
        els.historySocialMeta.textContent = content
            ? t('Fetched {{value}} · {{second}}', {
                  value: formatLocalDateTime(new Date(content.fetched_at)),
                  second: content.data.platform ? formatHistorySource(content.data.platform) : t('Unknown platform'),
              })
            : '';
        els.historySocialMetrics.replaceChildren();
        if (profileMetrics) {
            els.historySocialUnavailable.hidden = true;
            els.historySocialUnavailableList.replaceChildren();
        }
        if (!content) return;
        const missingReason = name => {
            const reason = content.data.unavailable[name];
            return reason === 'identity_mismatch' && profileMetrics
                ? t('Account identity could not be verified')
                : reasons[reason] || t('Unavailable');
        };
        const entries = Object.entries(labels).filter(
            ([name]) =>
                (!optionalMetrics.has(name) || metricAvailable(name, content.data.metrics[name])) &&
                (!profileMetrics ||
                    ['followers', 'following', 'posts', 'subscribers'].includes(name) ||
                    Number.isSafeInteger(content.data.metrics[name]))
        );
        if (profileMetrics)
            entries.sort(
                ([left], [right]) =>
                    Number(Number.isSafeInteger(content.data.metrics[right])) -
                    Number(Number.isSafeInteger(content.data.metrics[left]))
            );
        let missing = 0;
        for (const [name, label] of entries) {
            const count = content.data.metrics[name];
            const available = metricAvailable(name, count);
            if (profileMetrics && !available) {
                missing += 1;
                const term = document.createElement('dt');
                setLabel(term, label);
                const detail = document.createElement('dd');
                setLabel(detail, missingReason(name));
                els.historySocialUnavailableList.append(term, detail);
                continue;
            }
            const card = document.createElement('div');
            card.className = profileMetrics ? 'oj-card pinefetch-social-metric' : 'pinefetch-social-metric';
            const heading = document.createElement('h3');
            heading.className = 'oj-label';
            setLabel(heading, label);
            const value = document.createElement('p');
            value.className = 'oj-heading-2 oj-mono';
            value.textContent = available ? count.toLocaleString(uiLanguage()) : '—';
            const detailText =
                count === null || count === undefined
                    ? missingReason(name)
                    : content.data.sources[name]?.approximate
                      ? t('Approximate public count')
                      : name === 'score'
                        ? t('Public score')
                        : name === 'karma'
                          ? t('Public karma')
                          : '';
            card.append(heading, value);
            if (detailText) {
                const detail = document.createElement('p');
                detail.className = 'oj-helper';
                setLabel(detail, detailText);
                card.appendChild(detail);
            }
            els.historySocialMetrics.append(card);
        }
        if (profileMetrics) {
            els.historySocialUnavailable.hidden = missing === 0;
            setLabel(els.historySocialUnavailableSummary, '{{value}} {{second}} unavailable', {
                value: missing,
                second: missing === 1 ? t('metric') : t('metrics'),
            });
        }
    };
    const reset = id => {
        state.id = id;
        state.request += 1;
        state.content = undefined;
        state.reading = false;
        state.error = '';
        render();
    };
    const hydrate = (id, content) => {
        // An account page already includes its saved snapshot. Never replace a
        // newer refresh, a pending local read or a failure with that older page.
        if (id !== state.id || state.reading || state.content !== undefined || state.error) return false;
        state.content = content || null;
        render();
        return true;
    };
    const load = async () => {
        if (!state.id || state.reading || state.content !== undefined || !api.available) return;
        const id = state.id;
        const request = ++state.request;
        state.reading = true;
        state.error = '';
        render();
        try {
            const content = await api.getHistorySocialInsights({ id });
            if (id !== state.id || request !== state.request) return;
            state.content = content || null;
        } catch (error) {
            appendLog(`[Social Insights read] ${error}`, true);
            if (id === state.id && request === state.request)
                state.error = t('Saved Social Insights could not be loaded. Reopen this tab to try again.');
        } finally {
            if (id === state.id && request === state.request) {
                state.reading = false;
                render();
            }
        }
    };
    const bindEvents = () => {
        els.historySocialLoadBtn.addEventListener('click', async () => {
            const id = state.id;
            if (!id || els.historySocialLoadBtn.disabled || pending.has(id)) return;
            const request = ++state.request;
            state.error = '';
            const operation = api.loadHistorySocialInsights({ id });
            pending.set(id, operation);
            render();
            try {
                const content = await operation;
                if (id !== state.id || request !== state.request) return;
                state.content = content;
                toast(t('Social Insights saved.'), { type: 'success', dismissLabel: t('Dismiss notification') });
            } catch (error) {
                appendLog(`[Social Insights fetch] ${error}`, true);
                if (id === state.id && request === state.request) {
                    const message = /runtime|reinstall/i.test(String(error))
                        ? t('Social Insights tools are unavailable. Rebuild or reinstall PineFetch.')
                        : /account identity/i.test(String(error))
                          ? t('The account identity could not be verified.')
                          : /verified account|account URL/i.test(String(error))
                            ? t('The platform did not expose a verified account address for this video.')
                            : /profile browsing is unavailable/i.test(String(error))
                              ? t('Account insights are unavailable for this platform.')
                              : /already loading/i.test(String(error))
                                ? t('This account is already loading. Please wait and try again.')
                                : /platform blocked/i.test(String(error))
                                  ? t('The platform blocked this request. Try again later.')
                                  : /requires sign-in/i.test(String(error))
                                    ? t('The platform requires sign-in to expose these metrics.')
                                    : t('Social Insights could not be loaded. Check your connection and try again.');
                    state.error = `${message}${state.content ? t(' Previously saved data is still shown.') : ''}`;
                }
            } finally {
                pending.delete(id);
                if (id === state.id) {
                    // Reopening this entry while its request was pending reads
                    // the committed snapshot, without starting another fetch.
                    if (request !== state.request) {
                        state.request += 1;
                        state.reading = false;
                        state.content = undefined;
                        void load();
                    }
                    render();
                }
            }
        });
    };
    return Object.freeze({ reset, hydrate, load, bindEvents });
};
