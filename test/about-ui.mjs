import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';
import { captureBrowserFailure } from '../scripts/browser-failure.mjs';

// Real app, shared modal and host bridge; native responses are controlled in this browser only.
// Emitted native requests do not replace the separate real macOS menu acceptance check.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const appName = 'Native PineFetch <Fixture>';
const appVersion = '9.8.7-native';
const urls = ['https://oliverjessner.at/pinefetch', 'https://github.com/oliverjessner/PineFetch'];
const artifacts = process.env.PINEFETCH_ABOUT_ARTIFACTS || '/tmp/pinefetch-3.2.4-about-screens';
await mkdir(artifacts, { recursive: true });

const installAboutFixture = options => {
    const invoke = globalThis.__TAURI__.core.invoke;
    const listen = globalThis.__TAURI__.event.listen;
    const listeners = new Map();
    const metadataWaiters = [];
    const openerWaiters = [];
    let releasePresets;
    const ui = {
        calls: [],
        journal: [],
        metadataCalls: [],
        metadataSettled: 0,
        openerSettled: 0,
        holdMetadata: Boolean(options.holdMetadata),
        failMetadata: false,
        holdOpener: false,
        failOpener: false,
        pending: Boolean(options.pending),
        maximumModals: 0,
        releaseMetadata: () => {
            ui.holdMetadata = false;
            metadataWaiters.splice(0).forEach(resolve => resolve());
        },
        releaseOpener: success => {
            ui.holdOpener = false;
            openerWaiters.splice(0).forEach(waiter => {
                if (success) waiter.resolve();
                else waiter.reject(new Error('Fixture opener rejected'));
            });
        },
        releasePresets: () => releasePresets?.(),
        requestAbout: () => {
            ui.pending = true;
            for (const handler of listeners.get('about:requested') || []) handler({ payload: null });
        },
        aboutListeners: () => listeners.get('about:requested')?.size || 0,
    };
    globalThis.__aboutUi = ui;
    const metadata = async key => {
        ui.metadataCalls.push(key);
        try {
            if (ui.holdMetadata) await new Promise(resolve => metadataWaiters.push(resolve));
            if (ui.failMetadata) throw new Error('Fixture metadata unavailable');
            return options[key];
        } finally {
            ui.metadataSettled++;
        }
    };
    globalThis.__TAURI__.app = {
        getName: () => metadata('appName'),
        getVersion: () => metadata('appVersion'),
    };
    globalThis.__TAURI__.event.listen = async (name, handler) => {
        ui.journal.push('listen:' + name);
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(handler);
        const stop = await listen(name, handler);
        return () => {
            listeners.get(name).delete(handler);
            stop();
        };
    };
    globalThis.__TAURI__.core.invoke = async (command, args = {}) => {
        ui.calls.push({ command, args: structuredClone(args) });
        ui.journal.push('invoke:' + command);
        if (command === 'take_about_request') {
            const pending = ui.pending;
            ui.pending = false;
            return pending;
        }
        if (command === 'get_download_presets' && options.holdPresets) {
            await new Promise(resolve => {
                releasePresets = resolve;
            });
        }
        if (command === 'open_external_url') {
            try {
                if (ui.holdOpener) {
                    await new Promise((resolve, reject) => openerWaiters.push({ resolve, reject }));
                }
                if (ui.failOpener) throw new Error('Fixture opener rejected');
                return;
            } finally {
                ui.openerSettled++;
            }
        }
        return invoke(command, args);
    };
    new globalThis.MutationObserver(() => {
        ui.maximumModals = Math.max(ui.maximumModals, globalThis.document.querySelectorAll('dialog:modal').length);
    }).observe(globalThis.document, { subtree: true, attributes: true, attributeFilter: ['open'] });
};

const server = createDevServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const frames = page =>
    page.evaluate(
        () => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)))
    );

