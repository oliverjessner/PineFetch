import { t } from './i18n.js';
import { textTimestamp } from './history-text.js';
import { citationSourceLink } from './url-utils.js';

export { citationSourceLink };

const validTime = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const selectedOffsets = piece => ({
    start: Math.max(0, Math.min(piece.text.length, piece.startOffset ?? 0)),
    end: Math.max(0, Math.min(piece.text.length, piece.endOffset ?? piece.text.length)),
});
const selectedPieces = pieces =>
    pieces.filter(piece => {
        const { start, end } = selectedOffsets(piece);
        return end > start;
    });

// Positions come from the rendered row's DOM range, never a global text search.
// Large plain-text display sections retain their original source offsets so
// their visual boundaries do not introduce punctuation or whitespace.
export const citationExcerpt = pieces => {
    let excerpt = '';
    let previous = null;
    for (const piece of selectedPieces(pieces)) {
        const { start, end } = selectedOffsets(piece);
        if (previous) {
            if (piece.index > previous.index + 1) excerpt += '\n[…]\n';
            else if (!(Number.isFinite(piece.sourceStart) && piece.sourceStart === previous.sourceEnd)) excerpt += '\n';
        }
        excerpt += piece.text.slice(start, end);
        previous = piece;
    }
    return excerpt;
};

const wordBoundary = piece => {
    const { start, end } = selectedOffsets(piece);
    const words = piece.words?.filter(word => word.endOffset > start && word.startOffset < end);
    if (!words?.length || words.some(word => !validTime(word.time))) return null;
    // Whitespace around a word has no independent timestamp. Every selected
    // non-whitespace character must be covered before claiming word precision.
    let covered = start;
    for (const word of words) {
        if (piece.text.slice(covered, Math.max(covered, word.startOffset)).trim()) return null;
        covered = Math.max(covered, word.endOffset);
    }
    if (piece.text.slice(covered, end).trim()) return null;
    return { start: words[0].time, end: words.at(-1).end };
};

// A file timestamp is promoted to original-source time only with an explicitly
// known download offset. A timestamp in a saved URL does not establish one.
export const citationTiming = (pieces, context = {}) => {
    const selected = selectedPieces(pieces);
    if (!selected.length) return null;
    const boundaries = selected.map(wordBoundary);
    const words = boundaries.every(Boolean);
    const first = selected[0];
    const last = selected.at(-1);
    const start = words ? boundaries[0].start : first.time;
    const lastEnd = words ? boundaries.at(-1).end : last.end;
    if (!validTime(start)) return null;
    const end = validTime(lastEnd) && lastEnd >= start ? lastEnd : null;
    const knownOffset = validTime(context.sourceOffsetSeconds);
    const source = context.timeBasis === 'source' || knownOffset;
    const offset = context.timeBasis === 'source' || !knownOffset ? 0 : context.sourceOffsetSeconds * 1000;
    return {
        start: start + offset,
        end: end === null ? null : end + offset,
        precision: words ? 'word' : 'segment',
        basis: source ? 'source' : 'file',
    };
};

const basename = value =>
    String(value || '')
        .split(/[\\/]/)
        .at(-1);
const sourceTitle = context => {
    const title = String(context.title || '');
    return /^(?:\/|[A-Za-z]:[\\/]|file:)/.test(title) ? basename(title) : title || basename(context.filename);
};

export const formatSimpleCitation = (pieces, context = {}) => {
    const excerpt = citationExcerpt(pieces);
    if (!excerpt.trim()) return '';
    const timing = citationTiming(pieces, context);
    const timestamp = timing
        ? textTimestamp(Math.floor(timing.start / 1000) * 1000).slice(0, -4)
        : t('Timestamps unavailable');
    const link = citationSourceLink(context.url);
    return [`“${excerpt}”`, timestamp, link || basename(context.filename)].filter(Boolean).join(' ');
};

export const formatCitation = (pieces, context = {}) => {
    const excerpt = citationExcerpt(pieces);
    if (!excerpt.trim()) return '';
    const timing = citationTiming(pieces, context);
    const link = citationSourceLink(context.url, timing?.basis === 'source' ? timing.start / 1000 : null);
    const lines = [`“${excerpt}”`, ''];
    const title = sourceTitle(context);
    if (title) lines.push(t('Source: {{value}}', { value: title }));
    const filename = basename(context.filename);
    if (!link && filename && filename !== title) lines.push(t('File: {{value}}', { value: filename }));
    if (context.publisher) lines.push(t('Published by: {{value}}', { value: context.publisher }));
    if (timing) {
        const range = `${textTimestamp(timing.start)}${timing.end === null ? '' : `–${textTimestamp(timing.end)}`}`;
        const details = [timing.precision === 'word' && t('word timestamps'), timing.basis === 'file' && t('file time')]
            .filter(Boolean)
            .join('; ');
        lines.push(t('Time: {{value}}{{second}}', { value: range, second: details ? ` (${details})` : '' }));
    } else lines.push(t('Time: Timestamps unavailable'));
    if (link) lines.push(`Link: ${link}`);
    const textSource = [context.textSource, context.language].filter(Boolean).join(', ');
    if (textSource) lines.push(t('Text source: {{value}}', { value: textSource }));
    return lines.join('\n');
};
