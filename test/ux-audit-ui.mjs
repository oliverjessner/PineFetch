import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';

// Production UI with isolated native responses; no real settings or files change.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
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
const cases = {
    'source-headers': async page => {
        const measurements = [];
        for (const width of [1000, 1400]) {
            await page.setViewportSize({ width, height: 960 });
            await page.locator('#sourceOnline').check();
            await settle(page);
            const online = await layout(page);
            await page.locator('#sourceLocal').check();
            await settle(page);
            assert(await page.locator('#infoBadge').isHidden());
            assert(await page.locator('#queueBadge').isHidden());
            const local = await layout(page);
            await page.locator('#sourceOnline').check();
            await settle(page);
            assert(await page.locator('#infoBadge').isVisible());
            assert(await page.locator('#queueBadge').isVisible());
            measurements.push({ width, online, local, restored: await layout(page) });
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
                    console.log(`[test:ux] ${engine.name()}: ${name} passed`);
                } catch (error) {
                    process.exitCode = 1;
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