async function withPage(browser, options, check) {
    const context = await browser.newContext({
        viewport: { width: 1400, height: 960 },
        colorScheme: 'light',
        reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
        const url = route.request().url();
        if (url.startsWith(origin + '/')) return route.continue();
        if (url === 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest') {
            return route.fulfill({ json: { tag_name: '2026.10.29' } });
        }
        return route.abort();
    });
    await page.addInitScript({
        content:
            '(' +
            installScreenshotBridge.toString() +
            ')(' +
            JSON.stringify({ videos: [], version }) +
            ');(' +
            installAboutFixture.toString() +
            ')(' +
            JSON.stringify({ appName, appVersion, ...options }) +
            ');',
    });
    try {
        await page.goto(origin);
        await check(page, context);
        assert.deepEqual(errors, []);
    } catch (error) {
        await captureBrowserFailure(browser, origin);
        throw error;
    } finally {
        await context.close();
    }
}

async function ready(page) {
    await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
    await page.evaluate(() => globalThis.document.fonts.ready);
}

async function appearance(page) {
    await page.locator('#viewSettingsBtn').click();
    await page.locator('#settingsAppearanceTab').click();
    await page.locator('#settingsAppearancePanel button').waitFor();
}

async function assertSingleModal(page) {
    const modal = page.locator('.oj-about-modal');
    await modal.waitFor();
    assert.equal(await page.locator('.oj-about-modal').count(), 1);
    assert.equal(await page.locator('dialog:modal').count(), 1);
    assert.equal(await modal.getByRole('heading', { name: appName, exact: true }).textContent(), appName);
    assert.equal(await modal.locator('.oj-about-panel-version').textContent(), appVersion);
    assert.deepEqual(await modal.getByRole('button').allTextContents(), ['Website', 'Source code', 'Close']);
    assert.equal(await modal.locator('a').count(), 0);
    assert.equal(await modal.locator('.oj-about-panel-title script, .oj-about-panel-title fixture').count(), 0);
    return modal;
}

async function nativeAbout(page) {
    await page.evaluate(() => globalThis.__aboutUi.requestAbout());
    return assertSingleModal(page);
}

async function closeEscape(page, modal) {
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden' });
    assert.equal(await modal.evaluate(node => node.returnValue), '');
}

async function startupRequest(browser) {
    await withPage(browser, { pending: true, holdPresets: true, holdMetadata: true }, async page => {
        await page.waitForFunction(() => globalThis.__aboutUi.metadataCalls.length === 2);
        assert.equal(await page.evaluate(() => globalThis.__pinefetchScreenshot.ready), false);
        assert.equal(await page.locator('.oj-about-modal').count(), 0);
        assert(
            await page.evaluate(() => {
                const journal = globalThis.__aboutUi.journal;
                return (
                    journal.indexOf('listen:about:requested') >= 0 &&
                    journal.indexOf('listen:about:requested') < journal.indexOf('invoke:get_download_presets') &&
                    globalThis.__aboutUi.pending === false
                );
            })
        );
        await page.evaluate(() => {
            globalThis.__aboutUi.releasePresets();
            globalThis.__aboutUi.releaseMetadata();
        });
        await ready(page);
        const modal = await assertSingleModal(page);
        assert.equal(await page.locator('#viewDownloadBtn').getAttribute('aria-current'), 'page');
        await closeEscape(page, modal);
    });
}

