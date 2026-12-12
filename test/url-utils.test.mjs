import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
    citationSourceLink,
    detectPlatform,
    extractUrlStartTimestamp,
    isValidHttpUrl,
    normalizeTxtImportUrl,
    normalizeYouTubePlaylistUrl,
    parseTxtImportLinks,
    resolveYouTubeThumbnail,
} from '../src/url-utils.js';

test('citation links replace competing YouTube times and retain source identification parameters', () => {
    const url = new URL(
        citationSourceLink(
            'https://www.youtube.com/watch?v=M7lc1UVf-VE&list=PLabc&index=3&t=90&start=85&start_time=81&time_continue=80&end=82#t=20',
            83.999
        )
    );
    assert.equal(url.searchParams.get('v'), 'M7lc1UVf-VE');
    assert.equal(url.searchParams.get('list'), 'PLabc');
    assert.equal(url.searchParams.get('index'), '3');
    assert.equal(url.searchParams.get('t'), '83s');
    for (const name of ['start', 'start_time', 'time_continue', 'end']) assert.equal(url.searchParams.has(name), false);
    assert.equal(url.hash, '');
});

test('citation time links cover saved YouTube URL variants via public watch/share pages', () => {
    for (const input of [
        'https://youtube.com/watch?v=M7lc1UVf-VE',
        'https://www.youtube.com/watch?v=M7lc1UVf-VE',
        'https://m.youtube.com/watch?v=M7lc1UVf-VE',
        'https://music.youtube.com/watch?v=M7lc1UVf-VE',
        'https://www.youtube.com/shorts/M7lc1UVf-VE',
        'https://www.youtube.com/embed/M7lc1UVf-VE?start=50',
        'https://www.youtube.com/v/M7lc1UVf-VE',
        'https://www.youtube.com/live/M7lc1UVf-VE',
        'https://WWW.YOUTUBE.COM./watch?v=M7lc1UVf-VE',
    ]) {
        assert.equal(citationSourceLink(input, 0), 'https://www.youtube.com/watch?v=M7lc1UVf-VE&t=0s', input);
    }
    assert.equal(
        citationSourceLink('https://youtu.be/M7lc1UVf-VE?si=shared&t=40#30', 1.99),
        'https://youtu.be/M7lc1UVf-VE?si=shared&t=1s'
    );
});

test('citation links retain ordinary source URLs for unsupported platforms and uncertain source times', () => {
    for (const input of [
        'https://www.tiktok.com/@creator/video/123456789?source=share',
        'https://www.instagram.com/p/ABC_123/',
        'https://x.com/creator/status/12345',
        'https://www.youtube.com/playlist?list=PLabc',
        'https://www.youtube.com/@channel',
        'https://www.youtube.com/watch',
        'https://www.youtube.com/embed/videoseries?list=PLabc',
        'https://www.youtube.com/shorts/id/extra',
        'https://www.youtube.com:8443/watch?v=M7lc1UVf-VE',
        'https://www.youtube.com.evil.example/watch?v=M7lc1UVf-VE',
        'https://unverified.youtube.com/watch?v=M7lc1UVf-VE',
        'https://www.youtube.com/watch?v=%3Cbad%3E',
    ]) {
        assert.equal(citationSourceLink(input, 83), input, input);
    }
    const original = 'https://youtu.be/M7lc1UVf-VE?t=80s';
    for (const seconds of [null, undefined, -1, NaN, Infinity, '83'])
        assert.equal(citationSourceLink(original, seconds), original);
});

test('citation source links exclude local paths, private credentials and non-web URL schemes', () => {
    for (const input of [
        '/Users/journalist/video.mp4',
        'C:\\Private\\video.mp4',
        'file:///Users/journalist/video.mp4',
        'blob:https://example.com/temporary-id',
        'asset://localhost/video.mp4',
        'javascript:alert(1)',
        'https://name:secret@example.com/source',
        'https://example.com/with\nnewline',
        '',
        null,
    ])
        assert.equal(citationSourceLink(input, 83), null, String(input));
});

test('YouTube playlist links match the native import boundary and drop video-specific parameters', () => {
    const cases = JSON.parse(readFileSync(new URL('./fixtures/youtube-playlists.json', import.meta.url), 'utf8'));
    for (const [url, id] of cases.valid)
        assert.equal(normalizeYouTubePlaylistUrl(url), `https://www.youtube.com/playlist?list=${id}`, url);
    for (const url of cases.invalid) assert.equal(normalizeYouTubePlaylistUrl(url), null, url);
});

