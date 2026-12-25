import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';
import { captureBrowserFailure } from '../scripts/browser-failure.mjs';

// Production UI with isolated native responses; no real settings or files change.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const artifacts = process.env.PINEFETCH_UX_ARTIFACTS;
if (artifacts) await mkdir(artifacts, { recursive: true });
const metadata = JSON.parse(await readFile(new URL('./fixtures/screenshots/videos.json', import.meta.url), 'utf8'));
const videos = await Promise.all(
    metadata.slice(0, 2).map(async video => ({
        ...video,
        duration: 510,
        thumbnail: `data:image/jpeg;base64,${(
            await readFile(new URL(`./fixtures/screenshots/${video.thumbnail}`, import.meta.url))
        ).toString('base64')}`,
    }))
);

const installUxController = () => {
    const invoke = globalThis.__TAURI__.core.invoke;
    const listen = globalThis.__TAURI__.event.listen;
    const listeners = new Map();
    const pending = new Map();
    const ui = {
        calls: [],
        failures: {},
        responses: {},
        held: {},
        config: JSON.parse(sessionStorage.getItem('ux-audit-config') || 'null'),
        hold: command => {
            ui.held[command] = true;
        },
        release: command => {
            delete ui.held[command];
            for (const resolve of pending.get(command) || []) resolve();
            pending.delete(command);
        },
        emit: (name, payload) => {
            for (const handler of listeners.get(name) || []) handler({ payload: structuredClone(payload) });
        },
    };
    globalThis.__ux = ui;
    globalThis.__TAURI__.event.listen = async (name, handler) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(handler);
        const stop = await listen(name, handler);
        return () => {
            listeners.get(name).delete(handler);
            stop?.();
        };
    };
    globalThis.__TAURI__.core.invoke = async (command, args = {}) => {
        ui.calls.push({ command, args: structuredClone(args) });
        if (ui.held[command])
            await new Promise(resolve => {
                if (!pending.has(command)) pending.set(command, []);
                pending.get(command).push(resolve);
            });
        if (ui.failures[command]) throw new Error(String(ui.failures[command]));
        if (Object.hasOwn(ui.responses, command)) {
            const response = ui.responses[command];
            return structuredClone(typeof response === 'function' ? await response(args) : response);
        }
        if (command === 'get_config') {
            ui.config ||= { ...(await invoke(command, args)), magic_import_enabled: false };
            return structuredClone(ui.config);
        }
        if (command === 'patch_config') {
            ui.config = { ...ui.config, ...args.changes };
            sessionStorage.setItem('ux-audit-config', JSON.stringify(ui.config));
            return structuredClone(ui.config);
        }
        return invoke(command, args);
    };
};

const layout = page =>
    page.evaluate(() => {
        const bounds = selector => {
            const { y, height } = globalThis.document.querySelector(selector).getBoundingClientRect();
            return { y, height };
        };
        return {
            source: bounds('.pinefetch-source-selector'),
            queue: bounds('#queueProgressView'),
            leftHeader: bounds('.pinefetch-panel-left > .oj-section-header'),
            rightHeader: bounds('.pinefetch-panel-right > .oj-section-header'),
        };
    });
const settle = page =>
    page.evaluate(
        () => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)))
    );