async function routesFocusAndLinks(browser) {
    await withPage(browser, { holdMetadata: true }, async (page, context) => {
        await ready(page);
        await appearance(page);
        const button = page.locator('#settingsAppearancePanel button');
        await button.click();
        await page.waitForFunction(() => globalThis.__aboutUi.metadataCalls.length === 2);
        await button.click();
        await page.evaluate(() => {
            globalThis.__aboutUi.requestAbout();
            globalThis.__aboutUi.requestAbout();
        });
        await page.locator('#settingsAppearanceTab').focus();
        await page.evaluate(() => globalThis.__aboutUi.releaseMetadata());
        const modal = await assertSingleModal(page);
        assert.equal(await page.locator('#viewSettingsBtn').getAttribute('aria-current'), 'page');
        assert(
            await modal
                .getByRole('button', { name: 'Close', exact: true })
                .evaluate(node => node === globalThis.document.activeElement)
        );
        await modal.getByRole('button', { name: 'Website', exact: true }).focus();
        for (const [key, target] of [
            ['Tab', 'Source code'],
            ['Tab', 'Close'],
            ['Shift+Tab', 'Source code'],
            ['Shift+Tab', 'Website'],
        ]) {
            // macOS WebKit's form-only Tab navigation uses Option-Tab to include native buttons.
            const nativeKey = browser.browserType().name() === 'webkit' ? key.replace('Tab', 'Alt+Tab') : key;
            await page.keyboard.press(nativeKey);
            assert(
                await modal
                    .getByRole('button', { name: target, exact: true })
                    .evaluate(node => node === globalThis.document.activeElement),
                key + ' must focus ' + target
            );
            assert(
                await modal.evaluate(node => {
                    globalThis.document.getElementById('settingsAppearanceTab').focus();
                    return node.contains(globalThis.document.activeElement);
                }),
                'The inert background must reject programmatic focus while About is modal'
            );
        }
        await page.evaluate(() => {
            globalThis.__aboutUi.originalModal = globalThis.document.querySelector('.oj-about-modal');
            globalThis.__aboutUi.requestAbout();
        });
        await modal.getByRole('button', { name: 'Close', exact: true }).click();
        await modal.waitFor({ state: 'hidden' });
        await page.waitForFunction(() => globalThis.document.activeElement.matches('#settingsAppearancePanel button'));
        assert(await button.evaluate(node => node === globalThis.document.activeElement));
        assert.deepEqual(await page.evaluate(() => globalThis.__aboutUi.metadataCalls), ['appName', 'appVersion']);

        for (const [view, selector, opener] of [
            ['Download', '#downloadView', '#urlInput'],
            ['History', '#historyView', '#historySearchInput'],
            ['Tags', '#tagsView', '#viewTagsBtn'],
            ['Settings', '#settingsView', '#settingsAppearancePanel button'],
        ]) {
            await page.locator('#view' + view + 'Btn').click();
            await page.locator(selector).waitFor();
            await page.locator(opener).focus();
            await nativeAbout(page);
            assert.equal(await page.locator('#view' + view + 'Btn').getAttribute('aria-current'), 'page');
            assert(await page.locator(selector).isVisible());
            assert(await modal.evaluate(node => node === globalThis.__aboutUi.originalModal));
            await closeEscape(page, modal);
            await page.waitForFunction(
                selector => globalThis.document.activeElement === globalThis.document.querySelector(selector),
                opener
            );
            assert(await page.locator(opener).evaluate(node => node === globalThis.document.activeElement));
        }

        await button.click();
        await modal.waitFor();
        const initialUrl = page.url();
        for (const name of ['Website', 'Source code']) await modal.getByRole('button', { name, exact: true }).click();
        assert.deepEqual(
            await page.evaluate(() =>
                globalThis.__aboutUi.calls
                    .filter(call => call.command === 'open_external_url')
                    .map(call => call.args.url)
            ),
            urls
        );
        assert.equal(page.url(), initialUrl);
        assert.equal(context.pages().length, 1);
        await page.evaluate(() => (globalThis.__aboutUi.failOpener = true));
        await modal.getByRole('button', { name: 'Website', exact: true }).click();
        await modal.locator('.oj-toast').filter({ hasText: 'Could not open link.' }).waitFor();
        assert.equal(await page.locator('body > .oj-toast-region').count(), 0);
        await closeEscape(page, modal);
        assert.equal(await page.evaluate(() => globalThis.__aboutUi.maximumModals), 1);
    });
}