describe('HTTP URL validation and platform boundaries', () => {
    test('accepts HTTP(S) and rejects malformed URLs and other schemes', () => {
        for (const value of ['https://example.com/video', 'http://localhost:2255/path']) {
            assert.equal(isValidHttpUrl(value), true, value);
        }
        for (const value of [
            '',
            null,
            'youtube.com/watch?v=abc',
            '/relative',
            'file:///tmp/video',
            'ftp://example.com',
            'javascript:alert(1)',
        ]) {
            assert.equal(isValidHttpUrl(value), false, String(value));
        }
    });

    test('recognizes supported domains, aliases, subdomains, and a trailing DNS dot', () => {
        for (const [url, expected] of [
            ['https://WWW.YOUTUBE.COM./watch?v=abc123', 'youtube'],
            ['https://youtu.be/abc123', 'youtube'],
            ['https://m.facebook.com/watch', 'facebook'],
            ['https://fb.watch/example', 'facebook'],
            ['https://twitch.tv/channel', 'twitch'],
            ['https://x.com/user/status/123', 'x'],
            ['https://twitter.com/user/status/123', 'x'],
            ['https://redd.it/example', 'reddit'],
            ['https://www.redditmedia.com/example', 'reddit'],
            ['https://vm.tiktok.com/Example', 'tiktok'],
            ['https://instagr.am/p/ABC123', 'instagram'],
        ]) {
            assert.equal(detectPlatform(url), expected, url);
        }
    });

    test('rejects lookalike hosts, URLs whose path contains a domain, and invalid input', () => {
        for (const url of [
            'https://notyoutube.com',
            'https://youtube.com.evil.example',
            'https://example.com/youtube.com',
            'https://tiktok.com.evil.example',
            '',
            'not a URL',
        ]) {
            assert.equal(detectPlatform(url), null, url);
        }
    });
});

describe('start timestamps', () => {
    test('parses numeric, fractional, unit, colon, and fragment timestamps', () => {
        for (const [suffix, expected] of [
            ['?t=90', 90],
            ['?start=1.5', 1.5],
            ['?start_time=1h2m3s', 3723],
            ['?time_continue=1%3A30', 90],
            ['?t=01%3A02%3A03', 3723],
            ['#t=1m30s', 90],
            ['#75', 75],
            ['#1m', 60],
        ]) {
            assert.equal(extractUrlStartTimestamp(`https://example.com/video${suffix}`), expected, suffix);
        }
    });

    test('uses the first valid query timestamp before falling back to the fragment', () => {
        assert.equal(extractUrlStartTimestamp('https://example.com/?t=invalid&start=30#t=60'), 30);
        assert.equal(extractUrlStartTimestamp('https://example.com/?t=0#t=60'), 60);
    });

    test('returns null for zero, negative, malformed, missing, and infinite timestamps', () => {
        for (const suffix of [
            '',
            '?t=',
            '?t=0',
            '?t=-1',
            '?t=Infinity',
            '?t=1mgarbage',
            '?t=1::2',
            '?t=1:2:3:4',
            '?timestamp=30',
            '#t=invalid',
        ]) {
            assert.equal(extractUrlStartTimestamp(`https://example.com/${suffix}`), null, suffix);
        }
        assert.equal(extractUrlStartTimestamp('not a URL'), null);
    });
});