const openDetails = async (page, id = 'history-1') => {
    await page.locator('#viewHistoryBtn').click();
    await page.locator(`[data-history-id="${id}"] .pinefetch-history-open-btn`).click({ button: 'right' });
    await page.locator('#historyShowMoreDataBtn').click();
    await page.locator('#historyDetailsContent').waitFor({ state: 'visible' });
};
const cases = {
    'history-tab-pages': async page => {
        await page.evaluate(async () => {
            const ui = globalThis.__ux;
            const template = await globalThis.__TAURI__.core.invoke('get_history_details', { id: 'history-1' });
            const entries = Array.from({ length: 64 }, (_, index) => ({
                ...template.entry,
                id: 'entry-' + index,
                title: 'Video ' + index,
            }));
            ui.responses.get_history = ({ limit, cursor }) => {
                const start = Number(cursor || 0);
                return {
                    entries: entries.slice(start, start + limit),
                    has_more: start + limit < entries.length,
                    next_cursor: String(start + limit),
                    total_count: entries.length,
                };
            };
            ui.responses.get_history_details = ({ id }) => ({ ...template, entry: entries.find(row => row.id === id) });
        });
        const list = page.locator('#historyList');
        const more = page.locator('#loadMoreHistoryBtn');
        await page.locator('#viewHistoryBtn').click();
        await more.click();
        await more.click();
        const last = list.locator('[data-history-id="entry-59"] .pinefetch-history-open-btn');
        await last.scrollIntoViewIfNeeded();
        await settle(page);
        const scroll = await list.evaluate(node => node.scrollTop);
        assert(scroll > 0);
        await last.click();
        await page.locator('#historyDetailsContent').waitFor();
        assert.equal(await list.locator('[data-history-id]').count(), 0);
        await page.locator('#historyHomeTab').click();
        assert.equal(await list.locator('[data-history-id]').count(), 60);
        assert.equal(await list.evaluate(node => node.scrollTop), scroll);
        await more.click();
        await list.locator('[data-history-id="entry-63"]').waitFor();
        assert.equal(await list.locator('[data-history-id]').count(), 64);
        assert.deepEqual(
            await page.evaluate(() =>
                globalThis.__ux.calls.filter(call => call.command === 'get_history').map(call => call.args.cursor)
            ),
            [undefined, '20', '40', '60']
        );
    },
    'history-tab-layout': async page => {
        await page.evaluate(() => {
            globalThis.localStorage.setItem('pinefetch-language', 'de');
            globalThis.localStorage.setItem('oj-theme', 'dark');
        });
        await page.reload();
        await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
        const title = 'Identischer Titel mit langem Text für zwei verschiedene Einträge';
        await page.evaluate(async title => {
            const ui = globalThis.__ux;
            const template = await globalThis.__TAURI__.core.invoke('get_history_details', { id: 'history-1' });
            const entries = Array.from({ length: 16 }, (_, index) => ({
                ...template.entry,
                id: 'clip-' + index,
                title: index < 2 ? title : 'Clip ' + index,
            }));
            ui.responses.get_history = { entries, total_count: entries.length };
            ui.responses.get_history_details = ({ id }) => ({ ...template, entry: entries.find(row => row.id === id) });
        }, title);
        await page.locator('#viewHistoryBtn').click();
        const tabs = page.getByRole('tablist', { name: 'Offene Tabs' });
        const home = tabs.getByRole('tab', { name: 'Verlauf' });
        assert.equal(await home.getAttribute('title'), 'Verlauf');
        const selected = tabs.locator('[aria-selected="true"]');
        const open = async index => {
            await page.locator('[data-history-id="clip-' + index + '"] .pinefetch-history-open-btn').click();
            await page.locator('#historyDetailsContent').waitFor();
        };
        for (let i = 0; i < 8; i++) {
            await open(i);
            await home.click();
        }
        await open(1);
        assert.equal(await tabs.getByRole('tab', { name: title }).count(), 2);
        assert.equal(await tabs.getByRole('button', { name: 'Tab „' + title + '“ schließen' }).count(), 2);
        assert.equal(await selected.getAttribute('title'), title);
        assert(await selected.locator('span').evaluate(node => node.scrollWidth > node.clientWidth));
        await selected.press('End');
        for (const width of [1400, 800, 390]) {
            await page.setViewportSize({ width, height: 844 });
            await settle(page);
            assert.equal(await selected.textContent(), 'Clip 7');
            assert.equal(await tabs.locator('[role="tab"][tabindex="0"]').count(), 1);
            assert(await selected.evaluate(node => node === globalThis.document.activeElement));
            assert(
                await tabs.evaluate(root => {
                    const strip = root.querySelector('.pinefetch-open-strip');
                    const active = root.querySelector('[aria-selected="true"]').parentElement.getBoundingClientRect();
                    const home = root.querySelector('#historyHomeTab').getBoundingClientRect();
                    const view = strip.getBoundingClientRect();
                    return (
                        strip.scrollWidth > strip.clientWidth &&
                        home.left >= 0 &&
                        home.right <= view.left &&
                        view.width > 0 &&
                        active.left >= view.left - 1 &&
                        active.right <= view.right + 1 &&
                        globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth
                    );
                }),
                'The pinned tab and the selected item must remain visible at ' + width
            );
        }
        await home.click();
        const last = page.locator('[data-history-id="clip-15"] .pinefetch-history-open-btn');
        await last.scrollIntoViewIfNeeded();
        await settle(page);
        const scroll = await page.evaluate(() => globalThis.scrollY);
        assert(scroll > 0);
        await open(15);
        await home.click();
        await settle(page);
        assert.equal(await page.evaluate(() => globalThis.scrollY), scroll);
        await page.locator('#viewTagsBtn').click();
        const tags = tabs.getByRole('tab', { name: 'Tags', exact: true });
        assert.equal(await home.count(), 0);
        await tags.press('Backspace');
        assert.equal(await tabs.getByRole('tab').count(), 10);
        await tags.press('ArrowRight');
        await page.locator('#historyDetailsContent').waitFor();
        assert.equal(await page.locator('#viewTagsBtn').getAttribute('aria-current'), 'page');
        await selected.press('Home');
        assert(await tags.evaluate(node => node === globalThis.document.activeElement));
        assert(await page.locator('#tagsView').isVisible());
        await page.locator('#viewHistoryBtn').click();
        assert.equal(await home.getAttribute('title'), 'Verlauf');
        assert.equal(await tags.count(), 0);
        assert.equal(await page.evaluate(() => globalThis.scrollY), scroll);
    },
    'history-tab-recovery': async page => {
        const media = await readFile(new URL('./fixtures/history-preview.mp4', import.meta.url));
        await page.route('**/__tab-preview.mp4', route => route.fulfill({ contentType: 'video/mp4', body: media }));
        await page.evaluate(() => {
            globalThis.__TAURI__.core.convertFileSrc = path => path;
            globalThis.__ux.responses.get_history_media = { path: '/__tab-preview.mp4' };
            globalThis.__ux.responses.get_history_transcript = ({ id }) => {
                const segments = Array.from({ length: 450 }, (_, index) => ({
                    id: index,
                    start_ms: index * 1000,
                    end_ms: (index + 1) * 1000,
                    text: id + ' passage ' + index,
                }));
                return { segments, text: segments.map(segment => segment.text).join('\n'), file_available: true };
            };
        });
        const tabs = page.locator('#historyOpenTabs');
        const selected = tabs.locator('[aria-selected="true"]');
        const home = page.locator('#historyHomeTab');
        const reader = page.locator('#historyTranscriptListViewport');
        const search = page.locator('#historyTranscriptSearchInput');
        const documents = tabs.locator('.pinefetch-open-strip').getByRole('tab');
        const first = documents.first();
        const second = documents.nth(1);
        await page.locator('#viewHistoryBtn').click();
        assert(await tabs.isVisible());
        assert.equal(await tabs.getByRole('tab').count(), 1);
        assert.equal(await home.getAttribute('aria-selected'), 'true');
        await page.locator('[data-history-id="history-1"] .pinefetch-history-open-btn').click();
        await page.locator('#historyTranscriptTab').click();
        await search.fill('passage');
        await reader.getByRole('button', { name: 'Next entries' }).click();
        const ready = () =>
            page.waitForFunction(() => globalThis.document.querySelector('#historyTranscriptVideo').readyState >= 2);
        await ready();
        await reader.locator('[data-text-id="segment-230"] .pinefetch-text-time').focus();
        await reader.evaluate(node => {
            node.scrollTop = 850;
        });
        await settle(page);
        const position = await reader.evaluate(node => node.scrollTop);
        assert(position > 0);
        const assertRestored = async () => {
            await ready();
            await settle(page);
            await reader.locator('[data-text-id="segment-230"]').waitFor();
            assert.equal(await search.inputValue(), 'passage');
            assert.equal(await reader.evaluate(node => node.scrollTop), position);
            assert.equal(await selected.textContent(), videos[0].title);
        };
        // The text viewport is hidden while another inner tab is selected.
        await page.locator('#historyOverviewTab').click();
        await home.click();
        assert.equal(await page.locator('#historyDetailsView video[src]').count(), 0);
        await page.locator('[data-history-id="history-2"] .pinefetch-history-open-btn').click();
        await page.locator('#historyTranscriptTab').click();
        await search.fill('passage 31');
        await first.click();
        await page.locator('#historyOverviewPanel').waitFor();
        await page.locator('#historyTranscriptTab').click();
        await assertRestored();
        await second.click();
        await reader.locator('mark').first().waitFor();
        assert.equal(await search.inputValue(), 'passage 31');
        assert.match(await reader.innerText(), /history-2/);
        await first.click();
        await assertRestored();
        await page.locator('#viewTagsBtn').click();
        assert.equal(await home.getAttribute('aria-selected'), 'true');
        assert.equal(await home.getAttribute('title'), 'Tags');
        assert.equal(await page.locator('#historyDetailsView video[src]').count(), 0);
        await first.click();
        await assertRestored();
        assert.equal(await home.getAttribute('title'), 'Tags');
        await page.locator('#viewHistoryBtn').click();
        assert.equal(await home.getAttribute('title'), 'History');
        assert.equal(await home.getAttribute('aria-selected'), 'true');
        await first.click();
        await assertRestored();
        for (const section of ['Download', 'Settings']) {
            await page.locator('#view' + section + 'Btn').click();
            assert(await tabs.isHidden());
            assert.equal(await reader.locator('[data-text-id]').count(), 0);
            assert.equal(await page.locator('#historyDetailsView video[src]').count(), 0);
            await page.locator('#viewHistoryBtn').click();
            await assertRestored();
            assert.equal(await documents.count(), 2);
        }
        await page.locator('#historyDetailsCreatorBtn').click();
        await page.locator('#historyAccountSavedList button').first().waitFor();
        await first.click();
        await assertRestored();
        assert.equal(await page.locator('#historyAccountSavedList li').count(), 0);
        await page.locator('#historyDetailsCreatorBtn').click();
        assert.equal(await documents.count(), 3);
        await selected.press('Delete');
        assert.equal(await selected.textContent(), videos[1].title);
        await selected.press('Home');
        await home.press('Delete');
        assert.equal(await tabs.getByRole('tab').count(), 3);
        await home.press('ArrowLeft');
        assert.equal(await selected.textContent(), videos[1].title);
        await selected.press('ArrowRight');
        assert.equal(await home.getAttribute('aria-selected'), 'true');
    },
    'history-tab-races': async page => {
        const tabs = page.locator('#historyOpenTabs');
        const active = tabs.locator('[aria-selected="true"]');
        const home = page.locator('#historyHomeTab');
        const title = page.locator('#historyDetailsTitle');
        const open = id => page.locator('[data-history-id="' + id + '"] .pinefetch-history-open-btn').click();
        await page.locator('#viewHistoryBtn').click();
        await page.evaluate(async () => {
            const ui = globalThis.__ux;
            const one = await globalThis.__TAURI__.core.invoke('get_history_details', { id: 'history-1' });
            const two = await globalThis.__TAURI__.core.invoke('get_history_details', { id: 'history-2' });
            ui.responses.get_history_details = ({ id }) => {
                if (id === two.entry.id) return two;
                if (ui.finishOldRead) return one;
                return new Promise(resolve => {
                    ui.finishOldRead = () => resolve({ ...one, entry: { ...one.entry, title: 'Stale title' } });
                });
            };
            ui.responses.get_history_transcript = ({ id }) =>
                id === two.entry.id
                    ? { text: 'Current transcript' }
                    : new Promise(resolve => {
                          ui.finishOldTranscript = () => resolve({ text: 'Stale transcript' });
                      });
        });
        await open('history-1');
        await page.waitForFunction(() => Boolean(globalThis.__ux.finishOldRead));
        await home.click();
        await open('history-2');
        await page.locator('#historyDetailsContent').waitFor();
        assert.equal(await title.textContent(), videos[1].title);
        await tabs.locator('.pinefetch-open-strip').getByRole('tab').first().click();
        await page.locator('#historyTranscriptTab').click();
        await page.waitForFunction(() => Boolean(globalThis.__ux.finishOldTranscript));
        // Even a matching history ID cannot authorize a reply from an older visit.
        await page.evaluate(() => globalThis.__ux.finishOldRead());
        await settle(page);
        assert.equal(await title.textContent(), videos[0].title);
        assert.equal(await active.textContent(), videos[0].title);
        await active.press('Delete');
        await page.locator('#historyTranscriptTab').click();
        await page.locator('#historyTranscriptText').getByText('Current transcript').waitFor();
        await page.evaluate(() => globalThis.__ux.finishOldTranscript());
        await settle(page);
        assert.equal(await active.textContent(), videos[1].title);
        assert.match(await page.locator('#historyTranscriptText').innerText(), /Current transcript/);
        await home.click();
        await page.evaluate(() => {
            globalThis.__ux.responses.get_history_details = null;
        });
        await open('history-2');
        await page.locator('#historyView').waitFor();
        assert.equal(await tabs.getByRole('tab').count(), 1);
        assert.equal(await home.getAttribute('aria-selected'), 'true');
    },
    'ocr-stable-text': async page => {
        await page.setViewportSize({ width: 1000, height: 960 });
        await page.evaluate(image => {
            const ui = globalThis.__ux;
            ui.ocrContent = {
                history_entry_id: 'history-1',
                text: null,
                result_format: 'frames',
                result_revision: 'saved-result-1',
                result_created_at: 100,
                last_attempt_id: 'saved-attempt',
                last_attempt_at: 90,
                last_attempt_status: 'completed',
                last_error: null,
                frames: Array.from({ length: 100 }, (_, index) => ({
                    id: `stable-frame-${index}`,
                    timestamp_ms: index * 1000,
                    full_text: `Nintendo original row ${index}. Retained source text.`,
                })),
                total_count: 100,
                matched_count: 100,
                offset: 0,
                has_more: false,
            };
            ui.responses.get_history_ocr = ({ search = '', resultRevision }) => {
                if (resultRevision && resultRevision !== ui.ocrContent.result_revision)
                    throw new Error('OCR results changed.');
                const frames = ui.ocrContent.frames.filter(frame =>
                    frame.full_text.toLowerCase().includes(search.toLowerCase())
                );
                return { ...ui.ocrContent, frames, matched_count: frames.length };
            };
            ui.responses.get_history_ocr_progress = () => ui.ocrProgress || null;
            ui.responses.get_history_ocr_frame = ({ selection }) => {
                if (selection.result_revision !== ui.ocrContent.result_revision)
                    throw new Error('OCR results changed.');
                return image;
            };
            ui.emitOcrProgress = (revision, status = 'running', attempt = 'rerun', at = 200) => {
                ui.ocrProgress = {
                    history_id: 'history-1',
                    attempt_id: attempt,
                    attempt_at: at,
                    revision,
                    status,
                    frames_checked: revision,
                    observed_at_ms: revision * 1000,
                    total_duration_ms: 100000,
                    total_frames: 100,
                    total_frames_is_estimate: true,
                };
                ui.emit('history:ocr', ui.ocrProgress);
            };
        }, videos[0].thumbnail);
        const captureSelection = () =>
            page.evaluate(() => {
                const paragraphs = [...globalThis.document.querySelectorAll('#historyOcrText .oj-text')];
                const paragraph = paragraphs[5];
                const text = paragraph.querySelector('mark')?.firstChild || paragraph.firstChild;
                const range = globalThis.document.createRange();
                range.setStart(text, 0);
                range.setEnd(text, 6);
                const selection = globalThis.getSelection();
                selection.removeAllRanges();
                selection.addRange(range);
                const viewport = globalThis.document.getElementById('historyOcrListViewport');
                viewport.scrollTop = 180;
                globalThis.__ux.ocrSelection = {
                    paragraphs,
                    children: paragraphs.map(element => [...element.childNodes]),
                    anchor: selection.anchorNode,
                    focus: selection.focusNode,
                    anchorOffset: selection.anchorOffset,
                    focusOffset: selection.focusOffset,
                    text: selection.toString(),
                    scrollTop: viewport.scrollTop,
                };
                return { text: selection.toString(), scrollTop: viewport.scrollTop };
            });
        const assertStable = async (revision, attempt = 'rerun', at = 200) => {
            await page.evaluate(
                ({ revision, attempt, at }) => globalThis.__ux.emitOcrProgress(revision, 'running', attempt, at),
                { revision, attempt, at }
            );
            await page.waitForFunction(
                revision => globalThis.document.getElementById('historyOcrFrames').textContent === String(revision),
                revision
            );
            const stable = await page.evaluate(() => {
                const saved = globalThis.__ux.ocrSelection;
                const paragraphs = [...globalThis.document.querySelectorAll('#historyOcrText .oj-text')];
                const selection = globalThis.getSelection();
                return {
                    nodes:
                        paragraphs.length === saved.paragraphs.length &&
                        paragraphs.every(
                            (paragraph, index) =>
                                paragraph === saved.paragraphs[index] &&
                                paragraph.childNodes.length === saved.children[index].length &&
                                [...paragraph.childNodes].every((node, child) => node === saved.children[index][child])
                        ),
                    range:
                        selection.anchorNode === saved.anchor &&
                        selection.focusNode === saved.focus &&
                        selection.anchorOffset === saved.anchorOffset &&
                        selection.focusOffset === saved.focusOffset &&
                        selection.toString() === saved.text,
                    scroll: globalThis.document.getElementById('historyOcrListViewport').scrollTop === saved.scrollTop,
                };
            });
            assert.deepEqual(stable, { nodes: true, range: true, scroll: true });
        };
        const waitRows = () =>
            page.waitForFunction(
                () =>
                    globalThis.document.querySelectorAll('#historyOcrText .oj-text').length === 100 &&
                    globalThis.document.getElementById('historyOcrListViewport').getAttribute('aria-busy') ===
                        'false' &&
                    globalThis.document.getElementById('historyOcrPreview').getAttribute('aria-busy') === 'false'
            );
        const changeQuery = async query => {
            const updated = await page.evaluate(query => {
                const paragraph = globalThis.document.querySelector('#historyOcrText .oj-text');
                const previous = paragraph.firstChild;
                const input = globalThis.document.getElementById('historyOcrSearchInput');
                input.value = query;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                return {
                    paragraph: paragraph === globalThis.document.querySelector('#historyOcrText .oj-text'),
                    changed: previous !== paragraph.firstChild,
                    marks: [...paragraph.querySelectorAll('mark')].map(mark => mark.textContent),
                };
            }, query);
            assert.deepEqual(updated, { paragraph: true, changed: true, marks: [query] });
            await page.waitForFunction(
                () => globalThis.document.getElementById('historyOcrResultCount').textContent === '100 frames found'
            );
            await waitRows();
        };
        await openDetails(page);
        await page.locator('#historyOcrTab').click();
        await waitRows();
        const selection = await captureSelection();
        assert.equal(selection.text, 'Ninten');
        assert(selection.scrollTop > 0);
        await assertStable(1);
        await assertStable(2);

        await changeQuery('Nintendo');
        await captureSelection();
        await assertStable(3);

        await page.evaluate(() => {
            const ui = globalThis.__ux;
            ui.previousOcrParagraph = globalThis.document.querySelector('#historyOcrText .oj-text');
            Object.assign(ui.ocrContent, {
                result_revision: 'saved-result-2',
                result_created_at: 300,
                last_attempt_id: 'rerun',
                last_attempt_at: 200,
                frames: ui.ocrContent.frames.map(frame => ({
                    ...frame,
                    full_text: frame.full_text.replace('original', 'updated'),
                })),
            });
            ui.emitOcrProgress(4, 'completed');
        });
        await page.waitForFunction(() =>
            globalThis.document.querySelector('#historyOcrText .oj-text')?.textContent.includes('updated')
        );
        await waitRows();
        assert(
            await page.evaluate(
                () =>
                    !globalThis.__ux.previousOcrParagraph.isConnected &&
                    globalThis.__ux.calls.findLast(call => call.command === 'get_history_ocr_frame')?.args.selection
                        .result_revision === 'saved-result-2'
            )
        );
        assert.equal(
            await page.locator('#historyOcrText .oj-text').first().textContent(),
            'Nintendo updated row 0. Retained source text.'
        );
        await changeQuery('updated');
        const highlightedSelection = await captureSelection();
        assert.equal(highlightedSelection.text, 'update');
        await assertStable(1, 'third-attempt', 400);
        await assertStable(2, 'third-attempt', 400);
    },
    'transcript-file-reason': async page => {
        const media = await readFile(new URL('./fixtures/history-preview.mp4', import.meta.url));
        await page.route('**/__retained-transcript-video.mp4', route =>
            route.fulfill({ contentType: 'video/mp4', body: media })
        );
        await page.evaluate(async () => {
            const ui = globalThis.__ux;
            globalThis.__TAURI__.core.convertFileSrc = path => path;
            ui.transcriptDetails = await globalThis.__TAURI__.core.invoke('get_history_details', { id: 'history-1' });
            Object.defineProperty(globalThis.navigator, 'clipboard', {
                configurable: true,
                value: {
                    writeText: async text => {
                        ui.copied = text;
                    },
                },
            });
        });
        for (const [reason, available, label, message] of [
            [
                'transcript_file_missing',
                false,
                'transcript file missing',
                'The transcript file is missing. The saved text is still available.',
            ],
            [
                'file_unavailable',
                false,
                'saved file unavailable',
                'The saved file is unavailable. The saved text is still available.',
            ],
            [
                null,
                false,
                'saved file unavailable',
                'The saved file is unavailable. The saved text is still available.',
            ],
            [
                'media_file_missing',
                false,
                'media file missing',
                'The media file is missing. The saved AI transcript is still available.',
            ],
            [null, true, null, null],
        ]) {
            await page.evaluate(
                ({ reason, available }) => {
                    const ui = globalThis.__ux;
                    const transcript = {
                        language: 'de',
                        transcription_type: 'text',
                        file_available: available,
                        file_unavailable_reason: reason,
                    };
                    ui.responses.get_history_details = {
                        ...ui.transcriptDetails,
                        entry: {
                            ...ui.transcriptDetails.entry,
                            medium: reason === 'media_file_missing' ? 'video' : 'transcript',
                            output_path: '/fixture/transcript.txt',
                        },
                        output_file_available: available,
                        transcript,
                    };
                    ui.responses.get_history_transcript = { ...transcript, text: 'Saved transcript Grüße 🌲' };
                    ui.responses.get_history_media = {
                        path: reason === 'media_file_missing' ? null : '/__retained-transcript-video.mp4',
                        lease_id: null,
                    };
                },
                { reason, available }
            );
            await openDetails(page);
            const overview = await page.locator('#historyOverviewList').innerText();
            if (label) assert(overview.includes(label));
            else assert.doesNotMatch(overview, /file missing|file unavailable/);
            if (reason !== 'media_file_missing') assert.doesNotMatch(overview, /media file missing/);
            await page.locator('#historyTranscriptTab').click();
            await page.waitForFunction(() =>
                globalThis.document
                    .querySelector('#historyTranscriptText')
                    .textContent.includes('Saved transcript Grüße 🌲')
            );
            const notice = page.locator('#historyTranscriptNotice');
            if (message) {
                assert(await notice.isVisible());
                assert.equal(await notice.textContent(), message);
            } else assert(await notice.isHidden());
            if (reason !== 'media_file_missing') {
                await page.waitForFunction(
                    () => globalThis.document.querySelector('#historyTranscriptVideo').readyState >= 1
                );
                assert(await page.locator('#historyTranscriptVideo').isVisible());
            }
            await page.locator('#historyTranscriptCopyBtn').click();
            assert.equal(await page.evaluate(() => globalThis.__ux.copied), 'Saved transcript Grüße 🌲');
        }
    },
    'history-stats-order': async page => {
        await page.evaluate(async () => {
            const ui = globalThis.__ux;
            const history = await globalThis.__TAURI__.core.invoke('get_history', { offset: 0, limit: 20 });
            ui.statsEntries = history.entries.map((entry, index) =>
                index === 0
                    ? entry
                    : {
                          ...entry,
                          url: 'https://www.tiktok.com/@fixture/video/7421234567890123456',
                          source: 'tiktok',
                          platform: 'tiktok',
                      }
            );
            ui.statsSnapshot = {
                video_count: 1,
                total_file_size_bytes: 1024,
                total_duration_seconds: 10,
                source_counts: [{ source: 'youtube', count: 1 }],
            };
            ui.holdStats = true;
            ui.statsReplies = [];
            ui.responses.get_history = ({ source }) => {
                const entries = ui.statsEntries.filter(entry => !source || entry.source === source);
                return { entries, total_count: entries.length, has_more: false };
            };
            ui.responses.get_history_stats = () => {
                // Each pending reply owns its snapshot from invocation time.
                const snapshot = structuredClone(ui.statsSnapshot);
                if (!ui.holdStats) return snapshot;
                return new Promise(resolve => ui.statsReplies.push(() => resolve(snapshot)));
            };
        });
        const historyCalls = () =>
            page.evaluate(() => globalThis.__ux.calls.filter(call => call.command === 'get_history').length);
        const summary = () =>
            page.evaluate(() =>
                ['historyVideoCount', 'historyTotalSize', 'historyTotalDuration', 'historySourcesList'].map(
                    id => globalThis.document.getElementById(id).textContent
                )
            );
        const waitList = () =>
            page.waitForFunction(() => !globalThis.document.getElementById('loadMoreHistoryBtn').disabled);
        await page.locator('#viewHistoryBtn').click();
        await page.waitForFunction(() => globalThis.__ux.statsReplies.length === 1);
        await waitList();
        await page.evaluate(() => {
            globalThis.__ux.statsSnapshot = {
                video_count: 2,
                total_file_size_bytes: 2048,
                total_duration_seconds: 20,
                source_counts: [
                    { source: 'youtube', count: 1 },
                    { source: 'tiktok', count: 1 },
                ],
            };
            globalThis.__ux.emit('history:changed', {});
        });
        await page.waitForFunction(() => globalThis.__ux.statsReplies.length === 2);
        await page.evaluate(() => {
            globalThis.__ux.holdStats = false;
            globalThis.__ux.statsReplies[1]();
        });
        await page.waitForFunction(() => globalThis.document.getElementById('historyVideoCount').textContent === '2');
        await page.locator('#historyFiltersBtn').click();
        await page.locator('#historySourceTrigger').click();
        await page.locator('#historySourceMenu [data-oj-value="tiktok"]').click();
        await page.waitForFunction(
            () => globalThis.__ux.calls.findLast(call => call.command === 'get_history')?.args.source === 'tiktok'
        );
        await waitList();
        const currentSummary = await summary();
        const filteredCalls = await historyCalls();
        await page.evaluate(() => globalThis.__ux.statsReplies[0]());
        await settle(page);
        assert.equal(await page.locator('#historySourceValue').textContent(), 'TikTok');
        assert.equal(await page.locator('#historyFiltersValue').textContent(), 'Filters · 1');
        assert.equal(await page.locator('#historySourceMenu [data-oj-value="tiktok"]').count(), 1);
        assert.deepEqual(await summary(), currentSummary, 'An older reply must not replace any statistic');
        assert.equal(await historyCalls(), filteredCalls, 'An older reply must not reload the filtered list');
        assert.equal(await page.locator('#historyList [data-history-id]').count(), 1);
        assert.equal(await page.locator('#historyList [data-history-id]').getAttribute('data-history-id'), 'history-2');

        // The latest request also becomes stale when History changes while its
        // view is inactive, even though no replacement request has started yet.
        await page.evaluate(() => {
            globalThis.__ux.holdStats = true;
            globalThis.__ux.statsSnapshot = {
                video_count: 99,
                total_file_size_bytes: 99999,
                total_duration_seconds: 999,
                source_counts: [{ source: 'youtube', count: 99 }],
            };
            globalThis.__ux.emit('history:changed', {});
        });
        await page.waitForFunction(() => globalThis.__ux.statsReplies.length === 3);
        await waitList();
        await page.locator('#viewDownloadBtn').click();
        const statsCalls = await page.evaluate(
            () => globalThis.__ux.calls.filter(call => call.command === 'get_history_stats').length
        );
        await page.evaluate(() => {
            globalThis.__ux.emit('history:changed', {});
            globalThis.__ux.statsReplies[2]();
        });
        await settle(page);
        assert.deepEqual(await summary(), currentSummary, 'An invalidated History revision must reject its reply');
        assert.equal(await page.locator('#historySourceValue').textContent(), 'TikTok');
        assert.equal(
            await page.evaluate(
                () => globalThis.__ux.calls.filter(call => call.command === 'get_history_stats').length
            ),
            statsCalls
        );

        // A current response can still remove a source that actually vanished.
        await page.evaluate(() => {
            globalThis.__ux.holdStats = false;
            globalThis.__ux.statsEntries = globalThis.__ux.statsEntries.slice(0, 1);
            globalThis.__ux.statsSnapshot = {
                video_count: 1,
                total_file_size_bytes: 1024,
                total_duration_seconds: 10,
                source_counts: [{ source: 'youtube', count: 1 }],
            };
        });
        await page.locator('#viewHistoryBtn').click();
        await page.waitForFunction(
            () =>
                globalThis.document.getElementById('historySourceValue').textContent === 'All sources' &&
                globalThis.document.getElementById('historyVideoCount').textContent === '1' &&
                !globalThis.__ux.calls.findLast(call => call.command === 'get_history')?.args.source
        );
        await waitList();
        assert.equal(await page.locator('#historyFiltersValue').textContent(), 'Filters');
        assert.equal(await page.locator('#historySourceMenu [data-oj-value="tiktok"]').count(), 0);
        assert.equal(await page.locator('#historyList [data-history-id]').count(), 1);
        assert.equal(await page.locator('#historyList [data-history-id]').getAttribute('data-history-id'), 'history-1');
    },
    'json3-keyword-evidence': async page => {
        const text = String.raw`{"events":[{"segs":[{"utf8":"🌲 \uD83C\uDF32 M\u00fcnchen \"M\u00fcnchen\" \\München Mu\u0308nchen M\u00fcnchen"}]}]}`;
        const rawWord = String.raw`M\u00fcnchen`;
        const item = {
            source: 'subtitles',
            source_key: '1'.repeat(64),
            revision: '2'.repeat(64),
            language: 'de',
            timestamp_ms: null,
            source_start_seconds: 0,
            offset_utf16: text.indexOf(rawWord),
            end_utf16: text.indexOf(rawWord) + rawWord.length,
            snippet: text,
        };
        await page.evaluate(
            ({ text, item }) => {
                Object.defineProperty(globalThis.navigator, 'clipboard', {
                    configurable: true,
                    value: {
                        writeText: async value => {
                            globalThis.__ux.copied = value;
                        },
                    },
                });
                const responses = globalThis.__ux.responses;
                responses.get_history_keywords = {
                    history_entry_id: 'history-1',
                    sources: {
                        transcript: false,
                        ocr_frames: 0,
                        ocr_legacy: false,
                        captions: 0,
                        subtitle_languages: { de: 1 },
                    },
                    terms: [
                        {
                            term: 'München',
                            transcript: 0,
                            ocr: 0,
                            captions: 0,
                            subtitles: 5,
                            subtitle_languages: { de: 5 },
                            total: 5,
                            sources: 1,
                        },
                    ],
                };
                responses.get_history_keyword_occurrences = {
                    entries: [item],
                    total: 5,
                    next_offset: 1,
                    has_more: false,
                };
                responses.get_history_keyword_source = { text, format: 'json3', source_start_seconds: 0 };
            },
            { text, item }
        );
        await openDetails(page);
        await page.locator('#historyKeywordsTab').click();
        await page.locator('#historyKeywordsRows th button').click();
        const evidence = page.locator('[aria-label="Keyword occurrences"]');
        await evidence.locator('[data-evidence-list] button').click();
        await page.waitForFunction(() => globalThis.document.activeElement.tagName === 'MARK');
        assert.equal(await page.evaluate(() => globalThis.document.activeElement.textContent), rawWord);
        assert(await evidence.locator('[data-evidence-context]').isVisible());
        assert.equal(await evidence.locator('[data-source-search]').inputValue(), rawWord);
        assert.equal(await evidence.locator('[data-source-list] .oj-text').textContent(), text);
        await evidence.locator('[data-source-copy]').click();
        assert.equal(await page.evaluate(() => globalThis.__ux.copied), text);
        const request = await page.evaluate(() =>
            globalThis.__ux.calls.findLast(call => call.command === 'get_history_keyword_source')
        );
        assert.deepEqual(request.args, { id: 'history-1', sourceKey: item.source_key, revision: item.revision });
    },
    'source-headers': async page => {
        const source = page.locator('.pinefetch-source-selector');
        assert(await source.evaluate(element => element.matches('fieldset.oj-segmented')));
        assert.equal(await source.locator('legend').textContent(), 'Media source');
        assert.deepEqual(
            await source
                .locator('input')
                .evaluateAll(inputs =>
                    inputs.map(input => ({ id: input.id, name: input.name, value: input.value, type: input.type }))
                ),
            [
                { id: 'sourceOnline', name: 'mediaSource', value: 'online', type: 'radio' },
                { id: 'sourceLocal', name: 'mediaSource', value: 'local', type: 'radio' },
            ]
        );
        const measurements = [];
        for (const colorScheme of ['light', 'dark'])
            for (const width of [1000, 1400]) {
                await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
                await page.setViewportSize({ width, height: 960 });
                await page.locator('#sourceOnline').check();
                await settle(page);
                const online = await layout(page);
                await page.locator('#viewSettingsBtn').focus();
                const tab = page.context().browser().browserType().name() === 'webkit' ? 'Alt+Tab' : 'Tab';
                await page.keyboard.press(tab);
                assert(
                    await page
                        .locator('[data-oj-sidebar-toggle]')
                        .evaluate(node => node === globalThis.document.activeElement)
                );
                await page.keyboard.press(tab);
                assert.equal(await page.evaluate(() => globalThis.document.activeElement.id), 'sourceOnline');
                await page.keyboard.press('ArrowRight');
                assert(await page.locator('#sourceLocal').isChecked());
                assert(await page.locator('#onlineSourceControls').isHidden());
                assert(await page.locator('#localSourceControls').isVisible());
                assert.equal(await page.evaluate(() => globalThis.document.activeElement.id), 'sourceLocal');
                const styling = await source.evaluate(group => {
                    const input = group.querySelector('#sourceLocal');
                    const span = input.nextElementSibling;
                    const style = globalThis.getComputedStyle(span);
                    const probe = globalThis.document.createElement('span');
                    globalThis.document.body.append(probe);
                    probe.style.color = 'var(--oj-accent-text)';
                    const accent = globalThis.getComputedStyle(probe).color;
                    probe.style.color = 'var(--oj-focus-color)';
                    const focus = globalThis.getComputedStyle(probe).color;
                    probe.remove();
                    const bounds = group.getBoundingClientRect();
                    const parent = group.parentElement.getBoundingClientRect();
                    const padding = Number.parseFloat(globalThis.getComputedStyle(group.parentElement).paddingRight);
                    const labels = [...group.querySelectorAll('label')].map(label => label.getBoundingClientRect());
                    return {
                        focus:
                            input.matches(':focus') &&
                            (!input.matches(':focus-visible') ||
                                (style.outlineStyle === 'solid' && style.outlineColor === focus)),
                        color: style.color === accent,
                        fullWidth:
                            Math.abs(bounds.left - parent.left) < 0.5 &&
                            Math.abs(bounds.width - (parent.width - padding)) < 0.5,
                        equalSegments: Math.abs(labels[0].width - labels[1].width) < 0.5,
                        contained: labels[0].left >= bounds.left && labels[1].right <= bounds.right,
                        details: {
                            bounds: bounds.toJSON(),
                            parent: parent.toJSON(),
                            focusVisible: input.matches(':focus-visible'),
                            outline: style.outline,
                            focus,
                            accent,
                        },
                    };
                });
                assert(
                    Object.entries(styling).every(([key, value]) => key === 'details' || value),
                    JSON.stringify({ width, colorScheme, styling })
                );
                await settle(page);
                assert(await page.locator('#infoBadge').isHidden());
                assert(await page.locator('#queueBadge').isHidden());
                const local = await layout(page);
                const screenshot = async state => {
                    if (
                        artifacts &&
                        ((width === 1000 && colorScheme === 'light') || (width === 1400 && colorScheme === 'dark'))
                    )
                        await page.screenshot({
                            path: join(
                                artifacts,
                                `${page.context().browser().browserType().name()}-source-${colorScheme}-${width}-${state}.png`
                            ),
                        });
                };
                await screenshot('local');
                await page.keyboard.press('ArrowLeft');
                assert(await page.locator('#sourceOnline').isChecked());
                assert.equal(await page.evaluate(() => globalThis.document.activeElement.id), 'sourceOnline');
                assert(await page.locator('#onlineSourceControls').isVisible());
                assert(await page.locator('#localSourceControls').isHidden());
                await settle(page);
                assert.equal(await page.locator('#infoBadge').textContent(), 'Idle');
                assert(await page.locator('#infoBadge').isVisible());
                assert(await page.locator('#queueBadge').isVisible());
                await screenshot('online');
                measurements.push({ width, colorScheme, online, local, restored: await layout(page) });
            }
        console.log(JSON.stringify({ case: 'source-headers', measurements }));
        for (const { width, online, local, restored } of measurements)
            for (const key of Object.keys(online))
                for (const dimension of ['y', 'height']) {
                    assert(
                        Math.abs(online[key][dimension] - local[key][dimension]) < 0.5,
                        `${width}px ${key}.${dimension} changed in Local File`
                    );
                    assert(
                        Math.abs(online[key][dimension] - restored[key][dimension]) < 0.5,
                        `${width}px ${key}.${dimension} changed after returning online`
                    );
                }
    },
    'download-action-errors': async page => {
        const input = page.locator('#urlInput');
        const actionStatus = page.locator('#downloadActionStatus');
        await page.evaluate(() => {
            globalThis.__ux.responses.load_info = {
                title: 'Download action fixture',
                uploader: 'Fixture',
                duration: 10,
                thumbnail: null,
            };
            globalThis.__ux.failures.enqueue_download = 'Synthetic queue rejection';
            globalThis.__ux.responses.open_folder = null;
        });
        const url = 'https://example.com/ux-download-first';
        await input.fill(url);
        await page.locator('#loadInfoBtn').click();
        await page.waitForFunction(() => globalThis.document.getElementById('infoBadge').textContent === 'Ready');
        await page.locator('#startDownloadBtn').click();
        await actionStatus.waitFor({ state: 'visible' });
        assert.match(await actionStatus.textContent(), /Synthetic queue rejection/);
        assert.equal(await input.inputValue(), url);
        assert.equal(await page.locator('.pinefetch-queue-item').count(), 0);
        assert.equal(await page.locator('#infoBadge').textContent(), 'Ready');

        await page.evaluate(() => delete globalThis.__ux.failures.enqueue_download);
        await page.locator('#startDownloadBtn').click();
        await page.locator('.pinefetch-queue-item').waitFor();
        await actionStatus.waitFor({ state: 'hidden' });
        assert.equal(await input.inputValue(), '');

        await page.evaluate(() => {
            globalThis.__ux.failures.enqueue_download = 'Synthetic second rejection';
        });
        await input.fill('https://example.com/ux-download-second');
        await page.locator('#startDownloadBtn').click();
        await actionStatus.waitFor({ state: 'visible' });
        await input.fill('https://example.com/ux-download-edited');
        await actionStatus.waitFor({ state: 'hidden' });

        const staleUrl = 'https://example.com/ux-download-stale';
        await input.fill(staleUrl);
        await page.evaluate(() => globalThis.__ux.hold('enqueue_download'));
        await page.locator('#startDownloadBtn').click();
        await page.waitForFunction(
            url =>
                globalThis.__ux.calls.some(
                    call => call.command === 'enqueue_download' && call.args.request.url === url
                ),
            staleUrl
        );
        const replacement = 'https://example.com/ux-download-replacement';
        await input.fill(replacement);
        await page.evaluate(() => globalThis.__ux.release('enqueue_download'));
        await settle(page);
        assert(
            await actionStatus.isHidden(),
            'A stale failed request must not report an error for the replacement URL'
        );
        assert.equal(await input.inputValue(), replacement);

        // Accepted work from an older draft must also leave its replacement intact.
        await page.evaluate(() => delete globalThis.__ux.failures.enqueue_download);
        const acceptedStaleUrl = 'https://example.com/ux-download-accepted-stale';
        const queuedBeforeStaleSuccess = await page.locator('.pinefetch-queue-item').count();
        await input.fill(acceptedStaleUrl);
        await page.evaluate(() => globalThis.__ux.hold('enqueue_download'));
        await page.locator('#startDownloadBtn').click();
        await page.waitForFunction(
            url =>
                globalThis.__ux.calls.some(
                    call => call.command === 'enqueue_download' && call.args.request.url === url
                ),
            acceptedStaleUrl
        );
        const successReplacement = 'https://example.com/ux-download-success-replacement';
        await input.fill(successReplacement);
        await page.evaluate(() => globalThis.__ux.release('enqueue_download'));
        await page.waitForFunction(
            count => globalThis.document.querySelectorAll('.pinefetch-queue-item').length === count,
            queuedBeforeStaleSuccess + 1
        );
        assert.equal(await input.inputValue(), successReplacement);
        assert(await actionStatus.isHidden());

        const folderStatus = page.locator('#outputDirStatus');
        await page.evaluate(() => {
            globalThis.__ux.failures.open_folder = 'Synthetic folder rejection';
        });
        await page.locator('#openFolderBtn').click();
        await folderStatus.waitFor({ state: 'visible' });
        assert.match(await folderStatus.textContent(), /Synthetic folder rejection/);
        await page.evaluate(() => delete globalThis.__ux.failures.open_folder);
        await page.locator('#openFolderBtn').click();
        await folderStatus.waitFor({ state: 'hidden' });

        await page.evaluate(url => {
            globalThis.__ux.failures.enqueue_download = 'Synthetic previous draft rejection';
            globalThis.__ux.responses.load_history_account_videos = {
                profile_url: 'https://www.youtube.com/@fixture',
                entries: [{ title: 'Prepared public video', url }],
                has_more: false,
                next_offset: 1,
            };
        }, videos[1].url);
        await input.fill('https://www.tiktok.com/@fixture/video/7421234567890123499');
        assert.match(await page.locator('#captionHint').textContent(), /TikTok/);
        await page.locator('#startDownloadBtn').click();
        await actionStatus.waitFor({ state: 'visible' });
        assert.match(await actionStatus.textContent(), /Synthetic previous draft rejection/);
        await openDetails(page);
        await page.locator('#historyDetailsCreatorBtn').click();
        await page.locator('#historyAccountSavedList button').first().waitFor();
        await page.locator('#historyAccountVideosBtn').click();
        const publicVideo = page.locator('#historyAccountRemoteList .pinefetch-account-video-button');
        await publicVideo.waitFor();
        await publicVideo.click();
        await page.waitForFunction(
            url =>
                globalThis.document.getElementById('urlInput').value === url &&
                globalThis.document.getElementById('infoBadge').textContent === 'Ready' &&
                globalThis.__ux.calls.some(call => call.command === 'load_info' && call.args.url === url),
            videos[1].url
        );
        assert(
            await actionStatus.isHidden(),
            'Preparing an account video must discard feedback from the previous draft'
        );
        assert(await page.locator('#captionHint').isVisible());
        assert.match(await page.locator('#captionHint').textContent(), /YouTube/);
    },
    'playlist-info-action': async page => {
        const input = page.locator('#urlInput');
        const info = page.locator('#loadInfoBtn');
        const count = () =>
            page.evaluate(() => globalThis.__ux.calls.filter(call => call.command === 'enqueue_playlist').length);
        // Control the 600 ms input debounce so shortcut checks cannot race it.
        await page.clock.install({ time: new Date('2026-12-03T10:00:00Z') });
        await page.clock.pauseAt(new Date('2026-12-03T10:00:01Z'));
        await page.evaluate(() => {
            globalThis.__ux.responses.enqueue_playlist = { jobs: [], skipped_count: 0 };
            globalThis.__ux.hold('enqueue_playlist');
        });
        const playlist = 'https://youtube.com/playlist?list=PL_ux_info';
        await input.fill(playlist);
        assert(await info.isDisabled(), 'Playlist metadata action must be disabled before the debounce');
        await input.press('Meta+i');
        assert.equal(await count(), 0, 'Metadata shortcut must not enqueue the playlist');
        await page.clock.runFor(650);
        assert.equal(await count(), 1, 'Pasting a playlist must still enqueue it automatically once');
        assert(await info.isDisabled());
        assert(await page.locator('#startDownloadBtn').isDisabled());
        await page.evaluate(() => globalThis.__ux.release('enqueue_playlist'));
        await page.clock.runFor(50);
        assert.equal(await input.inputValue(), playlist, 'An empty playlist response must leave the URL available');
        assert(await info.isDisabled(), 'A completed import must not enable metadata for a retained playlist');
        await input.press('Meta+i');
        await page.clock.runFor(650);
        assert.equal(await count(), 1, 'Metadata shortcut must not repeat a completed playlist import');

        await input.fill('https://example.com/ux-single-video');
        assert(await info.isEnabled(), 'Normal URLs must retain the existing metadata action');
        await page.evaluate(() => {
            globalThis.__ux.failures.enqueue_playlist = 'Synthetic playlist rejection';
        });
        const watchPlaylist = `${videos[0].url}&list=PL_ux_retry&t=90`;
        await input.fill(watchPlaylist);
        assert(await info.isDisabled(), 'Watch URLs containing a playlist must use the same guard');
        await page.clock.runFor(650);
        assert.equal(await count(), 2);
        assert.equal(await input.inputValue(), watchPlaylist);
        assert.match(await page.locator('#playlistImportStatus').textContent(), /Could not load the playlist/);
        assert(await page.locator('#startDownloadBtn').isEnabled(), 'Queue must remain available for playlist retries');
        await page.evaluate(() => delete globalThis.__ux.failures.enqueue_playlist);
        await page.locator('#startDownloadBtn').click();
        await page.clock.runFor(50);
        assert.equal(await count(), 3, 'Queue must still retry a failed playlist');
        assert(await info.isDisabled());
        await input.press('Escape');
        assert(await info.isEnabled(), 'Clearing the playlist must restore metadata availability');
    },
    'queue-progress-layout': async page => {
        await page.setViewportSize({ width: 1000, height: 960 });
        await settle(page);
        await page.evaluate(() => {
            globalThis.__ux.responses.load_info = { title: 'Same short title', thumbnail: null };
            globalThis.__ux.emit('queue:update', {
                revision: 1,
                pending: ['first', 'second'].map(part => ({
                    id: `ux-progress-${part}`,
                    url: `https://example.com/ux-progress-${part}`,
                    title: part === 'first' ? 'First' : 'Second',
                    format: 'bestvideo+bestaudio/best',
                    filename_suffix: '_best',
                })),
                active: null,
                interrupted: [],
            });
        });
        const first = page.locator('[data-job-id="ux-progress-first"]');
        await first.waitFor();
        await settle(page);
        assert.equal(await first.locator('.pinefetch-queue-thumb').count(), 0);
        assert.equal(await first.locator('.pinefetch-no-media').count(), 1);
        const measure = () =>
            page.evaluate(() => ({
                height: globalThis.document.querySelector('[data-job-id="ux-progress-first"]').getBoundingClientRect()
                    .height,
                nextY: globalThis.document.querySelector('[data-job-id="ux-progress-second"]').getBoundingClientRect()
                    .y,
            }));
        const queued = await measure();
        assert(await first.locator('.oj-progress').isHidden());
        await page.evaluate(() => {
            globalThis.__ux.emit('download:state', { id: 'ux-progress-first', state: 'downloading' });
            globalThis.__ux.emit('download:progress', { id: 'ux-progress-first', percent: 25 });
        });
        await page.waitForFunction(
            () => globalThis.document.querySelector('[data-job-id="ux-progress-first"] progress')?.value === 25
        );
        assert(await first.locator('progress').isVisible());
        const downloading = await measure();
        assert(Math.abs(downloading.height - queued.height) < 0.5, 'Starting progress must preserve the card height');
        assert(Math.abs(downloading.nextY - queued.nextY) < 0.5, 'Starting progress must not move the next card');
        await page.evaluate(() => globalThis.__ux.emit('download:progress', { id: 'ux-progress-first', percent: 73 }));
        await page.waitForFunction(
            () => globalThis.document.querySelector('[data-job-id="ux-progress-first"] progress')?.value === 73
        );
        await page.evaluate(() =>
            globalThis.__ux.emit('download:state', { id: 'ux-progress-first', state: 'transcribing' })
        );
        await first.locator('.oj-progress-indeterminate').waitFor();
        assert.equal(await first.locator('.oj-progress-indeterminate').getAttribute('role'), 'progressbar');
        const error = 'This media could not be processed. Check access to the source file and try again. '.repeat(12);
        await page.evaluate(
            error => globalThis.__ux.emit('download:state', { id: 'ux-progress-first', state: 'error', error }),
            error
        );
        const message = first.locator('.pinefetch-queue-error');
        await message.waitFor();
        assert.equal(await message.textContent(), error);
        assert(await message.evaluate(element => element.scrollHeight <= element.clientHeight + 1));
        const failed = await measure();
        assert(failed.height > queued.height + 40, 'Long errors must be able to grow the card');
        assert(failed.nextY > queued.nextY + 40, 'The next card must follow naturally expanded error text');
    },
    'queue-thumbnail-layout': async page => {
        await page.setViewportSize({ width: 1000, height: 960 });
        await settle(page);
        const urls = {
            image: 'https://www.tiktok.com/@fixture/video/7421234567890123456',
            empty: 'https://www.tiktok.com/@fixture/video/7421234567890123457',
            failure: 'https://www.tiktok.com/@fixture/video/7421234567890123458',
        };
        await page.evaluate(
            ({ urls, image, fallbackUrl }) => {
                globalThis.__ux.responses.load_info = ({ url }) => {
                    if (url === urls.failure) throw new Error('Synthetic thumbnail lookup failure');
                    return { title: 'Same short title', thumbnail: url === urls.image ? image : null };
                };
                globalThis.__ux.hold('load_info');
                globalThis.__ux.emit('queue:update', [
                    {
                        id: 'ux-thumbnail-image',
                        url: urls.image,
                        title: 'First',
                        format: 'bestvideo+bestaudio/best',
                        filename_suffix: '_best',
                    },
                    {
                        id: 'ux-thumbnail-second',
                        url: fallbackUrl,
                        title: 'Second',
                        format: 'bestvideo+bestaudio/best',
                        filename_suffix: '_best',
                    },
                ]);
            },
            { urls, image: videos[0].thumbnail, fallbackUrl: videos[0].url }
        );
        const first = page.locator('[data-job-id="ux-thumbnail-image"]');
        const calls = url =>
            page.evaluate(
                url =>
                    globalThis.__ux.calls.filter(call => call.command === 'load_info' && call.args.url === url).length,
                url
            );
        await first.locator('.pinefetch-queue-thumb').waitFor();
        await settle(page);
        assert.equal(await calls(urls.image), 1);
        assert.equal(await calls(videos[0].url), 0, 'A YouTube fallback thumbnail must not trigger hydration');
        const measure = () =>
            page.evaluate(() => ({
                width: globalThis.document
                    .querySelector('[data-job-id="ux-thumbnail-image"] .pinefetch-queue-content')
                    .getBoundingClientRect().width,
                height: globalThis.document.querySelector('[data-job-id="ux-thumbnail-image"]').getBoundingClientRect()
                    .height,
                nextY: globalThis.document.querySelector('[data-job-id="ux-thumbnail-second"]').getBoundingClientRect()
                    .y,
            }));
        const pending = await measure();
        await page.evaluate(() => globalThis.__ux.release('load_info'));
        await page.waitForFunction(
            () =>
                globalThis.document.querySelector('[data-job-id="ux-thumbnail-image"] .pinefetch-queue-thumb')?.style
                    .backgroundImage
        );
        await settle(page);
        const loaded = await measure();
        for (const key of Object.keys(pending))
            assert(Math.abs(pending[key] - loaded[key]) < 0.5, `Thumbnail arrival changed ${key}`);
        assert.equal(await calls(urls.image), 1);

        for (const kind of ['empty', 'failure']) {
            const id = `ux-thumbnail-${kind}`;
            await page.evaluate(
                ({ id, url }) => {
                    globalThis.__ux.hold('load_info');
                    globalThis.__ux.emit('queue:update', [
                        { id, url, title: 'Short', format: 'bestvideo+bestaudio/best', filename_suffix: '_best' },
                    ]);
                },
                { id, url: urls[kind] }
            );
            const card = page.locator(`[data-job-id="${id}"]`);
            await card.locator('.pinefetch-queue-thumb').waitFor();
            assert.equal(await calls(urls[kind]), 1);
            await page.evaluate(() => globalThis.__ux.release('load_info'));
            await card.locator('.pinefetch-queue-thumb').waitFor({ state: 'detached' });
            assert.equal(await card.locator('.pinefetch-no-media').count(), 1);
            await page.evaluate(
                ({ id, url }) =>
                    globalThis.__ux.emit('queue:update', [
                        { id, url, title: 'Short', format: 'bestvideo+bestaudio/best', filename_suffix: '_best' },
                    ]),
                { id, url: urls[kind] }
            );
            await settle(page);
            assert.equal(await card.locator('.pinefetch-queue-thumb').count(), 0);
            assert.equal(
                await calls(urls[kind]),
                1,
                'A completed empty or failed lookup must not be retried on rerender'
            );
        }
    },
    'tags-loading-layout': async page => {
        await page.setViewportSize({ width: 1000, height: 960 });
        await page.evaluate(async () => {
            const history = await globalThis.__TAURI__.core.invoke('get_history', { offset: 0, limit: 20 });
            const entries = history.entries.map((entry, index) => ({ ...entry, title: `Audit clip ${index + 1}` }));
            const tag = {
                id: '11111111-1111-4111-8111-111111111111',
                name: 'Research',
                description: 'Saved research',
                color: '#35C9A5',
                created_at: 1,
                updated_at: 1,
                content_count: entries.length,
                account_count: 1,
            };
            const accounts = [
                {
                    history_entry_id: entries[0].id,
                    uploader: 'UX Fixture Creator',
                    source: 'youtube',
                    content_count: entries.length,
                    identity_verified: true,
                    latest_at: entries[0].created_at,
                },
            ];
            const result = rows => ({ entries: rows, total_count: rows.length, has_more: false, next_cursor: null });
            globalThis.__ux.responses.list_tags = [tag];
            globalThis.__ux.responses.get_tag = tag;
            globalThis.__ux.responses.get_tag_content = args =>
                result(entries.filter(entry => entry.title.toLowerCase().includes((args.query || '').toLowerCase())));
            globalThis.__ux.responses.get_tag_accounts = args =>
                result(
                    accounts.filter(account =>
                        account.uploader.toLowerCase().includes((args.query || '').toLowerCase())
                    )
                );
        });
        await page.locator('#viewTagsBtn').click();
        await page.getByRole('button', { name: 'Open tag Research', exact: true }).click();
        const content = page.locator('[data-tags-content] .pinefetch-history-item');
        const accounts = page.locator('[data-tags-accounts] .pinefetch-tag-account');
        const feedback = page.locator('[data-tags-feedback]');
        const status = page.locator('[data-tags-status]');
        const retry = page.locator('[data-tags-retry]');
        await content.first().waitFor();
        await feedback.waitFor({ state: 'hidden' });
        assert.equal(await page.locator('[data-tags-scroll] > [data-tags-feedback]').count(), 1);
        assert.equal(await status.getAttribute('role'), 'status');
        const positions = () =>
            page.evaluate(() => {
                const bounds = selector => globalThis.document.querySelector(selector).getBoundingClientRect();
                return {
                    tabs: bounds('[data-tags-toolbar] [role=tablist]').y,
                    search: bounds('#tagsQuery').y,
                    toolbarBottom: bounds('[data-tags-toolbar]').bottom,
                    feedback: bounds('[data-tags-feedback]').y,
                };
            });
        const stable = async (before, state) => {
            await settle(page);
            const current = await positions();
            for (const control of ['tabs', 'search'])
                assert(Math.abs(current[control] - before[control]) < 0.5, `${control} moved during ${state}`);
            if (await feedback.isVisible())
                assert(current.feedback >= current.toolbarBottom, 'Tag feedback must remain below tabs and search');
        };
        await settle(page);
        const initial = await positions();
        await page.evaluate(() => globalThis.__ux.hold('get_tag_content'));
        await page.locator('#tagsQuery').fill('Audit');
        await page.waitForFunction(() =>
            globalThis.__ux.calls.some(call => call.command === 'get_tag_content' && call.args.query === 'Audit')
        );
        await feedback.waitFor({ state: 'visible' });
        assert.equal(await status.textContent(), 'Loading tags…');
        await stable(initial, 'held content search');
        await page.evaluate(() => globalThis.__ux.release('get_tag_content'));
        await feedback.waitFor({ state: 'hidden' });
        assert.equal(await content.count(), 2);
        await stable(initial, 'completed content search');

        await page.evaluate(() => globalThis.__ux.hold('get_tag_accounts'));
        await page.locator('#tagAccountsTab').click();
        await page.waitForFunction(() => globalThis.__ux.calls.some(call => call.command === 'get_tag_accounts'));
        await feedback.waitFor({ state: 'visible' });
        assert.equal(await status.textContent(), 'Loading tags…');
        await stable(initial, 'held Accounts tab');
        await page.evaluate(() => globalThis.__ux.release('get_tag_accounts'));
        await feedback.waitFor({ state: 'hidden' });
        await accounts.waitFor();
        await stable(initial, 'completed Accounts tab');

        await page.evaluate(() => {
            globalThis.__ux.failures.get_tag_accounts = 'Synthetic account search failure';
        });
        await page.locator('#tagsQuery').fill('UX');
        await page.waitForFunction(() =>
            globalThis.document
                .querySelector('[data-tags-status]')
                .textContent.includes('Synthetic account search failure')
        );
        assert(await feedback.isVisible());
        assert(await retry.isVisible());
        assert(await retry.isEnabled());
        await stable(initial, 'failed account search');
        const callsBeforeRetry = await page.evaluate(() => globalThis.__ux.calls.length);
        await page.evaluate(() => {
            delete globalThis.__ux.failures.get_tag_accounts;
            globalThis.__ux.hold('get_tag_accounts');
        });
        await retry.click();
        await page.waitForFunction(
            start => globalThis.__ux.calls.slice(start).some(call => call.command === 'get_tag_accounts'),
            callsBeforeRetry
        );
        assert(await feedback.isVisible());
        assert.equal(await status.textContent(), 'Loading tags…');
        await stable(initial, 'held retry');
        await page.evaluate(() => globalThis.__ux.release('get_tag_accounts'));
        await feedback.waitFor({ state: 'hidden' });
        assert.equal(await accounts.count(), 1);
        await stable(initial, 'successful retry');
    },
    'reference-import-folder': async page => {
        const folder = page.locator('#outputDir');
        const folderControls = [folder, page.locator('#pickDirBtn'), page.locator('#openFolderBtn')];
        const savedFolder = await folder.inputValue();
        assert(savedFolder, 'The fixture must start with a saved download folder');
        const callsBefore = await page.evaluate(() => globalThis.__ux.calls.length);
        const checkFolder = async disabled => {
            for (const control of folderControls) assert.equal(await control.isDisabled(), disabled);
            assert.equal(await folder.inputValue(), savedFolder);
        };
        for (const width of [1000, 1400]) {
            await page.setViewportSize({ width, height: 960 });
            await page.locator('#sourceLocal').check();
            await page.locator('input[name="localStorage"][value="copy"]').check();
            await checkFolder(false);
            await page.locator('input[name="localStorage"][value="reference"]').check();
            await checkFolder(true);

            await page.locator('#viewSettingsBtn').click();
            await page.locator('#viewDownloadBtn').click();
            assert(await page.locator('#sourceLocal').isChecked());
            assert(await page.locator('input[name="localStorage"][value="reference"]').isChecked());
            await checkFolder(true);

            await page.locator('input[name="localStorage"][value="copy"]').check();
            await checkFolder(false);
            await page.locator('input[name="localStorage"][value="reference"]').check();
            await page.locator('#sourceOnline').check();
            assert(await page.locator('input[name="localStorage"][value="reference"]').isChecked());
            await checkFolder(false);
            await page.locator('#viewSettingsBtn').click();
            await page.locator('#viewDownloadBtn').click();
            await checkFolder(false);
        }

        await page.evaluate(() => {
            globalThis.__ux.responses.pick_media_files = ['/fixture/reference-clip.mp4'];
            globalThis.__ux.responses.inspect_local_media = args =>
                args.paths.map(path => ({
                    path,
                    filename: 'reference-clip.mp4',
                    media_type: 'video',
                    file_size_bytes: 4096,
                    error: null,
                }));
            globalThis.__ux.responses.enqueue_local_import = [];
        });
        await page.locator('#sourceLocal').check();
        await checkFolder(true);
        await page.locator('#localMediaBrowseBtn').click();
        await page.waitForFunction(() => !globalThis.document.getElementById('localMediaImportBtn').disabled);
        await page.locator('#localMediaImportBtn').click();
        await page.waitForFunction(() =>
            globalThis.document.getElementById('localMediaImportStatus').textContent.includes('1 file added')
        );
        const requests = await page.evaluate(start => globalThis.__ux.calls.slice(start), callsBefore);
        assert.deepEqual(
            requests.filter(call => call.command === 'enqueue_local_import').map(call => call.args.request),
            [
                {
                    paths: ['/fixture/reference-clip.mp4'],
                    storage: 'reference',
                    output_dir: savedFolder,
                    transcribe: false,
                    ocr: false,
                },
            ]
        );
        assert.deepEqual(
            requests.filter(call => call.command === 'patch_config'),
            [],
            'Source and storage changes must not rewrite the saved folder'
        );
        assert.equal(await page.evaluate(() => globalThis.__ux.config.default_output_dir), savedFolder);
        await checkFolder(true);

        // Reference storage must still forward explicitly selected processing options.
        await page.evaluate(() => {
            globalThis.__ux.responses.pick_media_files = ['/fixture/processed-reference.mp4'];
        });
        await page.locator('#localMediaBrowseBtn').click();
        await page.waitForFunction(() => !globalThis.document.getElementById('localMediaImportBtn').disabled);
        await page.locator('#localMediaTranscribe').check();
        await page.locator('#localMediaOcr').check();
        await page.locator('#localMediaImportBtn').click();
        await page.waitForFunction(
            () => globalThis.__ux.calls.filter(call => call.command === 'enqueue_local_import').length === 2
        );
        assert.deepEqual(
            await page.evaluate(
                () => globalThis.__ux.calls.findLast(call => call.command === 'enqueue_local_import').args.request
            ),
            {
                paths: ['/fixture/processed-reference.mp4'],
                storage: 'reference',
                output_dir: savedFolder,
                transcribe: true,
                ocr: true,
            }
        );
        await checkFolder(true);
    },
    'keyword-source-label': async page => {
        await page.evaluate(() => {
            globalThis.__ux.responses.get_history_keywords = {
                sources: { transcript: true, ocr_frames: 1, ocr_legacy: false, captions: 0, subtitle_languages: {} },
                terms: [
                    { term: 'Nintendo', transcript: 4, ocr: 2, captions: 0, total: 6, sources: 2 },
                    { term: 'TranscriptOnly', transcript: 5, ocr: 0, captions: 0, total: 5, sources: 1 },
                ],
            };
        });
        await openDetails(page);
        await page.locator('#historyKeywordsTab').click();
        const rows = page.locator('#historyKeywordsRows tr');
        const trigger = page.locator('#historyKeywordsSourceTrigger');
        const menu = page.locator('#historyKeywordsSourceMenu');
        const select = async label => {
            await trigger.click();
            await menu.getByRole('menuitemradio', { name: label, exact: true }).click();
            await menu.waitFor({ state: 'hidden' });
        };
        await rows.first().waitFor();
        assert.equal(await rows.count(), 2);
        await select('In all available sources');
        assert.equal(await page.locator('#historyKeywordsSourceValue').textContent(), 'In all available sources');
        assert.equal(await menu.locator('[aria-checked="true"]').getAttribute('data-oj-value'), 'shared');
        assert.deepEqual(await rows.locator('th').allTextContents(), ['Nintendo']);
        await select('All keywords');
        assert.deepEqual(await rows.locator('th').allTextContents(), ['Nintendo', 'TranscriptOnly']);

        await page.evaluate(() => {
            const result = globalThis.__ux.responses.get_history_keywords;
            result.sources.subtitle_languages.en = 1;
            Object.assign(result.terms[0], {
                subtitles: 2,
                subtitle_languages: { en: 2 },
                total: 8,
                sources: 3,
            });
        });
        await page.locator('#historyKeywordsRefreshBtn').click();
        await page.locator('#historyKeywordsTable [data-keyword-language="en"]').waitFor();
        await select('In all available sources');
        assert.deepEqual(await rows.locator('th').allTextContents(), ['Nintendo']);
        await select('Creator subtitles · en');
        assert.deepEqual(await rows.locator('th').allTextContents(), ['Nintendo']);
        await select('All keywords');
        assert.equal(await rows.count(), 2);
    },
    'social-button-layout': async page => {
        await page.setViewportSize({ width: 1000, height: 960 });
        await page.evaluate(() => {
            const snapshot = {
                history_entry_id: 'history-1',
                fetched_at: 1700000000000,
                fetchary_version: 'fixture',
                data: {
                    platform: 'youtube',
                    status: 'available',
                    metrics: { views: 12345, likes: 0 },
                    sources: { views: { approximate: true } },
                    unavailable: {},
                },
            };
            globalThis.__ux.responses.get_history_social_insights = null;
            globalThis.__ux.responses.load_history_social_insights = snapshot;
            globalThis.__ux.responses.load_history_account_insights = {
                ...structuredClone(snapshot),
                source: 'youtube',
                profile_url: 'https://www.youtube.com/@fixture',
                data: {
                    ...structuredClone(snapshot.data),
                    kind: 'channel',
                    metrics: { subscribers: 12500 },
                    sources: { subscribers: { approximate: true } },
                },
            };
        });
        const checkButton = async ({ selector, metricsSelector, command, metric }) => {
            const button = page.locator(selector);
            const metrics = page.locator(metricsSelector);
            const geometry = () =>
                button.evaluate(element => {
                    const { x, width } = element.getBoundingClientRect();
                    return { x, width };
                });
            const stable = async (before, state) => {
                await settle(page);
                const current = await geometry();
                for (const dimension of ['x', 'width'])
                    assert(
                        Math.abs(current[dimension] - before[dimension]) < 0.5,
                        `${selector} ${dimension} changed during ${state}`
                    );
            };
            await page.waitForFunction(selector => !globalThis.document.querySelector(selector).disabled, selector);
            assert.equal((await button.textContent()).trim(), 'Load Social Insights');
            await settle(page);
            const initial = await geometry();
            await page.evaluate(command => globalThis.__ux.hold(command), command);
            await button.click();
            assert.equal(await button.getAttribute('aria-busy'), 'true');
            assert(await button.isDisabled());
            assert.equal((await button.textContent()).trim(), 'Load Social Insights');
            await stable(initial, 'initial load');
            await page.evaluate(command => globalThis.__ux.release(command), command);
            await page.waitForFunction(
                selector => globalThis.document.querySelector(selector).getAttribute('aria-busy') === 'false',
                selector
            );
            assert(await button.isEnabled());
            assert.equal((await button.textContent()).trim(), 'Refresh Social Insights');
            const savedMetrics = await metrics.innerText();
            assert(savedMetrics.length > 0);
            const beforeRefresh = await geometry();
            await page.evaluate(
                ({ command, metric }) => {
                    globalThis.__ux.responses[command].data.metrics[metric] = 23456;
                    globalThis.__ux.hold(command);
                },
                { command, metric }
            );
            await button.click();
            assert.equal(await button.getAttribute('aria-busy'), 'true');
            assert(await button.isDisabled());
            assert.equal((await button.textContent()).trim(), 'Refresh Social Insights');
            assert.equal(await metrics.innerText(), savedMetrics, 'Saved metrics must remain visible during refresh');
            await stable(beforeRefresh, 'held refresh');
            await page.evaluate(command => globalThis.__ux.release(command), command);
            await page.waitForFunction(
                selector => globalThis.document.querySelector(selector).getAttribute('aria-busy') === 'false',
                selector
            );
            assert(await button.isEnabled());
            assert.equal((await button.textContent()).trim(), 'Refresh Social Insights');
            assert.match((await metrics.innerText()).replace(/\D/g, ''), /23456/);
            await stable(beforeRefresh, 'completed refresh');
        };
        await openDetails(page);
        await page.locator('#historySocialTab').click();
        await checkButton({
            selector: '#historySocialLoadBtn',
            metricsSelector: '#historySocialMetrics',
            command: 'load_history_social_insights',
            metric: 'views',
        });
        await page.locator('#historyDetailsCreatorBtn').click();
        await page.locator('#historyAccountView').waitFor({ state: 'visible' });
        await checkButton({
            selector: '#historyAccountSocialLoadBtn',
            metricsSelector: '#historyAccountSocialMetrics',
            command: 'load_history_account_insights',
            metric: 'subscribers',
        });
    },
    'transcription-save-feedback': async page => {
        await page.locator('#viewSettingsBtn').click();
        await page.locator('#settingsDownloadsTab').click();
        const status = page.locator('#settingsSaveStatus');
        const selectModel = async value => {
            const before = await page.evaluate(() => globalThis.__ux.calls.length);
            await page.locator('#fasterWhisperModelTrigger').click();
            await page.locator(`#fasterWhisperModelMenu [data-oj-value="${value}"]`).click();
            await page.waitForFunction(
                ({ before, value }) =>
                    globalThis.__ux.calls
                        .slice(before)
                        .some(
                            call => call.command === 'patch_config' && call.args.changes.faster_whisper_model === value
                        ),
                { before, value }
            );
        };
        await page.evaluate(() => globalThis.__ux.hold('patch_config'));
        await selectModel('small');
        assert.equal(await status.textContent(), 'Saving changes…');
        assert.equal(await page.evaluate(() => globalThis.__ux.config.faster_whisper_model), 'base');
        await page.evaluate(() => globalThis.__ux.release('patch_config'));
        await page.waitForFunction(
            () =>
                globalThis.document.getElementById('settingsSaveStatus').textContent === 'Saved for new transcriptions.'
        );
        assert.equal(await page.evaluate(() => globalThis.__ux.config.faster_whisper_model), 'small');
        assert.equal(await page.locator('#fasterWhisperModelValue').textContent(), 'Balanced (small)');

        await page.evaluate(() => {
            globalThis.__ux.failures.patch_config = 'Synthetic transcription setting failure';
            globalThis.__ux.hold('patch_config');
        });
        await selectModel('medium');
        assert.equal(await status.textContent(), 'Saving changes…');
        await page.evaluate(() => globalThis.__ux.release('patch_config'));
        await page.waitForFunction(() =>
            globalThis.document
                .getElementById('settingsSaveStatus')
                .textContent.includes('Synthetic transcription setting failure')
        );
        assert.match(await status.textContent(), /Could not save changes/);
        assert.doesNotMatch(await status.textContent(), /Saved for new/);
        assert(await status.evaluate(node => node.classList.contains('oj-status-error')));
        assert.equal(await page.locator('#fasterWhisperModelValue').textContent(), 'Balanced (small)');
        assert.equal(await page.evaluate(() => globalThis.__ux.config.faster_whisper_model), 'small');

        await page.evaluate(() => delete globalThis.__ux.failures.patch_config);
        const previousIdImport = await page.locator('#idImportEnabled').isChecked();
        await page.locator('#idImportEnabled').click();
        await page.waitForFunction(
            expected =>
                globalThis.__ux.config.id_import_enabled === expected &&
                globalThis.document.getElementById('settingsSaveStatus').textContent === 'Saved for new downloads.',
            !previousIdImport
        );
        assert.equal(await status.evaluate(node => node.classList.contains('oj-status-error')), false);
        assert.equal(await page.evaluate(() => globalThis.__ux.config.faster_whisper_model), 'small');
    },
    'browser-import-actions': async page => {
        await page.evaluate(() => {
            const ui = globalThis.__ux;
            ui.importState = {
                settings: { server_enabled: true, host: '127.0.0.1', port: 2255 },
                server_status: { status: 'running', url: 'http://127.0.0.1:2255' },
                secrets: [],
            };
            ui.holdOverviewOnce = true;
            ui.responses.get_link_dump_overview = () => {
                const snapshot = structuredClone(ui.importState);
                if (!ui.holdOverviewOnce) return snapshot;
                ui.holdOverviewOnce = false;
                return new Promise(resolve => {
                    ui.releaseOverview = () => {
                        ui.releaseOverview = null;
                        resolve(snapshot);
                    };
                });
            };
            ui.responses.update_link_dump_settings = ({ patch }) => {
                Object.assign(ui.importState.settings, patch);
                ui.importState.server_status.url = `http://127.0.0.1:${patch.port}`;
                const snapshot = structuredClone(ui.importState);
                if (!ui.holdServerReplyOnce) return snapshot;
                ui.holdServerReplyOnce = false;
                return new Promise(resolve => {
                    ui.releaseServerReply = () => {
                        ui.releaseServerReply = null;
                        resolve(snapshot);
                    };
                });
            };
            ui.responses.restart_link_dump_server = () => ui.importState.server_status;
            ui.responses.create_link_dump_secret = ({ name }) => {
                const id = `fixture-secret-${ui.importState.secrets.length + 1}`;
                ui.importState.secrets.push({ id, name, status: 'active', created_at: '2026-12-04 10:00:00' });
                return { secret: id };
            };
            ui.responses.revoke_link_dump_secret = ({ id }) => {
                ui.importState.secrets.find(secret => secret.id === id).status = 'revoked';
                return ui.importState.secrets;
            };
            ui.responses.delete_link_dump_secret = ({ id }) => {
                ui.importState.secrets = ui.importState.secrets.filter(secret => secret.id !== id);
                return ui.importState.secrets;
            };
            Object.defineProperty(globalThis.navigator, 'clipboard', {
                configurable: true,
                value: {
                    writeText: async text => {
                        (ui.copyCalls ||= []).push(text);
                        if (ui.holdCopy) {
                            ui.holdCopy = false;
                            await new Promise((resolve, reject) => {
                                ui.releaseCopy = fail => {
                                    ui.releaseCopy = null;
                                    if (fail) reject(new Error('Synthetic stale clipboard failure'));
                                    else resolve();
                                };
                            });
                        }
                        ui.copied = text;
                    },
                },
            });
        });
        const count = command =>
            page.evaluate(command => globalThis.__ux.calls.filter(call => call.command === command).length, command);
        const port = page.locator('#linkDumpPort');
        const save = page.locator('#saveLinkDumpServerBtn');
        const restart = page.locator('#restartLinkDumpServerBtn');
        const generate = page.locator('#generateLinkDumpSecretBtn');
        const name = page.locator('#linkDumpSecretName');
        const copy = page.locator('#copyGeneratedLinkDumpSecretBtn');
        const secret = page.locator('#generatedLinkDumpSecret');
        const secretStatus = page.locator('#linkDumpSecretStatus');
        const serverStatus = page.locator('#linkDumpServerStatusText');
        const serverReady = () =>
            page.waitForFunction(() => !globalThis.document.getElementById('saveLinkDumpServerBtn').disabled);
        const secretReady = () =>
            page.waitForFunction(() => !globalThis.document.getElementById('generateLinkDumpSecretBtn').disabled);
        const generateSecret = async label => {
            await name.fill(label);
            await generate.click();
            await secretReady();
            return secret.inputValue();
        };
        await page.locator('#viewSettingsBtn').click();
        await page.locator('#settingsImportTab').click();
        await page.waitForFunction(() => typeof globalThis.__ux.releaseOverview === 'function');
        await port.fill('2256');
        await save.click();
        assert(await save.isDisabled());
        assert.equal(await count('update_link_dump_settings'), 0, 'Initial loading must finish before a mutation');
        await page.evaluate(() => globalThis.__ux.releaseOverview());
        await serverReady();
        await settle(page);
        assert.equal(await port.inputValue(), '2256', 'A late initial overview must not undo a saved port');

        await page.evaluate(() => {
            globalThis.__ux.hold('update_link_dump_settings');
            globalThis.__ux.failures.update_link_dump_settings = 'Synthetic server save failure';
        });
        await port.fill('2257');
        const saves = await count('update_link_dump_settings');
        const restarts = await count('restart_link_dump_server');
        await save.click();
        await page.waitForFunction(() => globalThis.document.getElementById('saveLinkDumpServerBtn').disabled);
        assert(await restart.isDisabled());
        assert(await port.isDisabled());
        assert(await page.locator('#linkDumpServerEnabled').isDisabled());
        await save.dispatchEvent('click');
        await restart.dispatchEvent('click');
        assert.equal(await count('update_link_dump_settings'), saves + 1);
        assert.equal(await count('restart_link_dump_server'), restarts);
        await page.evaluate(() => globalThis.__ux.release('update_link_dump_settings'));
        await serverReady();
        assert.match(await serverStatus.textContent(), /Synthetic server save failure/);
        assert.equal(await port.inputValue(), '2257');
        assert(await restart.isEnabled());
        assert(await port.isEnabled());
        await page.evaluate(() => delete globalThis.__ux.failures.update_link_dump_settings);
        await save.click();
        await serverReady();
        assert.equal(await page.evaluate(() => globalThis.__ux.importState.settings.port), 2257);

        await page.evaluate(() => {
            globalThis.__ux.hold('restart_link_dump_server');
            globalThis.__ux.failures.restart_link_dump_server = 'Synthetic restart failure';
        });
        await restart.click();
        await page.waitForFunction(() => globalThis.document.getElementById('restartLinkDumpServerBtn').disabled);
        await save.dispatchEvent('click');
        await restart.dispatchEvent('click');
        assert.equal(await count('update_link_dump_settings'), saves + 2);
        assert.equal(await count('restart_link_dump_server'), restarts + 1);
        await page.evaluate(() => globalThis.__ux.release('restart_link_dump_server'));
        await serverReady();
        assert.match(await serverStatus.textContent(), /Synthetic restart failure/);
        await page.evaluate(() => delete globalThis.__ux.failures.restart_link_dump_server);
        await restart.click();
        await serverReady();
        assert.equal(await serverStatus.textContent(), '');

        await page.evaluate(() => globalThis.__ux.hold('create_link_dump_secret'));
        await name.fill('First connection');
        await generate.click();
        await page.waitForFunction(() => globalThis.document.getElementById('generateLinkDumpSecretBtn').disabled);
        assert(await name.isDisabled());
        await generate.dispatchEvent('click');
        assert.equal(await count('create_link_dump_secret'), 1);
        await page.evaluate(() => globalThis.__ux.release('create_link_dump_secret'));
        await secretReady();
        const firstSecret = await secret.inputValue();
        await page.evaluate(() => {
            globalThis.__ux.failures.create_link_dump_secret = 'Synthetic generation failure';
        });
        await generate.click();
        await secretReady();
        assert.equal(await secret.inputValue(), firstSecret);
        assert.match(await secretStatus.textContent(), /Synthetic generation failure/);
        await page.evaluate(() => {
            delete globalThis.__ux.failures.create_link_dump_secret;
            globalThis.__ux.holdOverviewOnce = true;
        });
        await name.fill('Second connection');
        await generate.click();
        await page.waitForFunction(() => typeof globalThis.__ux.releaseOverview === 'function');
        await port.fill('2258');
        await save.click();
        await serverReady();
        await page.evaluate(() => globalThis.__ux.releaseOverview());
        await secretReady();
        assert.equal(await port.inputValue(), '2258', 'A secret-list refresh must not overwrite server settings');
        assert.equal(await page.locator('#linkDumpServerUrl').inputValue(), 'http://127.0.0.1:2258');

        await page.evaluate(() => {
            globalThis.__ux.holdServerReplyOnce = true;
        });
        await port.fill('2259');
        await save.click();
        await page.waitForFunction(() => typeof globalThis.__ux.releaseServerReply === 'function');
        await generateSecret('Third connection');
        assert.equal(await page.locator('.pinefetch-link-dump-secret-item').count(), 3);
        await page.evaluate(() => globalThis.__ux.releaseServerReply());
        await serverReady();
        assert.equal(
            await page.locator('.pinefetch-link-dump-secret-item').count(),
            3,
            'A server reply must retain newer connections'
        );

        for (const fail of [false, true]) {
            await page.evaluate(() => {
                globalThis.__ux.holdCopy = true;
            });
            await copy.click();
            await page.waitForFunction(() => typeof globalThis.__ux.releaseCopy === 'function');
            assert(await copy.isDisabled());
            assert.equal(await copy.getAttribute('aria-busy'), 'true');
            const copies = await page.evaluate(() => globalThis.__ux.copyCalls.length);
            await copy.dispatchEvent('click');
            assert.equal(await page.evaluate(() => globalThis.__ux.copyCalls.length), copies);
            const replacement = await generateSecret(`Replacement ${fail}`);
            await page.evaluate(fail => globalThis.__ux.releaseCopy(fail), fail);
            await page.waitForFunction(
                () => !globalThis.document.getElementById('copyGeneratedLinkDumpSecretBtn').disabled
            );
            assert.equal(await secret.inputValue(), replacement);
            assert(await page.locator('#generatedLinkDumpSecretPanel').isVisible());
            assert.equal(await secretStatus.textContent(), 'Secret generated.');
        }
        await page.evaluate(() => {
            globalThis.__ux.failCopyOnce = true;
            const write = globalThis.navigator.clipboard.writeText;
            globalThis.navigator.clipboard.writeText = async text => {
                if (globalThis.__ux.failCopyOnce) {
                    globalThis.__ux.failCopyOnce = false;
                    throw new Error('Synthetic current clipboard failure');
                }
                return write(text);
            };
        });
        const lastSecret = await secret.inputValue();
        await copy.click();
        await page.waitForFunction(
            () => !globalThis.document.getElementById('copyGeneratedLinkDumpSecretBtn').disabled
        );
        assert.equal(await secret.inputValue(), lastSecret);
        assert.match(await secretStatus.textContent(), /Synthetic current clipboard failure/);
        await copy.click();
        await page.locator('#generatedLinkDumpSecretPanel').waitFor({ state: 'hidden' });
        assert.equal(await secret.inputValue(), '');
        assert.equal(await page.evaluate(() => globalThis.__ux.copied), lastSecret);

        await page.evaluate(() => {
            globalThis.__ux.failures.get_link_dump_overview = 'Synthetic connection refresh failure';
        });
        const retainedSecret = await generateSecret('Refresh failure');
        assert(retainedSecret);
        assert.match(await secretStatus.textContent(), /Secret generated\. Connections could not be refreshed/);
        assert(await copy.isEnabled());
        await page.evaluate(() => delete globalThis.__ux.failures.get_link_dump_overview);

        const revocation = page
            .locator('.pinefetch-link-dump-secret-item')
            .first()
            .getByRole('button', { name: 'Revoke', exact: true });
        await page.evaluate(() => {
            globalThis.__ux.hold('revoke_link_dump_secret');
            globalThis.__ux.failures.revoke_link_dump_secret = 'Synthetic revoke failure';
        });
        await revocation.click();
        await page
            .getByRole('dialog', { name: 'Revoke connection?' })
            .getByRole('button', { name: 'Revoke', exact: true })
            .click();
        await page.waitForFunction(() => globalThis.document.getElementById('generateLinkDumpSecretBtn').disabled);
        const creations = await count('create_link_dump_secret');
        await generate.dispatchEvent('click');
        assert.equal(await count('create_link_dump_secret'), creations);
        assert(await revocation.isDisabled());
        await page.evaluate(() => globalThis.__ux.release('revoke_link_dump_secret'));
        await secretReady();
        assert.match(await secretStatus.textContent(), /Synthetic revoke failure/);
        assert(await revocation.isEnabled());
        await page.evaluate(() => delete globalThis.__ux.failures.revoke_link_dump_secret);
        await revocation.click();
        await page
            .getByRole('dialog', { name: 'Revoke connection?' })
            .getByRole('button', { name: 'Revoke', exact: true })
            .click();
        await page.waitForFunction(
            () => globalThis.document.getElementById('linkDumpSecretStatus').textContent === 'Connection revoked.'
        );
        await secretReady();
        assert.equal(
            await page.locator('.pinefetch-link-dump-secret-item').first().locator('.oj-badge').textContent(),
            'Revoked'
        );
        const deletion = page
            .locator('.pinefetch-link-dump-secret-item')
            .first()
            .getByRole('button', { name: 'Delete', exact: true });
        await page.evaluate(() => {
            globalThis.__ux.hold('delete_link_dump_secret');
            globalThis.__ux.failures.delete_link_dump_secret = 'Synthetic delete failure';
        });
        await deletion.click();
        await page
            .getByRole('dialog', { name: 'Delete connection?' })
            .getByRole('button', { name: 'Delete', exact: true })
            .click();
        await page.waitForFunction(() => globalThis.document.getElementById('generateLinkDumpSecretBtn').disabled);
        assert(await deletion.isDisabled());
        await page.evaluate(() => globalThis.__ux.release('delete_link_dump_secret'));
        await secretReady();
        assert.match(await secretStatus.textContent(), /Synthetic delete failure/);
        assert(await deletion.isEnabled());
        await page.evaluate(() => delete globalThis.__ux.failures.delete_link_dump_secret);
        await deletion.click();
        await page
            .getByRole('dialog', { name: 'Delete connection?' })
            .getByRole('button', { name: 'Delete', exact: true })
            .click();
        await page.waitForFunction(
            () => globalThis.document.getElementById('linkDumpSecretStatus').textContent === 'Connection deleted.'
        );
        await secretReady();
        assert.equal(await secretStatus.textContent(), 'Connection deleted.');
        assert.equal(await secret.inputValue(), retainedSecret);
    },
    'browser-import-status-copy': async page => {
        await page.locator('#viewSettingsBtn').click();
        await page.locator('#settingsImportTab').click();
        const panel = page.locator('#linkDumpServerPanel');
        const badge = page.locator('#linkDumpServerStatusBadge');
        const status = page.locator('#linkDumpServerStatusText');
        const description =
            'Browser extensions can send YouTube, TikTok, Instagram, Facebook, X, and Reddit links to this PineFetch instance.';
        const emitStatus = async (value, errorMessage = null) => {
            await page.evaluate(
                ({ value, errorMessage }) =>
                    globalThis.__ux.emit('link-dump:server-status', {
                        status: value,
                        url: 'http://127.0.0.1:2255',
                        error_message: errorMessage,
                    }),
                { value, errorMessage }
            );
        };
        const checkRunning = async () => {
            assert.equal(await badge.textContent(), 'Running');
            assert.equal(await status.textContent(), '');
            assert.equal(await status.evaluate(node => node.classList.contains('oj-status-error')), false);
            const text = (await panel.innerText()).replace(/\s+/g, ' ');
            assert.equal(text.split(description).length - 1, 1, 'The platform description must appear once');
        };
        await page.waitForFunction(
            () => globalThis.document.getElementById('linkDumpServerStatusBadge').textContent === 'Running'
        );
        assert.equal(await status.getAttribute('role'), 'status');
        assert.equal(await status.getAttribute('aria-live'), 'polite');
        for (const width of [1000, 1400]) {
            await page.setViewportSize({ width, height: 960 });
            await checkRunning();
            await emitStatus('error', 'Synthetic server bind failure');
            assert.equal(await badge.textContent(), 'Error');
            assert.equal(await status.textContent(), 'Synthetic server bind failure');
            assert(await status.isVisible());
            assert(await status.evaluate(node => node.classList.contains('oj-status-error')));
            await emitStatus('running');
            await checkRunning();
            await emitStatus('stopped');
            assert.equal(await badge.textContent(), 'Stopped');
            assert.equal(await status.textContent(), 'Link Dump Server is stopped.');
            assert(await status.isVisible());
            assert.equal(await status.evaluate(node => node.classList.contains('oj-status-error')), false);
            await emitStatus('running');
            await checkRunning();
        }
    },
    'browser-connection-copy': async page => {
        const panel = page.locator('#settingsBrowserPanel');
        const badge = page.locator('#browserAuthState');
        const connection = page.locator('#browserAuthConnection');
        const status = page.locator('#browserAuthStatus');
        const browser = page.locator('#browserAuthBrowser');
        const connect = page.locator('#connectBrowserAuthBtn');
        const disconnect = page.locator('#disconnectBrowserAuthBtn');
        const openBrowserSettings = async () => {
            await page.locator('#viewSettingsBtn').click();
            await page.locator('#settingsBrowserTab').click();
        };
        const assertUnconnected = async () => {
            assert.equal(await badge.textContent(), 'Not connected');
            assert.equal(await connection.textContent(), '');
            assert(await connection.isHidden());
            assert.equal(await status.textContent(), '');
            assert(await status.isHidden());
            assert(await disconnect.isDisabled());
        };
        const assertWarning = async () => {
            const text = (await panel.textContent()).replace(/\s+/g, ' ');
            assert.equal(text.split('YouTube sign-in: Not verified.').length - 1, 1);
            assert.doesNotMatch(text, /A successful check does not verify your sign-in/);
        };
        await openBrowserSettings();
        await assertUnconnected();
        await assertWarning();
        await page.evaluate(() => {
            globalThis.__ux.responses.check_youtube_cookie_access = {
                public_access: 'checked',
                authentication: 'not_verified',
            };
            globalThis.__ux.hold('check_youtube_cookie_access');
        });
        await browser.selectOption('firefox');
        await connect.click();
        await page.waitForFunction(() =>
            globalThis.__ux.calls.some(
                call => call.command === 'check_youtube_cookie_access' && call.args.browser === 'firefox'
            )
        );
        assert.equal(await badge.textContent(), 'Checking…');
        assert.match(await status.textContent(), /Checking public YouTube access/);
        assert(await status.isVisible());
        assert(await browser.isDisabled());
        assert(await connect.isDisabled());
        await page.evaluate(() => globalThis.__ux.release('check_youtube_cookie_access'));
        await page.waitForFunction(
            () => globalThis.document.getElementById('browserAuthState').textContent === 'Public access checked'
        );
        assert.equal(await connection.textContent(), 'Firefox · New YouTube requests');
        assert(await connection.isVisible());
        assert.equal(await status.textContent(), '');
        assert(await status.isHidden());
        assert(await disconnect.isEnabled());
        assert.equal(await page.evaluate(() => globalThis.__ux.config.youtube_cookie_browser), 'firefox');
        await assertWarning();

        await page.reload();
        await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
        await openBrowserSettings();
        assert.equal(await badge.textContent(), 'Browser saved');
        assert.equal(await connection.textContent(), 'Firefox · New YouTube requests');
        assert.equal(await status.textContent(), 'Public access has not been checked this session.');
        assert(await status.isVisible());
        await assertWarning();

        await page.evaluate(() => {
            globalThis.__ux.failures.check_youtube_cookie_access = 'PERMISSION_DENIED';
        });
        await browser.selectOption('chrome');
        await connect.click();
        await page.waitForFunction(
            () => globalThis.document.getElementById('browserAuthState').textContent === 'Check failed'
        );
        assert.match(await status.textContent(), /system denied access/);
        assert.match(await status.textContent(), /saved connection has not changed/);
        assert(await status.isVisible());
        assert(await status.evaluate(node => node.classList.contains('oj-status-error')));
        assert.equal(await connection.textContent(), 'Firefox · New YouTube requests');
        assert.equal(await page.evaluate(() => globalThis.__ux.config.youtube_cookie_browser), 'firefox');

        await page.evaluate(() => {
            globalThis.__ux.failures.check_youtube_cookie_access = 'Synthetic private browser profile detail';
        });
        await connect.click();
        await page.waitForFunction(() =>
            globalThis.document.getElementById('browserAuthStatus').textContent.includes('could not be completed')
        );
        assert.doesNotMatch(await panel.textContent(), /Synthetic private browser profile detail/);
        assert.doesNotMatch(await page.locator('#logBody').textContent(), /Synthetic private browser profile detail/);
        assert.equal(await connection.textContent(), 'Firefox · New YouTube requests');
        assert.equal(await page.evaluate(() => globalThis.__ux.config.youtube_cookie_browser), 'firefox');
        await disconnect.click();
        await page.waitForFunction(
            () => globalThis.document.getElementById('browserAuthState').textContent === 'Not connected'
        );
        await assertUnconnected();
        assert.equal(await page.evaluate(() => globalThis.__ux.config.youtube_cookie_browser), null);
        await assertWarning();
    },
    'subtitle-empty-copy': async page => {
        await openDetails(page);
        await page.locator('#historySubtitlesTab').click();
        const panel = page.locator('#historySubtitlesPanel');
        const status = page.locator('#historySubtitleStatus');
        const notice = page.locator('#historySubtitleNotice');
        const track = page.locator('#historySubtitleTrackSelect');
        assert.equal(await status.textContent(), 'No creator subtitles were saved for this video.');
        assert.equal(
            ((await panel.innerText()).match(/Automatically generated captions are excluded\./g) || []).length,
            1
        );
        assert(await page.locator('#historySubtitleTrackField').isHidden());
        assert(await page.locator('#historySubtitleCopyBtn').isDisabled());
        assert.equal(
            await page.evaluate(
                () => globalThis.__ux.calls.filter(call => call.command === 'get_history_subtitle').length
            ),
            0
        );

        await page.evaluate(async () => {
            const details = await globalThis.__TAURI__.core.invoke('get_history_details', { id: 'history-2' });
            const tracks = [
                { path: '/fixture/creator.en.vtt', language: 'en', format: 'vtt' },
                { path: '/fixture/creator.de.srt', language: 'de', format: 'srt' },
            ];
            globalThis.__ux.responses.get_history_details = { ...details, subtitles: tracks };
            globalThis.__ux.responses.get_history_subtitle = ({ path }) =>
                path === tracks[0].path
                    ? {
                          ...tracks[0],
                          file_available: false,
                          source_start_seconds: 61,
                          text: 'WEBVTT\n\n00:01:02.000 --> 00:01:04.000\nRetained creator speech.',
                      }
                    : {
                          ...tracks[1],
                          file_available: true,
                          source_start_seconds: 0,
                          text: '1\n00:00:02,000 --> 00:00:04,000\nGespeicherter Untertitel.',
                      };
        });
        await openDetails(page, 'history-2');
        await page.locator('#historySubtitlesTab').click();
        await page.locator('#historySubtitleText .pinefetch-text-entry').waitFor();
        assert.equal(await status.textContent(), '');
        assert(await page.locator('#historySubtitleTrackField').isVisible());
        assert.deepEqual(await track.locator('option').allTextContents(), ['en · VTT', 'de · SRT']);
        assert.equal(await page.locator('#historySubtitleText .oj-text').textContent(), 'Retained creator speech.');
        assert.equal(await page.locator('#historySubtitleText .pinefetch-text-time').textContent(), '00:01:02.000');
        assert.match(await notice.textContent(), /The subtitle file is missing\. Saved text is shown below\./);
        assert.match(
            await notice.textContent(),
            /Original timing is preserved\. A cut was requested at 61s in the full video; playback alignment may be approximate\./
        );
        assert(await notice.isVisible());
        assert(await page.locator('#historySubtitleCopyBtn').isEnabled());
        await track.selectOption('/fixture/creator.de.srt');
        await page.waitForFunction(() =>
            globalThis.document.querySelector('#historySubtitleText').textContent.includes('Gespeicherter Untertitel.')
        );
        assert.equal(await status.textContent(), '');
        assert(await notice.isHidden());
        assert.equal(await page.locator('#historySubtitleText .oj-text').textContent(), 'Gespeicherter Untertitel.');
        assert.equal(await page.locator('#historySubtitleText .pinefetch-text-time').textContent(), '00:00:02.000');
        assert.equal(
            ((await panel.innerText()).match(/Automatically generated captions are excluded\./g) || []).length,
            1
        );
    },
    'account-loading-copy': async page => {
        await page.setViewportSize({ width: 1000, height: 960 });
        const command = 'load_history_account_videos';
        await page.evaluate(command => {
            globalThis.__ux.responses[command] = {
                profile_url: 'https://www.youtube.com/@fixture',
                entries: [],
                has_more: false,
                next_offset: 0,
            };
        }, command);
        const account = page.locator('#historyAccountView');
        const button = page.locator('#historyAccountVideosBtn');
        const more = page.locator('#historyAccountMoreVideosBtn');
        const status = page.locator('#historyAccountVideosStatus');
        const title = page.locator('#historyAccountVideosStateTitle');
        const skeletons = page.locator('#historyAccountVideosLoading');
        const saved = page.locator('#historyAccountSavedList button');
        const remote = page.locator('#historyAccountRemoteList button');
        const openAccount = async () => {
            await openDetails(page);
            await page.locator('#historyDetailsCreatorBtn').click();
            await account.waitFor({ state: 'visible' });
            await saved.first().waitFor();
            await settle(page);
        };
        const geometry = target =>
            target.evaluate(element => {
                const { x, y, width, height } = element.getBoundingClientRect();
                return { x, y, width, height };
            });
        const stable = async (target, before) => {
            await settle(page);
            const current = await geometry(target);
            for (const dimension of ['x', 'y', 'width', 'height'])
                assert(Math.abs(current[dimension] - before[dimension]) < 0.5, `${dimension} changed while loading`);
        };
        const fetches = () =>
            page.evaluate(command => globalThis.__ux.calls.filter(call => call.command === command).length, command);
        const loading = async ({ label, populated = false }) => {
            assert.equal(await status.textContent(), 'Loading profile videos…');
            assert(await status.isVisible());
            assert.equal(((await account.innerText()).match(/Loading profile videos…/g) || []).length, 1);
            assert(await title.isHidden());
            assert.equal(await skeletons.isVisible(), !populated);
            if (!populated)
                assert.match(
                    await page.locator('#historyAccountVideosStateDescription').innerText(),
                    /keep reviewing saved downloads/
                );
            assert.equal((await button.textContent()).trim(), label);
            assert.equal(await button.getAttribute('aria-busy'), 'true');
            assert(await button.isDisabled());
            assert(await saved.first().isEnabled());
        };
        const release = async () => {
            await page.evaluate(command => globalThis.__ux.release(command), command);
            await page.waitForFunction(
                () =>
                    globalThis.document.querySelector('#historyAccountVideosBtn').getAttribute('aria-busy') === 'false'
            );
        };

        await openAccount();
        assert.equal((await button.textContent()).trim(), 'Browse videos');
        const beforeLoad = await geometry(button);
        await page.evaluate(command => globalThis.__ux.hold(command), command);
        await button.click();
        await loading({ label: 'Browse videos' });
        await stable(button, beforeLoad);
        assert.equal(await fetches(), 1);
        await openAccount();
        await loading({ label: 'Browse videos' });
        assert.equal(await fetches(), 1, 'Reopening an account must not start another pending video request');
        await release();
        assert(await status.isHidden(), 'A discarded response must clear its loading status');
        assert(await button.isEnabled());
        assert.equal((await button.textContent()).trim(), 'Browse videos');
        assert(await title.isVisible());

        await button.click();
        await page.waitForFunction(
            () =>
                globalThis.document.querySelector('#historyAccountVideosStateTitle').textContent ===
                'No public videos found'
        );
        assert(await title.isVisible());
        assert(await skeletons.isHidden());
        assert.equal(await remote.count(), 0);
        assert.equal(await fetches(), 2);

        await page.evaluate(command => {
            globalThis.__ux.failures[command] = 'Synthetic profile failure';
        }, command);
        await button.click();
        await page.waitForFunction(() =>
            globalThis.document.querySelector('#historyAccountVideosStatus').classList.contains('oj-status-error')
        );
        assert.equal(await title.textContent(), 'Profile videos are unavailable');
        assert(await title.isVisible());
        assert.equal((await button.textContent()).trim(), 'Try again');
        assert(await button.isEnabled());
        assert(await skeletons.isHidden());
        assert.equal(await fetches(), 3);

        await page.evaluate(command => {
            delete globalThis.__ux.failures[command];
            globalThis.__ux.responses[command] = {
                profile_url: 'https://www.youtube.com/@fixture',
                entries: [{ title: 'Public fixture one', url: 'https://example.com/public-one' }],
                has_more: true,
                next_offset: 1,
            };
            globalThis.__ux.hold(command);
        }, command);
        const beforeRetry = await geometry(button);
        await button.click();
        await loading({ label: 'Try again' });
        await stable(button, beforeRetry);
        await release();
        assert.equal(await remote.count(), 1);
        assert(await more.isVisible());
        assert.equal((await button.textContent()).trim(), 'Refresh videos');
        assert(await skeletons.isHidden());
        assert.equal(await fetches(), 4);

        await page.evaluate(command => {
            globalThis.__ux.responses[command] = {
                profile_url: 'https://www.youtube.com/@fixture',
                entries: [{ title: 'Public fixture two', url: 'https://example.com/public-two' }],
                has_more: false,
                next_offset: 2,
            };
            globalThis.__ux.hold(command);
        }, command);
        const beforeMore = await geometry(more);
        await more.click();
        await loading({ label: 'Refresh videos', populated: true });
        assert.equal((await more.textContent()).trim(), 'Load more videos');
        assert.equal(await more.getAttribute('aria-busy'), 'true');
        assert(await more.isDisabled());
        assert.equal(await remote.count(), 1);
        await stable(more, beforeMore);
        await release();
        assert.equal(await remote.count(), 2);
        assert(await more.isHidden());
        assert(await button.isEnabled());
        assert.equal(await fetches(), 5);
        assert.equal(
            await page.evaluate(
                command => globalThis.__ux.calls.filter(call => call.command === command).at(-1).args.offset,
                command
            ),
            1
        );
    },
    'social-section-heading': async page => {
        await openDetails(page);
        await page.locator('#historySocialTab').click();
        const panel = page.locator('#historySocialPanel');
        const button = page.locator('#historySocialLoadBtn');
        assert.equal(await page.locator('#historySocialTab').getAttribute('aria-selected'), 'true');
        assert.equal(await panel.getAttribute('aria-labelledby'), 'historySocialTab');
        assert.equal(await panel.getAttribute('role'), 'tabpanel');
        assert.equal(await panel.getByRole('heading', { name: 'Social Insights', exact: true }).count(), 0);
        assert.equal(
            (await panel.locator(':scope > p.oj-helper').innerText()).replace(/\s+/g, ' ').trim(),
            'Public metrics from the original video URL. Updated only when you load or refresh them.'
        );
        for (const width of [1000, 1400]) {
            await page.setViewportSize({ width, height: 960 });
            await settle(page);
            assert(await button.isVisible());
            const alignment = await panel.evaluate(panel => {
                const action = panel.querySelector('#historySocialLoadBtn').getBoundingClientRect();
                const bounds = panel.getBoundingClientRect();
                return {
                    panelRight: bounds.right,
                    buttonRight: action.right,
                    buttonLeft: action.left,
                    panelLeft: bounds.left,
                };
            });
            assert(
                Math.abs(alignment.panelRight - alignment.buttonRight) < 0.5,
                `${width}px action must remain right aligned`
            );
            assert(alignment.buttonLeft >= alignment.panelLeft, `${width}px action must fit the panel`);
        }
        await page.locator('#historyDetailsCreatorBtn').click();
        const account = page.locator('#historyAccountView');
        await account.waitFor({ state: 'visible' });
        const accountHeading = account.getByRole('heading', { name: 'Social Insights', exact: true });
        assert.equal(await accountHeading.count(), 1);
        assert(await accountHeading.isVisible());
        await openDetails(page);
        await page.locator('#historySocialTab').click();
        await button.waitFor({ state: 'visible' });
        assert.equal(await page.locator('#historySocialTab').getAttribute('aria-selected'), 'true');
    },
};

