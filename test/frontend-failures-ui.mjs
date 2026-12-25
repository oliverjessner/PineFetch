import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';
import { captureBrowserFailure } from '../scripts/browser-failure.mjs';

// Desired product invariants, kept separate so a confirmed product failure does
// not prevent the existing UI suites from completing. No native work is started.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const installFailureFixture = name => {
    const invoke = globalThis.__TAURI__.core.invoke;
    const listen = globalThis.__TAURI__.event.listen;
    const listeners = new Map();
    const job = id => ({
        id,
        url: `https://example.com/${id}`,
        title: id,
        format: 'bestvideo+bestaudio/best',
        filename_suffix: '_best',
    });
    const snapshot = {
        revision: 1,
        pending: [job('waiting-a'), job('waiting-b')],
        active: null,
        interrupted: [],
    };
    if (name === 'queue-recovery-and-session-results') {
        snapshot.pending.push(job('session-result'));
        snapshot.interrupted.push({
            job: job('recovered-r'),
            output_path: '/fixture/retained.mp4',
            error: 'Interrupted fixture; output is retained.',
        });
    }
    const ui = {
        calls: [],
        navigationRejected: false,
        navigationSubscriptionRejected: false,
        rejectRemoval: null,
        pendingRemovals: {},
        holdQueueRead: false,
        failQueueRead: false,
        releaseQueueRead: null,
        saved: () => structuredClone(snapshot),
        emit: (event, payload) => {
            for (const handler of listeners.get(event) || []) handler({ payload: structuredClone(payload) });
        },
        finishRemoval: (id, success, committed = success) => {
            const pending = ui.pendingRemovals[id];
            if (!pending) throw new Error(`No pending fixture removal for ${id}`);
            delete ui.pendingRemovals[id];
            if (id === 'waiting-a') ui.rejectRemoval = null;
            if (committed) {
                snapshot.pending = snapshot.pending.filter(job => job.id !== id);
                snapshot.interrupted = snapshot.interrupted.filter(entry => entry.job.id !== id);
                snapshot.revision++;
                ui.emit('queue:update', snapshot);
                ui.emit('download:state', { id, state: 'cancelled' });
            }
            if (success) pending.resolve();
            else pending.reject(new Error('Synthetic removal failure'));
        },
        acceptAnotherJob: () => {
            snapshot.pending.push(job('waiting-c'));
            snapshot.revision++;
            ui.emit('queue:update', snapshot);
        },
        activateFirstJob: () => {
            const first = snapshot.pending.find(job => job.id === 'waiting-a');
            snapshot.pending = snapshot.pending.filter(job => job.id !== first.id);
            snapshot.active = { job: first, state: 'downloading' };
            snapshot.revision++;
            ui.emit('queue:update', snapshot);
        },
        finishSessionResult: () => {
            snapshot.pending = snapshot.pending.filter(job => job.id !== 'session-result');
            snapshot.revision++;
            ui.emit('download:state', { id: 'session-result', state: 'success', output_path: '/fixture/session.mp4' });
            ui.emit('queue:update', snapshot);
        },
    };
    globalThis.__failureUi = ui;
    globalThis.__TAURI__.event.listen = async (event, handler) => {
        if (event === 'navigation:requested' && name === 'startup-navigation-subscription-failure') {
            ui.navigationSubscriptionRejected = true;
            throw new Error('Synthetic optional navigation subscription failure');
        }
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(handler);
        const stop = await listen(event, handler);
        return () => {
            listeners.get(event).delete(handler);
            stop?.();
        };
    };
    globalThis.__TAURI__.core.invoke = async (command, args = {}) => {
        ui.calls.push({ command, args: structuredClone(args) });
        if (command === 'get_config') return { ...(await invoke(command, args)), magic_import_enabled: false };
        if (command === 'get_navigation_request' && name === 'startup-navigation-failure') {
            ui.navigationRejected = true;
            throw new Error('Synthetic optional navigation failure');
        }
        if (command === 'get_queue') {
            if (ui.failQueueRead) throw new Error('Synthetic queue read failure');
            const value = structuredClone(snapshot);
            if (ui.holdQueueRead) {
                ui.holdQueueRead = false;
                return new Promise(resolve => {
                    ui.releaseQueueRead = () => {
                        ui.releaseQueueRead = null;
                        resolve(value);
                    };
                });
            }
            return value;
        }
        if (command === 'get_queue_status') return { auto_start: false, worker_running: false, paused: true };
        if (command === 'load_info') return { title: args.url, thumbnail: null };
        if (command === 'cancel_download') {
            return new Promise((resolve, reject) => {
                if (ui.pendingRemovals[args.id]) throw new Error('Duplicate fixture removal');
                ui.pendingRemovals[args.id] = { resolve, reject };
                if (args.id === 'waiting-a') ui.rejectRemoval = () => ui.finishRemoval(args.id, false);
            });
        }
        return invoke(command, args);
    };
};

