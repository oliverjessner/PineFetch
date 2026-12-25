import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';
import { captureBrowserFailure } from '../scripts/browser-failure.mjs';

// Exercise the real app routes and the public sidebar with isolated native responses.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const artifacts = process.env.PINEFETCH_SIDEBAR_ARTIFACTS;
if (artifacts) await mkdir(artifacts, { recursive: true });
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
            const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1400, height: 960 } });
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
            await page.addInitScript(installScreenshotBridge, { videos: [], version });
            const sidebar = page.locator('[data-oj-sidebar]');
            const toggle = sidebar.locator('[data-oj-sidebar-toggle]');
            const main = page.locator('main');
            const saved = () => page.evaluate(() => globalThis.localStorage.getItem('pinefetch.sidebar.collapsed'));
            const ready = async () => {
                await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
                await page.evaluate(() => globalThis.document.fonts.ready);
            };
            const snapshot = async name => {
                if (!artifacts) return;
                await page.screenshot({
                    path: join(artifacts, engine.name() + '-' + name + '.png'),
                    animations: 'disabled',
                    caret: 'hide',
                });
            };
            const assertFits = async () => {
                const { width, height } = page.viewportSize();
                const rail = await sidebar.boundingBox();
                const workspace = await main.boundingBox();
                assert.equal(rail.x, 0);
                assert.equal(rail.y, 0);
                assert.equal(rail.height, height);
                assert.equal(workspace.x + workspace.width, width);
                if (width >= 600) assert.equal(rail.width, workspace.x);
                assert(
                    await main.evaluate(
                        node =>
                            node.scrollWidth <= node.clientWidth &&
                            globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth
                    )
                );
                assert(
                    await sidebar.evaluate(
                        node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight
                    )
                );
                const footer = await toggle.boundingBox();
                assert(footer.y + footer.height <= height && footer.y > height / 2);
            };
            const checkRoutes = async () => {
                for (const [id, title, selector] of destinations) {
                    const link = page.locator('#' + id);
                    await link.focus();
                    await page.keyboard.press('Enter');
                    await page.locator(selector).waitFor();
                    assert.equal(await sidebar.locator('[aria-current="page"]').getAttribute('id'), id);
                    assert.equal(await page.locator('#leftPanelTitle').textContent(), title);
                    assert.equal(new URL(page.url()).hash, '');
                    await assertFits();
                }
                await page.locator('#brandHistoryBtn').click();
                await page.locator('#historyView').waitFor();
                // In short windows the logo tooltip can overlap the first link.
                await page.keyboard.press('Escape');
                assert.equal(await page.locator('#viewHistoryBtn').getAttribute('aria-current'), 'page');
                await page.locator('#viewDownloadBtn').click();
            };
            await page.goto(origin);
            await ready();
            assert.equal(await saved(), null);
            assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
            assert.equal(await sidebar.locator('.oj-sidebar-brand span').innerText(), 'PineFetch');
            assert.deepEqual(
                await sidebar.locator('.oj-sidebar-brand img').evaluate(logo => [logo.width, logo.height, logo.alt]),
                [32, 32, '']
            );
            assert.equal(await sidebar.locator('.oj-sidebar-footer a').getAttribute('id'), 'viewSettingsBtn');
            assert.deepEqual(
                await sidebar.locator('a.oj-nav-link').evaluateAll(nodes => nodes.map(node => node.id)),
                destinations.map(([id]) => id)
            );
            const nav = await sidebar.locator('nav').boundingBox();
            assert(Math.abs(nav.y + nav.height / 2 - page.viewportSize().height / 2) < 1);
            const expandedWidth = (await main.boundingBox()).width;
            for (const state of ['expanded', 'collapsed']) {
                const collapsed = state === 'collapsed';
                if (collapsed) {
                    await toggle.focus();
                    await page.keyboard.press('Space');
                    assert(await toggle.evaluate(node => node === globalThis.document.activeElement));
                    assert.equal(await saved(), 'true');
                    await page.reload();
                    await ready();
                    assert((await main.boundingBox()).width > expandedWidth);
                }
                assert.equal(await toggle.getAttribute('aria-expanded'), String(!collapsed));
                const history = page.locator('#viewHistoryBtn');
                assert.equal(
                    await history.locator('span').evaluate(node => globalThis.getComputedStyle(node).opacity),
                    collapsed ? '0' : '1'
                );
                await page.mouse.move(0, 0);
                await page.evaluate(() => globalThis.document.activeElement.blur());
                for (const colorScheme of ['light', 'dark']) {
                    await page.emulateMedia({ colorScheme });
                    await page.locator('html[data-oj-theme="' + colorScheme + '"]').waitFor();
                    await snapshot(colorScheme + '-' + state);
                }
                if (collapsed) {
                    const icons = await sidebar.locator('.oj-nav-link i').evaluateAll(nodes =>
                        nodes.map(node => {
                            const box = node.getBoundingClientRect();
                            return box.x + box.width / 2;
                        })
                    );
                    const center = (await sidebar.boundingBox()).width / 2;
                    assert(icons.every(x => Math.abs(x - center) < 1));
                    const tooltip = page.getByRole('tooltip').filter({ hasText: 'History' });
                    await history.hover();
                    await tooltip.waitFor();
                    // Check the far edge where the tooltip overlaps the workspace.
                    assert(
                        await tooltip.evaluate(node => {
                            const box = node.getBoundingClientRect();
                            const stack = globalThis.document.elementsFromPoint(box.right - 4, box.y + box.height / 2);
                            return node.contains(stack[0]) && stack.some(el => el.closest('main'));
                        })
                    );
                    await snapshot('tooltip');
                    await page.keyboard.press('Escape');
                    await tooltip.waitFor({ state: 'hidden' });
                    await page.mouse.move(0, 0);
                    await page.locator('#viewSettingsBtn').focus();
                    await page.getByRole('tooltip').filter({ hasText: 'Settings' }).waitFor();
                    await page.keyboard.press('Escape');
                }
                for (const [width, height] of [
                    [1400, 960],
                    [1000, 960],
                    [1024, 280],
                    [600, 720],
                ]) {
                    await page.setViewportSize({ width, height });
                    await checkRoutes();
                    if (height < 300) {
                        const clear = page.locator('#clearQueueBtn');
                        await clear.scrollIntoViewIfNeeded();
                        assert(
                            await clear.evaluate(node => {
                                const rect = node.getBoundingClientRect();
                                const area = node.closest('#onlineQueueView').getBoundingClientRect();
                                // WebKit can draw an overlay scrollbar at the right edge.
                                const target = globalThis.document.elementFromPoint(
                                    rect.x + rect.width / 2,
                                    rect.y + rect.height / 2
                                );
                                return (
                                    rect.top >= area.top - 1 && rect.bottom <= area.bottom + 1 && node.contains(target)
                                );
                            })
                        );
                    }
                }
                await page.setViewportSize({ width: 1400, height: 960 });
            }
            await toggle.click();
            assert.equal(await saved(), 'false');
            await page.evaluate(() => globalThis.localStorage.setItem('pinefetch-language', 'de'));
            await page.reload();
            await ready();
            assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
            assert.equal(await toggle.locator('.oj-sidebar-collapse-label').textContent(), 'Leiste einklappen');
            await page.setViewportSize({ width: 390, height: 720 });
            await sidebar.locator('[aria-expanded="false"]').waitFor();
            await page.locator('#viewHistoryBtn').hover();
            await page.getByRole('tooltip').filter({ hasText: 'Verlauf' }).waitFor();
            await page.keyboard.press('Escape');
            await page.locator('#viewHistoryBtn').click();
            const search = await page.locator('#historySearchInput').boundingBox();
            const filters = await page.locator('#historyFiltersBtn').boundingBox();
            assert(search.y + search.height <= filters.y && search.width === filters.width);
            await assertFits();
            await toggle.click();
            await assertFits();
            assert.deepEqual(errors, []);
            console.log(
                '[sidebar-ui] ' +
                    engine.name() +
                    ': routes, keyboard, layout, persistence and translated tooltips passed.'
            );
        } catch (error) {
            await captureBrowserFailure(browser, origin);
            throw error;
        } finally {
            await browser.close();
        }
    }
} finally {
    server.close();
    await once(server, 'close');
}
