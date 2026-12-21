import { language as uiLanguage, t, setLabel } from './i18n.js';
import { createTextPagination } from './text-pagination.js';
import { textSections, sectionMatches, documentMatches } from './large-text.js';
import { searchKey } from './unicode-search.js';
import { trimSearchQuery } from './unicode-search.js';
import { toast } from './vendor/oli-designsystem/index.js';
import { textTimestamp, textMatches, textEntries } from './history-text.js';
import { createCitationMenu } from './transcript-citation-view.js';

export const highlightText = (element, text, query, ranges = textMatches(text, query)) => {
    const fragment = document.createDocumentFragment();
    let position = 0;
    for (const match of ranges) {
        fragment.append(document.createTextNode(text.slice(position, match.start)));
        const mark = document.createElement('mark');
        mark.textContent = text.slice(match.start, match.end);
        fragment.append(mark);
        position = match.end;
    }
    fragment.append(document.createTextNode(text.slice(position)));
    element.replaceChildren(fragment);
};
export const bindTextSearch = (input, search, { delay = 0, invalidate = () => {} } = {}) => {
    let timer;
    const cancel = () => clearTimeout(timer);
    input.addEventListener('input', () => {
        cancel();
        invalidate();
        if (delay) timer = setTimeout(search, delay);
        else search();
    });
    input.addEventListener('keydown', event => {
        if (event.key === 'Escape' && input.value) {
            event.preventDefault();
            input.value = '';
            cancel();
            invalidate();
            search();
        }
    });
    return cancel;
};
export const copyAllText = async ({
    getText,
    isCurrent = () => true,
    status,
    appendLog,
    successMessage = 'All text copied.',
    errorMessage = 'Text could not be copied. Try again.',
}) => {
    try {
        const text = await getText();
        if (!isCurrent() || !text) return false;
        await navigator.clipboard.writeText(text);
        if (!isCurrent()) return false;
        status.textContent = '';
        toast(t(successMessage), { type: 'success', dismissLabel: t('Dismiss notification') });
        return true;
    } catch (error) {
        appendLog?.(`[History copy] ${error}`, true);
        if (isCurrent()) setLabel(status, errorMessage);
        return false;
    }
};
export const createTextEntry = (row, query = '', ranges) => {
    const item = document.createElement('li');
    item.className = 'pinefetch-text-entry';
    if (row.time !== null) item.dataset.timeMs = String(row.time);
    const time = document.createElement('button');
    time.type = 'button';
    time.className = 'oj-button oj-button-ghost oj-button-compact oj-mono pinefetch-text-time';
    time.textContent = row.time === null ? '—' : textTimestamp(row.time);
    time.disabled = row.time === null;
    if (row.time !== null) time.title = textTimestamp(row.time);
    time.setAttribute(
        'aria-label',
        row.time === null ? t('Text without timestamps') : t('Go to {{value}}', { value: textTimestamp(row.time) })
    );
    const text = document.createElement('p');
    text.className = 'oj-text';
    highlightText(text, row.text, query, ranges);
    item.append(time, text);
    return { item, time, text };
};
export const revealTextEntry = (viewport, item) => {
    const view = viewport.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < view.top || row.height > view.height) viewport.scrollTop += row.top - view.top;
    else if (row.bottom > view.bottom) viewport.scrollTop += row.bottom - view.bottom;
};
export const createTextReader = ({ input, copy, status, count, viewport, list, appendLog, onSelect = () => {} }) => {
    let source = '';
    let rows = [];
    let visible = [];
    let selected = null;
    // Hidden panels report zero scrollTop in WebKit. Remember the last visible offset.
    let scrollTop = 0;
    const rememberScroll = () => {
        if (viewport.getClientRects().length) scrollTop = viewport.scrollTop;
    };
    viewport.addEventListener('scroll', rememberScroll, { passive: true });
    let revision = 0;
    const elements = new Map();
    let cachedQuery = null;
    let plain = false;
    let rawMode = false;
    let matches = [];
    let timed = [];
    let contentKey = '';
    const citationMenu = createCitationMenu({
        list,
        viewport,
        getRows: () => rows,
        copySelection: (text, isCurrent) =>
            copyAllText({
                getText: () => text,
                isCurrent,
                status,
                appendLog,
                successMessage: t('Selected text copied.'),
            }),
        copyCitation: (text, isCurrent) =>
            copyAllText({
                getText: () => text,
                isCurrent,
                status,
                appendLog,
                successMessage: t('Citation copied.'),
                errorMessage: t('Citation could not be copied. Try again.'),
            }),
    });
    const pager = createTextPagination(viewport, () => {
        citationMenu.invalidate({ clearSelection: true });
        selected = null;
        render();
    });
    const select = (row, seek = true) => {
        selected = row?.id;
        const selectedVisible = elements.has(selected);
        for (const [id, entry] of elements) {
            entry.item.setAttribute('aria-current', String(id === selected));
            entry.time.setAttribute('aria-pressed', String(id === selected));
            entry.time.tabIndex = id === selected || (!selectedVisible && id === elements.keys().next().value) ? 0 : -1;
        }
        if (row && seek && row.time !== null) onSelect(row.time / 1000);
    };
    const render = () => {
        const query = trimSearchQuery(input.value);
        if (query !== cachedQuery) {
            const key = searchKey(query);
            matches = plain && query ? documentMatches(source, query) : [];
            visible = !query
                ? rows
                : rows.filter(row =>
                      plain
                          ? sectionMatches(row, matches).length > 0
                          : row.search.includes(key) || row.timeSearch.includes(key)
                  );
            cachedQuery = query;
            pager.reset();
        }
        elements.clear();
        const fragment = document.createDocumentFragment();
        for (const row of pager.window(visible)) {
            const entry = createTextEntry(row, query, plain && query ? sectionMatches(row, matches) : undefined);
            entry.item.dataset.textId = row.id;
            elements.set(row.id, entry);
            fragment.append(entry.item);
        }
        list.replaceChildren(fragment);
        list.hidden = !source;
        copy.disabled = !source;
        copy.setAttribute('aria-busy', 'false');
        input.disabled = !source;
        count.textContent = source
            ? query
                ? `${visible.length.toLocaleString(uiLanguage())} ${visible.length === 1 ? t('entry') : t('entries')} ${t('found')}`
                : `${rows.length.toLocaleString(uiLanguage())} ${rows.length === 1 ? t('entry') : t('entries')}`
            : '';
        if (source && !visible.length) {
            const empty = document.createElement('li');
            empty.className = 'oj-helper';
            setLabel(empty, 'No text matches your search.');
            list.append(empty);
        }
        if (!visible.some(row => row.id === selected)) selected = null;
        select(
            rows.find(row => row.id === selected),
            false
        );
    };
    bindTextSearch(
        input,
        () => {
            viewport.scrollTop = 0;
            render();
        },
        { invalidate: () => citationMenu.invalidate({ clearSelection: true }) }
    );
    copy.addEventListener('click', async () => {
        if (!source || copy.disabled) return;
        const request = revision;
        copy.disabled = true;
        copy.setAttribute('aria-busy', 'true');
        await copyAllText({ getText: () => source, isCurrent: () => request === revision, status, appendLog });
        if (request === revision) {
            copy.disabled = !source;
            copy.setAttribute('aria-busy', 'false');
        }
    });
    list.addEventListener('click', event => {
        // Text is selectable; seeking belongs to the explicit time control.
        if (!event.target.closest('.pinefetch-text-time')) return;
        const id = event.target.closest('[data-text-id]')?.dataset.textId;
        const row = visible.find(row => row.id === id);
        if (!row) return;
        select(row);
        if (row.time !== null) elements.get(row.id).time.focus({ preventScroll: true });
    });
    viewport.addEventListener('keydown', event => {
        if (
            !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            citationMenu.isLocked() ||
            !visible.length
        )
            return;
        event.preventDefault();
        const found = visible.findIndex(row => row.id === selected);
        const current = found >= pager.start && found < pager.start + pager.size ? found : -1;
        const index =
            event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? visible.length - 1
                  : current < 0
                    ? pager.start
                    : Math.max(0, Math.min(visible.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)));
        const row = visible[index];
        if (pager.show(index)) {
            render();
            viewport.scrollTop = 0;
        }
        select(row);
        const entry = elements.get(row.id);
        (row.time === null ? viewport : entry.time).focus({ preventScroll: true });
        revealTextEntry(viewport, entry.item);
    });
    return Object.freeze({
        set: (text, { raw = false, segments = [], citation = null } = {}) => {
            const nextKey = JSON.stringify({ segments, citation });
            if (source === (text || '') && rawMode === raw && contentKey === nextKey) return;
            contentKey = nextKey;
            citationMenu.setContext(citation);
            rawMode = raw;
            revision++;
            source = text || '';
            rows = raw
                ? []
                : segments.length
                  ? segments.map((segment, index) => ({
                        id: `segment-${segment.id ?? index}`,
                        text: segment.text,
                        words: segment.words,
                        time: Number.isFinite(segment.start_ms) && segment.start_ms >= 0 ? segment.start_ms : null,
                        end:
                            Number.isFinite(segment.end_ms) && segment.end_ms >= segment.start_ms
                                ? segment.end_ms
                                : null,
                    }))
                  : textEntries(source);
            plain = raw || (rows.length === 1 && rows[0].time === null && source.length > 8192);
            if (plain)
                rows = source
                    ? textSections(source).map(row => ({
                          ...row,
                          sourceStart: row.sourceStart ?? 0,
                          sourceEnd: row.sourceEnd ?? source.length,
                      }))
                    : [];
            rows = rows.map((row, index) => ({
                ...row,
                index,
                search: searchKey(row.text),
                timeSearch: row.time === null ? '' : textTimestamp(row.time),
            }));
            const firstAtTime = new Map();
            for (const row of rows) if (row.time !== null && !firstAtTime.has(row.time)) firstAtTime.set(row.time, row);
            timed = [...firstAtTime.values()].sort((a, b) => a.time - b.time);
            cachedQuery = null;
            selected = null;
            render();
        },
        position: () => {
            rememberScroll();
            return { query: input.value, start: pager.start, scrollTop, selected };
        },
        restore: position => {
            input.value = position.query;
            selected = position.selected;
            render();
            if (pager.show(position.start)) render();
            scrollTop = position.scrollTop;
            viewport.scrollTop = scrollTop;
        },
        reveal: ({ query, offset = 0 }) => {
            citationMenu.invalidate({ clearSelection: true });
            input.value = query;
            render();
            const row = visible.find(
                row => offset >= (row.sourceStart ?? 0) && offset < (row.sourceEnd ?? source.length)
            );
            const index = visible.indexOf(row);
            if (!row) return;
            if (pager.show(index)) render();
            select(row, false);
            const entry = elements.get(row.id);
            const ranges = plain ? sectionMatches(row, matches) : textMatches(row.text, query);
            const local = offset - (row.sourceStart ?? 0);
            const matchIndex = Math.max(
                0,
                ranges.findIndex(range => local >= range.start && local < range.end)
            );
            const target = entry.text.querySelectorAll('mark')[matchIndex] || entry.item;
            target.tabIndex = -1;
            target.focus({ preventScroll: true });
            revealTextEntry(viewport, target);
            target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        },
        reset: () => {
            citationMenu.setContext(null);
            revision++;
            contentKey = '';
            source = '';
            cachedQuery = null;
            timed = [];
            rows = [];
            selected = null;
            scrollTop = 0;
            viewport.scrollTop = 0;
            input.value = '';
            status.textContent = '';
            render();
        },
        sync: seconds => {
            if (citationMenu.isLocked()) return;
            let low = 0;
            let high = timed.length;
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (timed[middle].time <= seconds * 1000) low = middle + 1;
                else high = middle;
            }
            const row = timed[low - 1];
            if (row?.id === selected) return;
            const index = visible.findIndex(entry => entry.id === row?.id);
            if (!viewport.matches(':focus-within') && pager.show(index)) render();
            select(row, false);
            const entry = elements.get(row?.id);
            if (entry && !viewport.matches(':focus-within')) revealTextEntry(viewport, entry.item);
        },
        deactivate: () => {
            citationMenu.invalidate({ clearSelection: true });
            revision++;
            copy.disabled = !source;
            copy.setAttribute('aria-busy', 'false');
        },
    });
};