async function metadataRetryAndDeferral(browser) {
    await withPage(browser, {}, async page => {
        await ready(page);
        await appearance(page);
        await page.evaluate(() => (globalThis.__aboutUi.failMetadata = true));
        await page.locator('#settingsAppearancePanel button').click();
        await page.locator('.oj-toast').filter({ hasText: 'Could not load app information.' }).waitFor();
        assert.equal(await page.locator('.oj-about-modal').count(), 0);
        await page.evaluate(() => (globalThis.__aboutUi.failMetadata = false));
        await page.locator('#settingsAppearancePanel button').click();
        const modal = await assertSingleModal(page);
        assert.equal(await page.evaluate(() => globalThis.__aboutUi.metadataCalls.length), 4);
        await closeEscape(page, modal);
        await page.locator('#viewHistoryBtn').click();
        await page.evaluate(() => {
            const blocker = globalThis.document.createElement('dialog');
            blocker.id = 'aboutBlocker';
            blocker.className = 'oj-dialog';
            blocker.setAttribute('aria-label', 'Fixture confirmation');
            const close = globalThis.document.createElement('button');
            close.id = 'aboutBlockerClose';
            close.textContent = 'Finish confirmation';
            close.addEventListener('click', () => blocker.close());
            blocker.append(close);
            globalThis.document.body.append(blocker);
            blocker.showModal();
            globalThis.__aboutUi.requestAbout();
        });
        await frames(page);
        assert.equal(await page.locator('dialog:modal').count(), 1);
        assert(await modal.isHidden());
        await page.locator('#aboutBlockerClose').click();
        await modal.waitFor();
        assert.equal(await page.evaluate(() => globalThis.__aboutUi.maximumModals), 1);
        assert.equal(await page.locator('#viewHistoryBtn').getAttribute('aria-current'), 'page');
        await closeEscape(page, modal);
    });
}

async function appearanceAndLateOpener(browser, engine) {
    await withPage(browser, {}, async page => {
        await ready(page);
        await appearance(page);
        await page.locator('#settingsAppearancePanel button').click();
        const modal = await assertSingleModal(page);
        assert.deepEqual(
            await modal.locator('.oj-about-panel-logo').evaluate(node => [node.width, node.height, node.alt]),
            [64, 64, '']
        );
        assert(await modal.locator('.oj-about-panel-logo').evaluate(node => node.complete && node.naturalWidth > 0));
        assert.match(
            await modal.locator('.oj-about-panel-description').textContent(),
            /desktop app.*videos, audio and text/
        );
        assert.match(await modal.locator('dl').textContent(), /Oliver Jessner/);
        assert.match(await modal.locator('dl').textContent(), /MIT/);
        const backgrounds = [];
        for (const theme of ['light', 'dark']) {
            await page.emulateMedia({ colorScheme: theme });
            await page.waitForFunction(
                value => globalThis.document.documentElement.getAttribute('data-oj-theme') === value,
                theme
            );
            const appearance = await modal.evaluate(node => ({
                localAccent: node.style.getPropertyValue('--oj-accent'),
                accent: globalThis.getComputedStyle(node).getPropertyValue('--oj-accent').trim(),
                appAccent: globalThis
                    .getComputedStyle(globalThis.document.documentElement)
                    .getPropertyValue('--oj-accent')
                    .trim(),
                background: globalThis.getComputedStyle(node).backgroundColor,
            }));
            assert.equal(appearance.localAccent, '');
            assert.equal(appearance.accent, appearance.appAccent);
            assert.equal(appearance.accent.toLowerCase(), theme === 'light' ? '#007d68' : '#5af4d4');
            backgrounds.push(appearance.background);
            await page.screenshot({ path: join(artifacts, 'about-' + theme + '-' + engine + '.png') });
        }
        assert.notEqual(backgrounds[0], backgrounds[1]);
        await page.setViewportSize({ width: 360, height: 440 });
        await frames(page);
        assert(
            await modal.evaluate(node => {
                const box = node.getBoundingClientRect();
                return (
                    box.left >= 0 &&
                    box.top >= 0 &&
                    box.right <= globalThis.innerWidth &&
                    box.bottom <= globalThis.innerHeight &&
                    node.scrollWidth <= node.clientWidth
                );
            })
        );
        for (const name of ['Website', 'Source code', 'Close']) {
            const action = modal.getByRole('button', { name, exact: true });
            await action.scrollIntoViewIfNeeded();
            const box = await action.boundingBox();
            assert(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 440);
        }
        await page.screenshot({ path: join(artifacts, 'about-short-' + engine + '.png') });
        await page.evaluate(() => {
            const ui = globalThis.__aboutUi;
            ui.holdOpener = true;
            ui.openerErrorEvents = 0;
            globalThis.document
                .querySelector('.oj-about-modal')
                .addEventListener('oj:openerror', () => ui.openerErrorEvents++);
        });
        await modal.getByRole('button', { name: 'Website', exact: true }).click();
        await page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('pagehide')));
        assert.equal(await page.locator('.oj-about-modal').count(), 0);
        assert.equal(await page.evaluate(() => globalThis.__aboutUi.aboutListeners()), 0);
        await page.evaluate(() => globalThis.__aboutUi.releaseOpener(false));
        await page.waitForFunction(() => globalThis.__aboutUi.openerSettled === 1);
        assert.equal(await page.evaluate(() => globalThis.__aboutUi.openerErrorEvents), 0);
        assert.equal(await page.locator('.oj-toast').count(), 0);
    });
}