const ready = async page => {
    await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
    await page.locator('[data-job-id="waiting-a"]').waitFor();
};
const remove = async (page, id) => {
    await page.locator(`[data-job-id="${id}"] .pinefetch-queue-more-btn`).click();
    await page.locator('#queueContextRemoveBtn').click();
    await page.waitForFunction(id => Boolean(globalThis.__failureUi.pendingRemovals[id]), id);
    await page.locator(`[data-job-id="${id}"]`).waitFor({ state: 'detached' });
};
const settled = page => page.waitForFunction(() => !globalThis.document.getElementById('clearQueueBtn').disabled);

const cases = {
    'queue-rollback-order': async page => {
        await ready(page);
        await page.locator('[data-job-id="waiting-a"] .pinefetch-queue-more-btn').click();
        await page.locator('#queueContextRemoveBtn').click();
        await page.waitForFunction(() => typeof globalThis.__failureUi.rejectRemoval === 'function');
        await page.locator('[data-job-id="waiting-a"]').waitFor({ state: 'detached' });
        assert(await page.locator('#clearQueueBtn').isDisabled());
        await page.locator('#clearQueueBtn').dispatchEvent('click');
        assert.equal(
            await page.evaluate(
                () => globalThis.__failureUi.calls.filter(call => call.command === 'cancel_download').length
            ),
            1,
            'Clear must not take ownership of an unfinished single removal'
        );
        await page.evaluate(() => globalThis.__failureUi.acceptAnotherJob());
        await page.locator('[data-job-id="waiting-c"]').waitFor();
        await page.locator('[data-job-id="waiting-b"] .pinefetch-queue-title').click();
        await page.locator('[data-job-id="waiting-b"].pinefetch-is-active').waitFor();
        await page.evaluate(() => globalThis.__failureUi.rejectRemoval());
        await page.locator('[data-job-id="waiting-a"]').waitFor();
        await settled(page);
        const state = await page.evaluate(() => ({
            nativeIds: globalThis.__failureUi.saved().pending.map(job => job.id),
            cardIds: [...globalThis.document.querySelectorAll('.pinefetch-queue-item')]
                .map(row => row.dataset.jobId)
                .sort(),
            selected: [...globalThis.document.querySelectorAll('.pinefetch-queue-item.pinefetch-is-active')].map(
                row => row.dataset.jobId
            ),
            badge: globalThis.document.getElementById('queueBadge').textContent,
        }));
        assert.deepEqual(state, {
            nativeIds: ['waiting-a', 'waiting-b', 'waiting-c'],
            cardIds: ['waiting-a', 'waiting-b', 'waiting-c'],
            selected: ['waiting-b'],
            badge: '3 waiting · 0 active',
        });
    },
    'queue-rollback-concurrent': async page => {
        await ready(page);
        await remove(page, 'waiting-a');
        await remove(page, 'waiting-b');
        await page.evaluate(() => globalThis.__failureUi.acceptAnotherJob());
        await page.locator('[data-job-id="waiting-c"]').waitFor();
        await page.locator('[data-job-id="waiting-c"] .pinefetch-queue-title').click();
        await page.locator('[data-job-id="waiting-c"].pinefetch-is-active').waitFor();
        await page.evaluate(() => {
            globalThis.__failureUi.finishRemoval('waiting-a', false);
            globalThis.__failureUi.finishRemoval('waiting-b', true);
        });
        await page.locator('[data-job-id="waiting-a"]').waitFor();
        await settled(page);
        assert.equal(await page.locator('[data-job-id="waiting-b"]').count(), 0);
        assert.equal(await page.locator('#queueBadge').textContent(), '2 waiting · 0 active');
        assert.equal(
            await page.locator('.pinefetch-queue-item.pinefetch-is-active').getAttribute('data-job-id'),
            'waiting-c'
        );
        assert.deepEqual(await page.evaluate(() => globalThis.__failureUi.saved().pending.map(job => job.id)), [
            'waiting-a',
            'waiting-c',
        ]);
    },
    'queue-rollback-stale-read': async page => {
        await ready(page);
        await remove(page, 'waiting-a');
        await page.evaluate(() => {
            globalThis.__failureUi.holdQueueRead = true;
            globalThis.__failureUi.finishRemoval('waiting-a', false);
        });
        await page.waitForFunction(() => typeof globalThis.__failureUi.releaseQueueRead === 'function');
        await page.evaluate(() => {
            globalThis.__failureUi.acceptAnotherJob();
            globalThis.__failureUi.activateFirstJob();
        });
        await page.locator('[data-job-id="waiting-c"]').waitFor();
        await page.locator('[data-job-id="waiting-b"] .pinefetch-queue-title').click();
        await page.evaluate(() => globalThis.__failureUi.releaseQueueRead());
        await page.locator('[data-job-id="waiting-a"]').waitFor();
        await settled(page);
        assert.equal(await page.locator('#queueBadge').textContent(), '2 waiting · 1 active');
        assert.equal(
            await page.locator('[data-job-id="waiting-a"] .pinefetch-queue-badge').textContent(),
            'downloading'
        );
        assert.equal(
            await page.locator('.pinefetch-queue-item.pinefetch-is-active').getAttribute('data-job-id'),
            'waiting-b'
        );
    },
    'queue-rollback-both-fail': async page => {
        await ready(page);
        await remove(page, 'waiting-a');
        await remove(page, 'waiting-b');
        await page.evaluate(() => globalThis.__failureUi.acceptAnotherJob());
        await page.locator('[data-job-id="waiting-c"]').waitFor();
        await page.locator('[data-job-id="waiting-c"] .pinefetch-queue-title').click();
        await page.locator('[data-job-id="waiting-c"].pinefetch-is-active').waitFor();
        await page.evaluate(() => {
            globalThis.__failureUi.finishRemoval('waiting-b', false);
            globalThis.__failureUi.finishRemoval('waiting-a', false);
        });
        await page.locator('[data-job-id="waiting-a"]').waitFor();
        await page.locator('[data-job-id="waiting-b"]').waitFor();
        await settled(page);
        assert.equal(await page.locator('.pinefetch-queue-item').count(), 3);
        assert.equal(await page.locator('#queueBadge').textContent(), '3 waiting · 0 active');
        assert.equal(
            await page.locator('.pinefetch-queue-item.pinefetch-is-active').getAttribute('data-job-id'),
            'waiting-c'
        );
    },
    'queue-rollback-read-failure': async page => {
        await ready(page);
        await remove(page, 'waiting-a');
        await page.evaluate(() => {
            globalThis.__failureUi.acceptAnotherJob();
            globalThis.__failureUi.failQueueRead = true;
            globalThis.__failureUi.finishRemoval('waiting-a', false);
        });
        await page.locator('[data-job-id="waiting-a"]').waitFor();
        await settled(page);
        assert.equal(await page.locator('.pinefetch-queue-item').count(), 3);
        assert.equal(await page.locator('#queueBadge').textContent(), '3 waiting · 0 active');
    },
    'queue-remove-acknowledgement-failure': async page => {
        await ready(page);
        await remove(page, 'waiting-a');
        await page.evaluate(() => globalThis.__failureUi.finishRemoval('waiting-a', false, true));
        await settled(page);
        await page.evaluate(() => globalThis.__failureUi.emit('download:state', { id: 'waiting-a', state: 'queued' }));
        assert.equal(await page.locator('[data-job-id="waiting-a"]').count(), 0);
        assert.equal(await page.locator('#queueBadge').textContent(), '1 waiting · 0 active');
    },
    'queue-remove-acknowledgement-read-failure': async page => {
        await ready(page);
        await remove(page, 'waiting-a');
        await page.evaluate(() => {
            globalThis.__failureUi.failQueueRead = true;
            globalThis.__failureUi.finishRemoval('waiting-a', false, true);
        });
        await settled(page);
        await page.evaluate(() => globalThis.__failureUi.emit('download:state', { id: 'waiting-a', state: 'queued' }));
        assert.equal(await page.locator('[data-job-id="waiting-a"]').count(), 0);
        assert.equal(await page.locator('#queueBadge').textContent(), '1 waiting · 0 active');
    },
    'queue-clear-serialization': async page => {
        await ready(page);
        const olderSnapshot = await page.evaluate(() => globalThis.__failureUi.saved());
        await page.locator('#clearQueueBtn').click();
        await page.waitForFunction(
            () =>
                globalThis.__failureUi.pendingRemovals['waiting-a'] &&
                globalThis.__failureUi.pendingRemovals['waiting-b']
        );
        await page.locator('[data-job-id="waiting-a"] .pinefetch-queue-more-btn').click();
        assert(await page.locator('#queueContextRemoveBtn').isDisabled());
        await page.locator('#queueContextRemoveBtn').dispatchEvent('click');
        assert.equal(
            await page.evaluate(
                () => globalThis.__failureUi.calls.filter(call => call.command === 'cancel_download').length
            ),
            2
        );
        await page.evaluate(() => {
            globalThis.__failureUi.finishRemoval('waiting-a', true);
            globalThis.__failureUi.finishRemoval('waiting-b', true);
        });
        await page.waitForFunction(() => globalThis.document.querySelectorAll('.pinefetch-queue-item').length === 0);
        await page.evaluate(snapshot => {
            globalThis.__failureUi.emit('queue:update', snapshot);
            globalThis.__failureUi.emit('download:state', { id: 'waiting-a', state: 'queued' });
        }, olderSnapshot);
        assert.equal(await page.locator('.pinefetch-queue-item').count(), 0);
        assert.equal(await page.locator('#queueBadge').textContent(), '0 waiting · 0 active');
    },
    'queue-recovery-and-session-results': async page => {
        await ready(page);
        await page.evaluate(() => globalThis.__failureUi.finishSessionResult());
        await page.locator('[data-job-id="session-result"] .oj-badge-success').waitFor();
        await remove(page, 'waiting-a');
        const olderSnapshot = await page.evaluate(() => globalThis.__failureUi.saved());
        await page.evaluate(() => globalThis.__failureUi.finishRemoval('waiting-a', true));
        await settled(page);
        await remove(page, 'recovered-r');
        await page.evaluate(() => globalThis.__failureUi.finishRemoval('recovered-r', false));
        await page.locator('[data-job-id="recovered-r"]').waitFor();
        await settled(page);
        assert.equal(
            await page.locator('[data-job-id="recovered-r"] .pinefetch-queue-badge').textContent(),
            'Interrupted'
        );
        assert.equal(await page.locator('#queueBadge').textContent(), '1 waiting · 0 active');
        await remove(page, 'recovered-r');
        await page.evaluate(() => globalThis.__failureUi.finishRemoval('recovered-r', true));
        await settled(page);
        await page.evaluate(snapshot => {
            globalThis.__failureUi.emit('queue:update', snapshot);
            for (const id of ['waiting-a', 'recovered-r'])
                globalThis.__failureUi.emit('download:state', { id, state: 'queued' });
        }, olderSnapshot);
        assert.deepEqual(
            await page.locator('.pinefetch-queue-item').evaluateAll(rows => rows.map(row => row.dataset.jobId).sort()),
            ['session-result', 'waiting-b']
        );
        assert.equal(
            await page.locator('[data-job-id="session-result"] .pinefetch-queue-badge').textContent(),
            'Completed'
        );
    },
    'startup-navigation-failure': async page => {
        await page.waitForFunction(() => globalThis.__failureUi?.navigationRejected);
        await page.locator('[data-job-id="waiting-a"]').waitFor();
        const commands = await page.evaluate(() => globalThis.__failureUi.calls.map(call => call.command));
        for (const command of ['get_local_imports', 'get_queue', 'initialize_cli'])
            assert(commands.includes(command), `Optional navigation failure must not prevent ${command}`);
        assert.equal(await page.locator('#queueBadge').textContent(), '2 waiting · 0 active');
    },
    'startup-navigation-subscription-failure': async page => {
        await page.waitForFunction(() => globalThis.__failureUi?.navigationSubscriptionRejected);
        await ready(page);
        const commands = await page.evaluate(() => globalThis.__failureUi.calls.map(call => call.command));
        for (const command of ['get_navigation_request', 'get_local_imports', 'get_queue', 'initialize_cli'])
            assert(commands.includes(command), `Optional navigation subscription failure must not prevent ${command}`);
        assert.equal(await page.locator('#queueBadge').textContent(), '2 waiting · 0 active');
    },
};