describe('TXT import normalization', () => {
    test('keeps YouTube URLs and timestamps while producing equivalent deduplication keys', () => {
        const first = normalizeTxtImportUrl('  https://youtu.be/abc123?t=1m  ');
        const second = normalizeTxtImportUrl('https://www.youtube.com/watch?v=abc123&start=60');
        assert.deepEqual(first, { url: 'https://youtu.be/abc123?t=1m', key: 'youtube:abc123:60' });
        assert.equal(second.key, first.key);
        assert.equal(normalizeTxtImportUrl('https://youtube.com/shorts/abc123?t=120').key, 'youtube:abc123:120');
        assert.equal(normalizeTxtImportUrl('https://youtube.com/live/abc123').key, 'youtube:abc123:');
    });

    test('normalizes TikTok tracking parameters and supports short links', () => {
        assert.deepEqual(normalizeTxtImportUrl('http://www.tiktok.com/@creator/video/123456789?track=1#fragment'), {
            url: 'https://www.tiktok.com/@creator/video/123456789',
            key: 'tiktok:123456789',
        });
        assert.deepEqual(normalizeTxtImportUrl('https://vm.tiktok.com/Example/?track=1'), {
            url: 'https://vm.tiktok.com/Example/',
            key: 'tiktok-short:Example',
        });
        assert.equal(normalizeTxtImportUrl('https://www.tiktok.com/t/Example/').key, 'tiktok-short:Example');
    });

    test('normalizes Instagram posts, reels, TV routes, and username prefixes', () => {
        for (const route of ['p', 'reel', 'tv']) {
            assert.deepEqual(normalizeTxtImportUrl(`https://instagr.am/creator/${route}/ABC_123/?track=1`), {
                url: `https://www.instagram.com/${route}/ABC_123/`,
                key: 'instagram:ABC_123',
            });
        }
    });

    test('rejects unsupported platforms, missing content IDs, unsafe schemes, and lookalikes', () => {
        for (const url of [
            '',
            null,
            'invalid',
            'ftp://youtube.com/watch?v=abc123',
            'https://youtube.com/watch',
            'https://youtube.com.evil.example/watch?v=abc123',
            'https://tiktok.com/@creator',
            'https://instagram.com/p/a/',
            'https://twitch.tv/channel',
        ]) {
            assert.equal(normalizeTxtImportUrl(url), null, String(url));
        }
    });

    test('handles empty, whitespace-only, comment-only, and invalid-only files', () => {
        for (const input of ['', null, '   ']) {
            assert.deepEqual(parseTxtImportLinks(input), {
                items: [],
                invalidCount: 0,
                duplicateCount: 0,
                ignoredCount: 1,
                isEmpty: true,
            });
        }
        assert.deepEqual(parseTxtImportLinks('# comment\n\n  # another'), {
            items: [],
            invalidCount: 0,
            duplicateCount: 0,
            ignoredCount: 3,
            isEmpty: false,
        });
        assert.deepEqual(parseTxtImportLinks('invalid\nhttps://example.com/video'), {
            items: [],
            invalidCount: 2,
            duplicateCount: 0,
            ignoredCount: 0,
            isEmpty: false,
        });
    });

    test('counts mixed line endings and deduplicates content while retaining distinct YouTube start times', () => {
        const input =
            '# batch\r\n \r\nhttps://youtu.be/abc123?t=60\rhttps://www.youtube.com/watch?v=abc123&start=1m\n' +
            'https://youtube.com/watch?v=abc123&t=120\nhttps://www.tiktok.com/@creator/video/123456789?track=1\n' +
            'http://m.tiktok.com/@other/video/123456789#fragment\nhttps://www.instagram.com/reel/ABC_123/?track=1\n' +
            'https://instagr.am/p/ABC_123/\ninvalid\nhttps://youtube.com.evil.example/watch?v=abc123\nhttps://twitch.tv/name\n';
        const result = parseTxtImportLinks(input);
        assert.deepEqual(
            result.items.map(item => item.key),
            ['youtube:abc123:60', 'youtube:abc123:120', 'tiktok:123456789', 'instagram:ABC_123']
        );
        assert.equal(result.items[0].url, 'https://youtu.be/abc123?t=60');
        assert.equal(result.invalidCount, 3);
        assert.equal(result.duplicateCount, 3);
        assert.equal(result.ignoredCount, 3);
        assert.equal(result.isEmpty, false);
    });
});

test('thumbnail resolution extracts video IDs without accepting lookalike domains', () => {
    for (const url of [
        'https://youtu.be/abc123',
        'https://youtube.com/watch?v=abc123',
        'https://youtube.com/embed/abc123',
    ]) {
        assert.equal(resolveYouTubeThumbnail(url), 'https://i.ytimg.com/vi/abc123/mqdefault.jpg');
    }
    for (const url of ['', 'invalid', 'https://youtube.com/', 'https://youtube.com.evil.example/watch?v=abc123']) {
        assert.equal(resolveYouTubeThumbnail(url), null);
    }
});
