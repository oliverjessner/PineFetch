import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';

// Exercise the real app routes and the public AppHeader controller with isolated native responses.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const artifacts = process.env.PINEFETCH_HEADER_ARTIFACTS;
if (artifacts) await mkdir(artifacts, { recursive: true });
const ids = ['viewDownloadBtn', 'viewHistoryBtn', 'viewTagsBtn', 'viewSettingsBtn'];
const destinations = [
    ['viewDownloadBtn', 'Download', '#downloadView'],
    ['viewHistoryBtn', 'History', '#historyView'],
    ['viewTagsBtn', 'Tags', '#tagsView'],
    ['viewSettingsBtn', 'Settings', '#settingsView'],
];
const server = createDevServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
try {
    for (const engine of [chromium, webkit]) {
        const browser = await engine.launch();
        try {
            const page = await browser.newPage({ viewport: { width: 1400, height: 960 } });
            const errors = [];
            page.on('pageerror', error => errors.push(error.message));
            await page.route('**/*', route => {
                const url = route.request().url();
                if (url.startsWith(origin)) return route.continue();
                if (url === 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest') {
                    return route.fulfill({ json: { tag_name: '2026.10.29' } });
                }
                return route.abort();
            });
            await page.addInitScript({
                content:
                    '(' + installScreenshotBridge.toString() + ')(' + JSON.stringify({ videos: [], version }) + ');',
            });
            await page.goto(origin);
            await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
            await page.evaluate(() => globalThis.document.fonts.ready);
            const header = page.locator('[data-oj-app-header]');
            const links = header.locator('[data-oj-app-header-links]');
            const more = header.locator('[data-oj-dropdown-trigger]');
            const menu = header.locator('[data-oj-dropdown-menu]');
            await page.waitForFunction(() =>
                globalThis.document.querySelector('[data-oj-app-header]')?.hasAttribute('data-oj-app-header-ready')
            );
            assert.equal(await header.getAttribute('class'), 'oj-app-header');
            assert.equal(await header.locator('.oj-app-header-name').textContent(), 'PineFetch');
            assert.deepEqual(
                await header.locator('.oj-app-header-logo').evaluate(logo => [logo.width, logo.height, logo.alt]),
                [32, 32, '']
            );
            assert.equal(await header.locator('a.oj-nav-link').count(), 4);
            assert.equal(await more.isVisible(), false);
            assert.deepEqual(await links.locator('a').evaluateAll(nodes => nodes.map(node => node.id)), ids);
            await page.evaluate(() => {
                globalThis.__headerOriginalLinks = [...globalThis.document.querySelectorAll('a.oj-nav-link')];
                globalThis.__headerOriginalBridge = globalThis.__pinefetchScreenshot;
            });
            const assertRoute = async (id, title, selector) => {
                await page.waitForFunction(expected => {
                    const active = globalThis.document.querySelector('.oj-app-header [aria-current="page"]');
                    return active?.id === expected;
                }, id);
                assert.equal(await page.locator('#leftPanelTitle').textContent(), title);
                assert(await page.locator(selector).isVisible());
                assert.equal(await header.locator('[aria-current="page"]').count(), 1);
                assert.equal(new URL(page.url()).hash, '');
                assert(
                    await page.evaluate(() => globalThis.__headerOriginalBridge === globalThis.__pinefetchScreenshot)
                );
            };
            const assertIdentity = async () => {
                assert(
                    await page.evaluate(() =>
                        globalThis.__headerOriginalLinks.every(
                            link => globalThis.document.getElementById(link.id) === link
                        )
                    )
                );
            };
            const assertFits = async () => {
                assert(
                    await header.evaluate(node => {
                        const bounds = node.getBoundingClientRect();
                        const visible = [...node.querySelectorAll('a, [data-oj-dropdown-trigger]')].filter(
                            link => !link.closest('[hidden]')
                        );
                        return (
                            bounds.width <= globalThis.innerWidth &&
                            node.scrollWidth <= node.clientWidth &&
                            visible.every(link => {
                                const box = link.getBoundingClientRect();
                                return box.left >= 0 && box.right <= globalThis.innerWidth;
                            })
                        );
                    })
                );
                assert(
                    await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth)
                );
            };
            const snapshot = async width => {
                if (!artifacts) return;
                await page.mouse.move(1, 1);
                await page.screenshot({ path: join(artifacts, 'header-' + width + '-' + engine.name() + '.png') });
            };

            // Native link keyboard activation changes the app view without a document/hash navigation.
            for (const [id, title, selector] of destinations) {
                await page.locator('#' + id).focus();
                await page.keyboard.press('Enter');
                await assertRoute(id, title, selector);
            }
            await page.locator('#brandHistoryBtn').focus();
            await page.keyboard.press('Enter');
            await assertRoute('viewHistoryBtn', 'History', '#historyView');
            await page.keyboard.press('Escape');
            await assertFits();
            await snapshot(1400);

            for (const width of [600, 360]) {
                // A focused trailing destination must remain reachable when it moves into More.
                await page.locator('#viewSettingsBtn').focus();
                await page.setViewportSize({ width, height: 960 });
                if (width === 600) {
                    // The four short destinations still fit at this width; use the shared measurements.
                    await page.waitForFunction(() => {
                        const header = globalThis.document.querySelector('[data-oj-app-header]');
                        return header.getBoundingClientRect().width === 600 && header.scrollWidth <= header.clientWidth;
                    });
                    assert.equal(await more.isVisible(), false);
                    assert.equal(await links.locator('a').count(), 4);
                    await assertIdentity();
                    await assertFits();
                    await snapshot(width);
                    for (const [id, title, selector] of destinations) {
                        await page.locator('#' + id).click();
                        await assertRoute(id, title, selector);
                    }
                    continue;
                }
                await page.waitForFunction(() => {
                    const dropdown = globalThis.document.querySelector('.oj-app-header-more');
                    return !dropdown.hidden && dropdown.querySelector('[data-oj-dropdown-menu] a') !== null;
                });
                assert(await more.evaluate(node => node === globalThis.document.activeElement));
                const moved = await menu.locator('a').evaluateAll(nodes => nodes.map(node => node.id));
                assert(moved.length > 0);
                assert.deepEqual(moved, ids.slice(-moved.length));
                assert.equal(await menu.locator('a').last().getAttribute('id'), 'viewSettingsBtn');
                await assertIdentity();
                await assertFits();
                await snapshot(width);

                await more.focus();
                await page.keyboard.press('ArrowDown');
                await menu.waitFor();
                await assertFits();
                await snapshot(width + '-more');
                assert(
                    await menu
                        .locator('a')
                        .first()
                        .evaluate(node => node === globalThis.document.activeElement)
                );
                await page.keyboard.press('End');
                assert(
                    await page.locator('#viewSettingsBtn').evaluate(node => node === globalThis.document.activeElement)
                );
                await page.keyboard.press('Escape');
                await menu.waitFor({ state: 'hidden' });
                assert.equal(await more.getAttribute('aria-expanded'), 'false');
                assert(await more.evaluate(node => node === globalThis.document.activeElement));

                // The original app event handlers and active state survive moving links into the menu.
                for (const [id, title, selector] of destinations) {
                    const link = page.locator('#' + id);
                    if (await link.evaluate(node => node.parentElement.hasAttribute('data-oj-dropdown-menu'))) {
                        await more.click();
                    }
                    await link.click();
                    await assertRoute(id, title, selector);
                    await menu.waitFor({ state: 'hidden' });
                }
                await more.focus();
                await page.keyboard.press('ArrowUp');
                assert(
                    await page.locator('#viewSettingsBtn').evaluate(node => node === globalThis.document.activeElement)
                );
                await page.keyboard.press('Enter');
                await assertRoute('viewSettingsBtn', 'Settings', '#settingsView');
                await menu.waitFor({ state: 'hidden' });
                assert(await more.evaluate(node => node === globalThis.document.activeElement));
                await assertFits();
            }

            // Returning to a wide window restores authored order, roles, tab order and useful focus.
            await page.setViewportSize({ width: 1400, height: 960 });
            await page.waitForFunction(() => globalThis.document.querySelector('.oj-app-header-more').hidden);
            assert.deepEqual(await links.locator('a').evaluateAll(nodes => nodes.map(node => node.id)), ids);
            assert.deepEqual(
                await links
                    .locator('a')
                    .evaluateAll(nodes =>
                        nodes.map(node => [node.getAttribute('role'), node.getAttribute('tabindex')])
                    ),
                ids.map(() => [null, null])
            );
            assert(await page.locator('#viewSettingsBtn').evaluate(node => node === globalThis.document.activeElement));
            await assertRoute('viewSettingsBtn', 'Settings', '#settingsView');
            await assertIdentity();
            await assertFits();
            assert.deepEqual(errors, []);
            console.log(
                '[app-header-ui] ' +
                    engine.name() +
                    ' passed: wide/600/360 routes, More identity, keyboard, focus and overflow'
            );
        } finally {
            await browser.close();
        }
    }
} finally {
    server.close();
    await once(server, 'close');
}