// Run all cases, or select names: node test/ux-audit-ui.mjs source-headers
const selected = process.argv.slice(2);
if (!selected.length) selected.push(...Object.keys(cases));
for (const name of selected) assert(Object.hasOwn(cases, name), `Unknown UX case: ${name}`);
const server = createDevServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
try {
    for (const engine of [chromium, webkit]) {
        const browser = await engine.launch();
        try {
            for (const name of selected) {
                const context = await browser.newContext({ viewport: { width: 1400, height: 960 } });
                try {
                    const page = await context.newPage();
                    page.setDefaultTimeout(5000);
                    const errors = [];
                    page.on('pageerror', error => errors.push(error.message));
                    await page.route('**/*', route =>
                        route.request().url().startsWith(origin) ? route.continue() : route.abort()
                    );
                    await page.addInitScript({
                        content: `(${installScreenshotBridge.toString()})(${JSON.stringify({ videos, version })});(${installUxController.toString()})();`,
                    });
                    await page.goto(origin);
                    await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
                    await page.evaluate(() => globalThis.document.fonts.ready);
                    await cases[name](page);
                    assert.deepEqual(errors, []);
                    if (artifacts) await page.screenshot({ path: join(artifacts, `${engine.name()}-${name}.png`) });
                    console.log(`[test:ux] ${engine.name()}: ${name} passed`);
                } catch (error) {
                    process.exitCode = 1;
                    await captureBrowserFailure(browser, origin, name);
                    console.error(`[test:ux] ${engine.name()}: ${name}: ${error.stack}`);
                } finally {
                    await context.close();
                }
            }
        } finally {
            await browser.close();
        }
    }
} finally {
    await new Promise(resolve => server.close(resolve));
}