async function webPreview(browser) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 960 } });
    try {
        await page.goto(origin);
        await appearance(page);
        await page.locator('#settingsAppearancePanel label:has(input[value="de"])').click();
        await page.getByRole('button', { name: 'Über PineFetch' }).click();
        const dialog = page.getByRole('dialog', { name: 'PineFetch' });
        assert.equal(await dialog.locator('.oj-about-panel-version').textContent(), version);
        await dialog.getByRole('button', { name: 'Schließen' }).click();
        assert.equal(await page.locator('.oj-about-modal').count(), 1);
    } catch (error) {
        await captureBrowserFailure(browser, origin, 'web-preview');
        throw error;
    } finally {
        await page.close();
    }
}

async function pendingMetadataDisposal(browser) {
    await withPage(browser, { holdMetadata: true }, async page => {
        await ready(page);
        await appearance(page);
        await page.locator('#settingsAppearancePanel button').click();
        await page.waitForFunction(() => globalThis.__aboutUi.metadataCalls.length === 2);
        await page.evaluate(() => {
            globalThis.dispatchEvent(new globalThis.Event('pagehide'));
            globalThis.__aboutUi.releaseMetadata();
        });
        await page.waitForFunction(() => globalThis.__aboutUi.metadataSettled === 2);
        await frames(page);
        assert.equal(await page.locator('.oj-about-modal').count(), 0);
        assert.equal(await page.evaluate(() => globalThis.__aboutUi.aboutListeners()), 0);
        const calls = await page.evaluate(() => globalThis.__aboutUi.calls.length);
        await page.evaluate(() => globalThis.__aboutUi.requestAbout());
        await frames(page);
        assert.equal(await page.evaluate(() => globalThis.__aboutUi.calls.length), calls);
        assert.equal(await page.locator('.oj-toast').count(), 0);
    });
}

try {
    for (const engine of [chromium, webkit]) {
        const browser = await engine.launch();
        try {
            await webPreview(browser);
            await startupRequest(browser);
            await routesFocusAndLinks(browser);
            await metadataRetryAndDeferral(browser);
            await appearanceAndLateOpener(browser, engine.name());
            await pendingMetadataDisposal(browser);
            console.log(
                '[about:ui] ' +
                    engine.name() +
                    ': native metadata/requests, coalescing/retry, routes/focus, links, live themes, short windows and cleanup passed'
            );
        } finally {
            await browser.close();
        }
    }
} finally {
    server.close();
    await once(server, 'close');
}
