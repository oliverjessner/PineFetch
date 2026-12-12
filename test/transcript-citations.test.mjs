import assert from 'node:assert/strict';
import { test } from 'node:test';
import { citationExcerpt, citationTiming, formatCitation, formatSimpleCitation } from '../src/transcript-citations.js';

const piece = (overrides = {}) => ({
    id: 'text-0',
    index: 0,
    text: 'Grüße 🌲, O\u0308sterreich!',
    time: 0,
    end: 2500,
    ...overrides,
});
const source = {
    title: 'A conversation',
    publisher: 'Publishing channel',
    url: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
    textSource: 'Automatically generated transcript (Whisper)',
    language: 'de',
    timeBasis: 'source',
};

test('citation selections use row positions and retain partial words, punctuation and Unicode verbatim', () => {
    const first = piece();
    const repeated = piece({ id: 'text-4', index: 4, time: 83000, end: 91000, startOffset: 6, endOffset: 10 });
    assert.equal(citationExcerpt([repeated]), '🌲, ');
    assert.deepEqual(citationTiming([repeated], source), {
        start: 83000,
        end: 91000,
        precision: 'segment',
        basis: 'source',
    });
    assert.equal(citationExcerpt([first]), first.text);
    assert.equal(citationExcerpt([piece({ startOffset: 10, endOffset: 13 })]), 'O\u0308s');
    assert.equal(citationExcerpt([piece({ startOffset: 2, endOffset: 4 })]), 'üß');
});

test('multi-segment citations mark omitted original segments from search filtering', () => {
    const first = piece({ startOffset: 6 });
    const second = piece({ id: 'text-1', index: 1, text: 'Second sentence.', endOffset: 6 });
    assert.equal(citationExcerpt([first, second]), '🌲, O\u0308sterreich!\nSecond');
    assert.equal(citationExcerpt([first, { ...second, index: 3 }]), '🌲, O\u0308sterreich!\n[…]\nSecond');
});

test('plain-text display boundaries do not change the selected text or CRLF', () => {
    const first = piece({ text: 'First\r\n', sourceStart: 0, sourceEnd: 7, time: null, end: null });
    const second = piece({ index: 1, text: '  second 🌲.', sourceStart: 7, sourceEnd: 19, time: null, end: null });
    assert.equal(citationExcerpt([first, second]), 'First\r\n  second 🌲.');
    assert.equal(formatCitation([piece({ text: '   ', time: null })]), '');
    assert.equal(formatCitation([]), '');
});

test('zero, hours, start-only and missing times never become guessed timestamps', () => {
    assert.match(formatCitation([piece()], source), /Time: 00:00:00\.000–00:00:02\.500 \(segment timestamps\)/);
    assert.match(
        formatCitation([piece({ time: 3723456, end: null })], source),
        /Time: 01:02:03\.456 \(segment timestamps\)/
    );
    assert.match(formatCitation([piece({ end: null })], source), /Time: 00:00:00\.000 \(segment timestamps\)/);
    assert.match(formatCitation([piece({ time: null, end: null })], source), /Time: Timestamps unavailable/);
    assert.match(formatCitation([piece({ time: null, end: 4500 })], source), /Time: Timestamps unavailable/);
    for (const time of [undefined, NaN, Infinity, -1]) assert.equal(citationTiming([piece({ time })], source), null);
    const result = formatCitation([piece(), piece({ index: 1, time: 5000, end: null })], source);
    assert.match(result, /Time: 00:00:00\.000 \(segment timestamps\)/);
    assert.doesNotMatch(result, /00:00:05/);
});

test('uses available word boundaries only when they cover the actual selected characters', () => {
    const row = piece({
        text: 'First repeated word.',
        time: 10000,
        end: 15000,
        startOffset: 8,
        endOffset: 12,
        words: [
            { startOffset: 0, endOffset: 5, time: 10100, end: 10500 },
            { startOffset: 6, endOffset: 14, time: 11250, end: 12100 },
            { startOffset: 15, endOffset: 20, time: 13000, end: 14000 },
        ],
    });
    assert.equal(citationExcerpt([row]), 'peat');
    assert.deepEqual(citationTiming([row], source), {
        start: 11250,
        end: 12100,
        precision: 'word',
        basis: 'source',
    });
    assert.match(formatCitation([row], source), /word timestamps/);
    assert.equal(
        citationTiming([{ ...row, startOffset: 0, endOffset: 20, words: row.words.slice(1) }], source).precision,
        'segment'
    );
    assert.equal(citationTiming([{ ...row, words: [{ ...row.words[1], end: null }] }], source).end, null);
});

test('source subtitles keep original time and file transcripts add a known offset exactly once', () => {
    const selection = [piece({ time: 3250, end: 7000 })];
    const transcript = { ...source, timeBasis: 'file', sourceOffsetSeconds: 80 };
    assert.match(formatCitation(selection, transcript), /Time: 00:01:23\.250–00:01:27\.000/);
    assert.match(formatCitation(selection, transcript), /&t=83s/);
    assert.match(
        formatCitation(selection, { ...transcript, timeBasis: 'source' }),
        /Time: 00:00:03\.250–00:00:07\.000/
    );
    assert.match(formatCitation(selection, { ...transcript, timeBasis: 'source' }), /&t=3s/);
    assert.match(formatCitation(selection, { ...transcript, sourceOffsetSeconds: 0 }), /&t=3s/);
});