const selected = process.argv.slice(2);
if (!selected.length) selected.push(...Object.keys(cases));
for (const name of selected) assert(Object.hasOwn(cases, name), `Unknown frontend failure case: ${name}`);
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
                const errors = [];
                try {
                    await context.route('**/*', route =>
                        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
                    );
                    await context.addInitScript({
                        content: `(${installScreenshotBridge.toString()})(${JSON.stringify({ version, videos: [] })});(${installFailureFixture.toString()})(${JSON.stringify(name)});`,
                    });
                    const page = await context.newPage();
                    page.setDefaultTimeout(5000);
                    page.on('pageerror', error => errors.push(error.message));
                    await page.goto(origin);
                    await cases[name](page);
                    assert.deepEqual(errors, []);
                    console.log(`[test:frontend-failures] ${engine.name()}: ${name} passed`);
                } catch (error) {
                    process.exitCode = 1;
                    await captureBrowserFailure(browser, origin, name);
                    const page = context.pages()[0];
                    const diagnostic = await page
                        ?.evaluate(() => ({
                            commands: globalThis.__failureUi?.calls.map(call => call.command),
                            badge: globalThis.document.getElementById('queueBadge')?.textContent,
                            selected: [
                                ...globalThis.document.querySelectorAll('.pinefetch-queue-item.pinefetch-is-active'),
                            ].map(row => row.dataset.jobId),
                        }))
                        .catch(() => null);
                    console.error(
                        `[test:frontend-failures] ${engine.name()}: ${name}: ${error.stack}\n${JSON.stringify({ diagnostic, pageErrors: errors })}`
                    );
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
