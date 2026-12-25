import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';
import { captureBrowserFailure } from '../scripts/browser-failure.mjs';

// Exercise the real Subtitles/Transcript views using only synthetic local data.
// Clipboard writes are intercepted; no user history, network or AI is consulted.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const preview = await readFile(new URL('./fixtures/history-preview.mp4', import.meta.url));
const videos = [
    {
        title: 'Citation fixture',
        url: 'https://youtu.be/dQw4w9WgXcQ?si=fixture&t=999s',
        uploader: 'Publishing account',
    },
    { title: 'Other source', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', uploader: 'Other account' },
    { title: 'Local interview', url: '', uploader: null },
].map(video => ({ ...video, duration: 8, thumbnail: null }));

const installCitationsFixture = () => {
    const invoke = globalThis.__TAURI__.core.invoke;
    const segments = [
        { id: 'segment-0', start_ms: 0, end_ms: 800, text: 'Repeat 🌲 café — “quoted”.' },
        { id: 'segment-1', start_ms: 1200, end_ms: 2000, text: 'A middle passage.' },
        { id: 'segment-2', start_ms: 2400, end_ms: 3100, text: 'Repeat 🌲 café — “quoted”.' },
        ...Array.from({ length: 205 }, (_, index) => ({
            id: `segment-${index + 3}`,
            start_ms: 4000 + index * 10,
            end_ms: 4010 + index * 10,
            text: `Later passage ${index}.`,
        })),
    ];
    const stamp = ms => {
        const seconds = ms / 1000;
        return `00:01:${String(Math.floor(1 + seconds)).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
    };
    const tracks = ['en', 'de'].map(language => ({
        path: `/synthetic/private/citation.${language}.vtt`,
        language,
        format: 'vtt',
        file_available: true,
        source_start_seconds: 61,
        text:
            'WEBVTT\n\n' +
            segments.map(row => `${stamp(row.start_ms)} --> ${stamp(row.end_ms)}\n${row.text}`).join('\n\n'),
    }));
    const ui = { calls: [], copied: '', writes: 0, failCopy: false, holdCopy: false, releaseCopy: null };
    globalThis.__citationUi = ui;
    Object.defineProperty(globalThis.navigator, 'clipboard', {
        value: {
            writeText: async text => {
                ui.writes++;
                if (ui.holdCopy) {
                    ui.holdCopy = false;
                    await new Promise(resolve => {
                        ui.releaseCopy = resolve;
                    });
                    ui.releaseCopy = null;
                }
                if (ui.failCopy) {
                    ui.failCopy = false;
                    throw new Error('Synthetic clipboard failure');
                }
                ui.copied = text;
            },
        },
    });
    globalThis.__TAURI__.core.convertFileSrc = path => path;
    globalThis.__TAURI__.core.invoke = async (command, args = {}) => {
        ui.calls.push({ command, args: structuredClone(args) });
        if (command === 'get_history_details') {
            const details = await invoke(command, args);
            return {
                ...details,
                entry:
                    args.id === 'history-3'
                        ? {
                              ...details.entry,
                              source: 'local',
                              provenance: 'external_local',
                              output_path: '/private/interviews/local-interview.mp4',
                              filename: 'local-interview.mp4',
                          }
                        : details.entry,
                transcript: { language: 'en', transcription_type: 'text', file_available: true },
                subtitles:
                    args.id === 'history-1'
                        ? tracks.map(({ path, language, format, file_available, source_start_seconds }) => ({
                              path,
                              language,
                              format,
                              file_available,
                              source_start_seconds,
                          }))
                        : [],
                captions: [],
            };
        }
        if (command === 'get_history_transcript')
            return {
                text:
                    args.id === 'history-3'
                        ? 'An untimed local interview 🌲.'
                        : segments.map(row => row.text).join(' '),
                segments: args.id === 'history-3' ? [] : segments,
                source_start_seconds: args.id === 'history-1' ? 61 : null,
                language: 'en',
                transcription_type: 'text',
                file_available: true,
            };
        if (command === 'get_history_subtitle') return tracks.find(track => track.path === args.path) || null;
        if (command === 'get_history_media') return { path: '/__citation-preview.mp4', lease_id: null };
        return invoke(command, args);
    };
};

// Match paragraph positions rather than globally searching repeated wording.
const selectText = async (page, listId, fromRow, start, toRow, end) =>
    page.evaluate(
        ({ listId, fromRow, start, toRow, end }) => {
            const paragraphs = globalThis.document.querySelectorAll(`#${listId} .pinefetch-text-entry > .oj-text`);
            const point = (paragraph, offset) => {
                const walker = globalThis.document.createTreeWalker(paragraph, globalThis.NodeFilter.SHOW_TEXT);
                let node;
                let remaining = offset;
                while ((node = walker.nextNode())) {
                    if (remaining <= node.data.length) return [node, remaining];
                    remaining -= node.data.length;
                }
                throw new Error(`Text offset ${offset} is outside paragraph`);
            };
            const range = globalThis.document.createRange();
            range.setStart(...point(paragraphs[fromRow], start));
            range.setEnd(...point(paragraphs[toRow], end));
            const selection = globalThis.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            const rect = range.getClientRects()[0];
            return {
                text: selection.toString(),
                x: rect.left + Math.min(4, rect.width / 2),
                y: rect.top + rect.height / 2,
            };
        },
        { listId, fromRow, start, toRow, end }
    );

const server = createDevServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
try {
    for (const engine of [chromium, webkit]) {
        const browser = await engine.launch();
        try {
            for (const colorScheme of ['light', 'dark']) {
                const context = await browser.newContext({
                    viewport: { width: 1400, height: 1100 },
                    reducedMotion: 'reduce',
                    colorScheme,
                });
                await context.route('**/*', route => {
                    const url = new URL(route.request().url());
                    if (url.origin === origin) {
                        if (url.pathname === '/__citation-preview.mp4')
                            return route.fulfill({ contentType: 'video/mp4', body: preview });
                        return route.continue();
                    }
                    if (url.href === 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest')
                        return route.fulfill({ json: { tag_name: 'fixture' } });
                    return route.abort('blockedbyclient');
                });
                await context.addInitScript({
                    content: `(${installScreenshotBridge.toString()})(${JSON.stringify({ videos, version })}); (${installCitationsFixture.toString()})();`,
                });
                const page = await context.newPage();
                const errors = [];
                page.on('pageerror', error => errors.push(error.message));
                const menu = page.locator('[data-citation-menu]:visible');
                const copied = () => page.evaluate(() => globalThis.__citationUi.copied);
                const clearCopy = () =>
                    page.evaluate(() => {
                        globalThis.__citationUi.copied = '';
                    });
                const open = async (id, tab = 'Transcript') => {
                    await page.locator('#viewHistoryBtn').click();
                    await page.locator(`[data-history-id="${id}"] .pinefetch-history-open-btn`).click();
                    await page.locator(`#history${tab === 'Transcript' ? 'Transcript' : 'Subtitles'}Tab`).click();
                    const prefix = tab === 'Transcript' ? 'historyTranscript' : 'historySubtitle';
                    await page.locator(`#${prefix}Text .oj-text`).first().waitFor();
                    await page.waitForFunction(
                        id => globalThis.document.getElementById(id).readyState >= 2,
                        `${prefix}Video`
                    );
                    return prefix;
                };
                const rightClickSelection = async selection => {
                    await page.mouse.click(selection.x, selection.y, { button: 'right' });
                    await menu.waitFor();
                    assert.equal(await menu.getAttribute('role'), 'menu');
                };
                const copySelection = async (selection, action = 'Copy as citation') => {
                    await clearCopy();
                    await rightClickSelection(selection);
                    await menu.getByRole('menuitem', { name: action, exact: true }).click();
                    await page.waitForFunction(() => globalThis.__citationUi.copied.length > 0);
                    return copied();
                };

                await page.goto(origin);
                await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
                for (const tab of ['Transcript', 'Subtitles']) {
                    const prefix = await open('history-1', tab);
                    const listId = `${prefix}Text`;
                    const paragraphs = page.locator(`#${listId} .pinefetch-text-entry > .oj-text`);
                    const first = await paragraphs.nth(0).textContent();
                    assert.equal(first, 'Repeat 🌲 café — “quoted”.');

                    // Exact partial Unicode wording, including a highlight's nested DOM.
                    await page.locator(`#${prefix}SearchInput`).fill('café');
                    await page.locator(`#${listId} mark`).first().waitFor();
                    const partial = await copySelection(await selectText(page, listId, 1, 7, 1, first.length - 1));
                    assert(partial.startsWith('“🌲 café — “quoted””') || partial.startsWith('„🌲 café — “quoted””'));
                    assert.match(partial, /Citation fixture/);
                    assert.match(partial, /Publishing account/);
                    assert.match(partial, /00:01:03[.,]400/); // Repeated second occurrence, never the first.
                    assert.match(partial, /^Time: 00:01:03\.400–00:01:04\.100$/m);
                    assert.doesNotMatch(partial, /segment time(?:stamps|s)/i);
                    assert.match(partial, /(?:[?&])t=63s/);
                    assert.doesNotMatch(partial, /999|Go to|segment-2|synthetic\/private/);
                    assert.match(partial, tab === 'Transcript' ? /automatically generated transcript/i : /subtitles/i);
                    assert.match(partial, /en|English/);

                    const simple = await copySelection(
                        await selectText(page, listId, 1, 7, 1, first.length - 1),
                        'Copy as simple citation'
                    );
                    assert.equal(simple, `“${first.slice(7, -1)}” 00:01:03 ${videos[0].url}`);
                    assert.doesNotMatch(simple, /\d{2}:\d{2}:\d{2}[.,]\d|Source:|Published by:|Text source:/);

                    // The native-style ordinary copy action keeps exact selection.
                    const ordinary = await selectText(page, listId, 0, 7, 0, first.length - 1);
                    await clearCopy();
                    await rightClickSelection(ordinary);
                    await page.screenshot({ path: `/tmp/pinefetch-citations-${engine.name()}-${colorScheme}.png` });
                    await page.keyboard.press('End');
                    const normalCopy = menu.getByRole('menuitem', { name: 'Copy', exact: true });
                    assert.equal(
                        await normalCopy.evaluate(element => element === globalThis.document.activeElement),
                        true
                    );
                    await page.keyboard.press('Enter');
                    await page.waitForFunction(() => globalThis.__citationUi.copied.length > 0);
                    assert.equal(await copied(), ordinary.text);

                    // Success is reported only after the clipboard write resolves.
                    await page.evaluate(() => {
                        globalThis.__citationUi.holdCopy = true;
                        globalThis.__citationUi.copied = '';
                        globalThis.document.querySelectorAll('.oj-toast').forEach(element => element.remove());
                    });
                    await rightClickSelection(await selectText(page, listId, 0, 7, 0, first.length));
                    await menu.getByRole('menuitem', { name: 'Copy as citation', exact: true }).click();
                    await page.waitForFunction(() => Boolean(globalThis.__citationUi.releaseCopy));
                    assert.equal(await copied(), '');
                    assert.equal(
                        await page
                            .locator('.oj-toast')
                            .filter({ hasText: /citation copied/i })
                            .count(),
                        0
                    );
                    await page.evaluate(() => globalThis.__citationUi.releaseCopy());
                    await page.waitForFunction(() => globalThis.__citationUi.copied.length > 0);
                    assert(
                        await page
                            .locator('.oj-toast')
                            .filter({ hasText: /citation copied/i })
                            .count()
                    );

                    // Filtered original rows 0 and 2 explicitly expose their omitted middle.
                    const filtered = await copySelection(await selectText(page, listId, 0, 0, 1, first.length));
                    assert(filtered.includes(`${first}\n[…]\n${first}`));
                    assert.doesNotMatch(filtered, /middle passage/);
                    const simpleFiltered = await copySelection(
                        await selectText(page, listId, 0, 0, 1, first.length),
                        'Copy as simple citation'
                    );
                    assert.equal(simpleFiltered, `“${first}\n[…]\n${first}” 00:01:01 ${videos[0].url}`);

                    await page.locator(`#${prefix}SearchInput`).fill('');
                    await page.waitForFunction(
                        id => globalThis.document.querySelectorAll(`#${id} .oj-text`).length > 2,
                        listId
                    );
                    const adjacent = await copySelection(await selectText(page, listId, 0, 7, 1, 8));
                    assert(adjacent.includes('🌲 café — “quoted”.\nA middle'));
                    assert.doesNotMatch(adjacent, /\[…\]/);
                    assert.match(adjacent, /00:01:01[.,]000.*00:01:03[.,]000/);
                    assert.match(adjacent, /(?:[?&])t=61s/); // One source offset; subtitle times are already original.
                    const simpleAdjacent = await copySelection(
                        await selectText(page, listId, 0, 7, 1, 8),
                        'Copy as simple citation'
                    );
                    assert.equal(simpleAdjacent, `“🌲 café — “quoted”.\nA middle” 00:01:01 ${videos[0].url}`);

                    // Playback cannot page/scroll away from a selection or an open menu.
                    const selection = await selectText(page, listId, 0, 7, 0, first.length);
                    await rightClickSelection(selection);
                    const before = await page.locator(`#${prefix}ListViewport`).evaluate(element => element.scrollTop);
                    await page.locator(`#${prefix}Video`).evaluate(video => {
                        // Drive a later playback notification without introducing
                        // an unrelated native decoder seek into the range test.
                        Object.defineProperty(video, 'currentTime', { value: 6.03, configurable: true });
                        video.dispatchEvent(new Event('timeupdate'));
                        delete video.currentTime;
                    });
                    assert.equal(await menu.isVisible(), true);
                    assert.equal(await page.evaluate(() => globalThis.getSelection().toString()), selection.text);
                    assert.equal(await paragraphs.first().textContent(), first);
                    assert.equal(
                        await page.locator(`#${prefix}ListViewport`).evaluate(element => element.scrollTop),
                        before
                    );
                    await page.keyboard.press('Escape');
                    await menu.waitFor({ state: 'hidden' });
                    assert.equal(await page.evaluate(() => globalThis.getSelection().toString()), selection.text);
                    await page.locator(`#${prefix}Video`).evaluate(video => {
                        Object.defineProperty(video, 'currentTime', { value: 6.03, configurable: true });
                        video.dispatchEvent(new Event('timeupdate'));
                        delete video.currentTime;
                    });
                    assert.equal(await page.evaluate(() => globalThis.getSelection().toString()), selection.text);
                    assert.equal(await paragraphs.first().textContent(), first);
                    assert.equal(
                        await page.locator(`#${prefix}ListViewport`).evaluate(element => element.scrollTop),
                        before
                    );

                    // Timestamp actions retain keyboard access and Escape returns focus.
                    await page.evaluate(() => globalThis.getSelection().removeAllRanges());
                    const timestamp = page.locator(`#${listId} .pinefetch-text-time`).first();
                    await timestamp.focus();
                    await timestamp.press('Shift+F10');
                    await menu.waitFor();
                    const segmentAction = menu.getByRole('menuitem', { name: 'Copy segment as citation', exact: true });
                    const simpleAction = menu.getByRole('menuitem', { name: 'Copy as simple citation', exact: true });
                    await page.keyboard.press('ArrowDown');
                    assert.equal(
                        await simpleAction.evaluate(element => element === globalThis.document.activeElement),
                        true
                    );
                    await page.keyboard.press('ArrowDown');
                    assert.equal(
                        await segmentAction.evaluate(element => element === globalThis.document.activeElement),
                        true
                    );
                    await page.keyboard.press('Escape');
                    assert.equal(
                        await timestamp.evaluate(element => element === globalThis.document.activeElement),
                        true
                    );
                    await timestamp.press('Shift+F10');
                    await clearCopy();
                    await page.keyboard.press('Enter');
                    await page.waitForFunction(() => globalThis.__citationUi.copied.length > 0);
                    assert((await copied()).includes(first));
                    await timestamp.press('Shift+F10');
                    await clearCopy();
                    await page.keyboard.press('ArrowDown');
                    await page.keyboard.press('Enter');
                    await page.waitForFunction(() => globalThis.__citationUi.copied.length > 0);
                    assert.equal(await copied(), `“${first}” 00:01:01 ${videos[0].url}`);

                    // Native mouse text marking must not invoke a seek through the row.
                    await paragraphs.nth(1).scrollIntoViewIfNeeded();
                    await page.locator(`#${prefix}Video`).evaluate(video => {
                        video.pause();
                        video.currentTime = 0;
                    });
                    await page.waitForFunction(
                        id => Math.abs(globalThis.document.getElementById(id).currentTime) < 0.1,
                        `${prefix}Video`
                    );
                    const drag = await paragraphs.nth(1).evaluate(paragraph => {
                        const range = globalThis.document.createRange();
                        range.selectNodeContents(paragraph);
                        const rect = range.getBoundingClientRect();
                        return { x: rect.left + 1, endX: rect.right - 1, y: rect.top + rect.height / 2 };
                    });
                    await page.mouse.move(drag.x, drag.y);
                    await page.mouse.down();
                    await page.mouse.move(drag.endX, drag.y, { steps: 12 });
                    await page.mouse.up();
                    assert((await page.evaluate(() => globalThis.getSelection().toString())).includes('middle'));
                    const afterDrag = await page.locator(`#${prefix}Video`).evaluate(video => video.currentTime);
                    assert(Math.abs(afterDrag) < 0.1, `${engine.name()} ${tab}: text marking sought to ${afterDrag}`);

                    // Clipboard failures never emit success, and expose an actionable error.
                    for (const action of ['Copy as citation', 'Copy as simple citation']) {
                        await page.evaluate(statusId => {
                            globalThis.__citationUi.failCopy = true;
                            globalThis.__citationUi.copied = '';
                            globalThis.document.getElementById(statusId).textContent = '';
                            globalThis.document.querySelectorAll('.oj-toast').forEach(element => element.remove());
                        }, `${prefix}Status`);
                        await rightClickSelection(await selectText(page, listId, 0, 0, 0, 6));
                        await menu.getByRole('menuitem', { name: action, exact: true }).click();
                        await page.waitForFunction(
                            id =>
                                /could not be copied|could not copy|clipboard/i.test(
                                    globalThis.document.getElementById(id).textContent
                                ),
                            `${prefix}Status`
                        );
                        assert.equal(await copied(), '');
                        assert.equal(
                            await page
                                .locator('.oj-toast')
                                .filter({ hasText: /citation copied/i })
                                .count(),
                            0
                        );
                    }

                    // Switching tabs invalidates the menu and its captured source context.
                    await rightClickSelection(await selectText(page, listId, 0, 0, 0, 6));
                    await page.locator('#historyOverviewTab').click();
                    assert.equal(await menu.count(), 0);
                }

                // Track replacement closes its menu before the next language loads.
                let prefix = await open('history-1', 'Subtitles');
                await rightClickSelection(await selectText(page, `${prefix}Text`, 0, 0, 0, 6));
                await page.locator('#historySubtitleTrackSelect').selectOption('/synthetic/private/citation.de.vtt');
                assert.equal(await menu.count(), 0);
                await page.waitForFunction(() =>
                    globalThis.document.getElementById('historySubtitleMeta').textContent.includes('de')
                );
                const germanTrack = await copySelection(await selectText(page, `${prefix}Text`, 0, 0, 0, 6));
                assert.match(germanTrack, /de|German/);

                // A new History source must never reuse the previous selection/menu.
                await rightClickSelection(await selectText(page, `${prefix}Text`, 0, 0, 0, 6));
                prefix = await open('history-2');
                assert.equal(await menu.count(), 0);
                const other = await copySelection(await selectText(page, `${prefix}Text`, 0, 0, 0, 6));
                assert.match(other, /Other source/);
                assert.doesNotMatch(other, /Citation fixture|Publishing account/);
                assert.match(other, /file time/i);
                assert.match(other, /watch\?v=aaaaaaaaaaa/);
                assert.doesNotMatch(other, /[?&]t=/);

                // A clipboard operation already in flight cannot report success
                // into a different source after the user navigates away.
                await page.evaluate(() => {
                    globalThis.__citationUi.holdCopy = true;
                    globalThis.document.querySelectorAll('.oj-toast').forEach(element => element.remove());
                });
                await rightClickSelection(await selectText(page, `${prefix}Text`, 0, 0, 0, 6));
                await menu.getByRole('menuitem', { name: 'Copy as citation', exact: true }).click();
                await page.waitForFunction(() => Boolean(globalThis.__citationUi.releaseCopy));
                await page.locator('#historyOverviewTab').click();
                await page.evaluate(() => globalThis.__citationUi.releaseCopy());
                await page.waitForFunction(() => !globalThis.__citationUi.releaseCopy);
                assert.equal(
                    await page
                        .locator('.oj-toast')
                        .filter({ hasText: /citation copied/i })
                        .count(),
                    0
                );

                // Untimed local text requires selection and never leaks an absolute path.
                prefix = await open('history-3');
                await page.evaluate(() => globalThis.getSelection().removeAllRanges());
                await page.locator(`#${prefix}Text .oj-text`).first().click({ button: 'right' });
                assert.equal(await menu.count(), 0);
                const local = await copySelection(await selectText(page, `${prefix}Text`, 0, 3, 0, 16));
                assert(local.includes('untimed local'));
                assert.match(local, /local-interview\.mp4|Local interview/);
                assert.match(local, /timestamp.*not available|timestamps? unavailable/i);
                assert.doesNotMatch(local, /https?:|\/private\/|Publishing account/);

                const calls = await page.evaluate(() => globalThis.__citationUi.calls);
                assert.deepEqual(
                    calls.filter(({ command }) => /ask_video|analyze_video|enqueue_download/.test(command)),
                    []
                );
                assert.deepEqual(errors, []);
                console.log(
                    `${engine.name()} ${colorScheme}: citation selection, source times, menu/keyboard, stale context, playback and clipboard failures passed`
                );
                await context.close();
            }
        } catch (error) {
            await captureBrowserFailure(browser, origin);
            throw error;
        } finally {
            await browser.close();
        }
    }
} finally {
    await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
}