test('URL timestamps cannot establish the file-to-source offset', () => {
    const url = `${source.url}&t=80s`;
    for (const sourceOffsetSeconds of [null, undefined, -1, NaN, Infinity, '80']) {
        const text = formatCitation([piece({ time: 3250, end: null })], {
            ...source,
            url,
            timeBasis: 'file',
            sourceOffsetSeconds,
        });
        assert.match(text, /Time: 00:00:03\.250 \(segment timestamps; file time\)/);
        assert.ok(text.includes(`Link: ${url}`));
        assert.doesNotMatch(text, /t=83s/);
    }
});

test('local files remain citable without invented public links or absolute file paths', () => {
    const text = formatCitation([piece({ time: null, end: null })], {
        filename: '/Users/journalist/Private folder/interview.wav',
        url: 'file:///Users/journalist/Private%20folder/interview.wav',
        textSource: 'Automatically generated transcript (Whisper)',
        language: 'de',
    });
    assert.equal(
        text,
        '“Grüße 🌲, O\u0308sterreich!”\n\nSource: interview.wav\nTime: Timestamps unavailable\nText source: Automatically generated transcript (Whisper), de'
    );
    assert.doesNotMatch(text, /Users|Link:|Published by:/);
    assert.match(formatCitation([piece()], { title: 'C:\\private\\clip.wav' }), /Source: clip.wav/);
    assert.match(formatCitation([piece()], { title: '/private/clip.wav' }), /Source: clip.wav/);
    assert.match(formatCitation([piece()], { filename: 'clip.wav' }), /Source: clip.wav/);
    const titledLocal = formatCitation([piece()], {
        title: 'Interview with a researcher',
        filename: '/private/recordings/interview.wav',
        timeBasis: 'file',
    });
    assert.match(titledLocal, /Source: Interview with a researcher\nFile: interview.wav/);
    assert.doesNotMatch(titledLocal, /private|recordings|Link:/);
});

test('complete plaintext always contains the selected wording and available source metadata', () => {
    assert.equal(
        formatCitation([piece({ time: 83250, end: 91000 })], source),
        '“Grüße 🌲, O\u0308sterreich!”\n\nSource: A conversation\nPublished by: Publishing channel\nTime: 00:01:23.250–00:01:31.000 (segment timestamps)\nLink: https://www.youtube.com/watch?v=M7lc1UVf-VE&t=83s\nText source: Automatically generated transcript (Whisper), de'
    );
});

test('simple citations contain only the exact quote, whole-second start and original source link', () => {
    const url = 'https://www.youtube.com/watch?v=aEQ90SjYOlo';
    assert.equal(
        formatSimpleCitation([piece({ text: 'even', time: 5999, end: 8000 })], { ...source, url }),
        `“even” 00:00:05 ${url}`
    );
    assert.equal(formatSimpleCitation([piece()], source), `“${piece().text}” 00:00:00 ${source.url}`);
    assert.equal(
        formatSimpleCitation([piece({ time: 3723999, end: null, startOffset: 6, endOffset: 10 })], source),
        `“🌲, ” 01:02:03 ${source.url}`
    );
    const existing = `${url}&list=playlist&t=999s`;
    assert.equal(
        formatSimpleCitation([piece({ text: 'even', time: 5999 })], { ...source, url: existing }),
        `“even” 00:00:05 ${existing}`
    );
});

test('simple citations share selection gaps and apply only established source offsets', () => {
    const pieces = [piece({ text: 'First', time: 3250 }), piece({ text: 'Second', index: 2 })];
    const context = { ...source, timeBasis: 'file', sourceOffsetSeconds: 80 };
    assert.equal(formatSimpleCitation(pieces, context), `“First\n[…]\nSecond” 00:01:23 ${source.url}`);
    assert.equal(
        formatSimpleCitation(pieces, { ...context, timeBasis: 'source' }),
        `“First\n[…]\nSecond” 00:00:03 ${source.url}`
    );
    assert.equal(
        formatSimpleCitation(pieces, { ...context, sourceOffsetSeconds: null }),
        `“First\n[…]\nSecond” 00:00:03 ${source.url}`
    );
});

test('simple citations report missing times and retain local filenames without exposing paths', () => {
    assert.equal(
        formatSimpleCitation([piece({ text: 'Local words', time: null, end: null })], {
            filename: '/private/interviews/interview.wav',
            url: 'file:///private/interviews/interview.wav',
        }),
        '“Local words” Timestamps unavailable interview.wav'
    );
    assert.equal(formatSimpleCitation([piece({ text: 'even', time: 5999 })]), '“even” 00:00:05');
    assert.equal(formatSimpleCitation([]), '');
    assert.equal(formatSimpleCitation([piece({ text: ' ' })]), '');
});
