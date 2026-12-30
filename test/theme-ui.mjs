import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDevServer } from '../scripts/dev-server.mjs';
import { installScreenshotBridge } from '../scripts/screenshot-fixtures.mjs';
import { captureBrowserFailure } from '../scripts/browser-failure.mjs';

// Real app markup and shared theme controllers; only native responses are isolated.
// A browser context reload/reopen is distinct from the separate native app restart check.
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const artifacts = process.env.PINEFETCH_THEME_ARTIFACTS || '/tmp/pinefetch-3.2.4-theme-screens';
await mkdir(artifacts, { recursive: true });
const tag = {
    id: 'theme-tag',
    name: 'Theme fixture',
    description: 'An isolated tag for the real editor and confirmation dialog.',
    color: '#35C9A5',
    created_at: '2026-12-07 10:00:00',
    updated_at: '2026-12-07 10:00:00',
    video_urls: [],
};
const deferred = () => {
    let resolve;
    const promise = new Promise(done => (resolve = done));
    return { promise, resolve };
};
const opposite = theme => (theme === 'light' ? 'dark' : 'light');

const installThemeObservation = () => {
    const evidence = { changes: [], firstStyledFrame: null };
    globalThis.__themeEvidence = evidence;
    new globalThis.MutationObserver(records => {
        for (const record of records) {
            if (record.type === 'attributes' && record.target === globalThis.document.documentElement) {
                evidence.changes.push({
                    previous: record.oldValue,
                    current: record.target.getAttribute('data-oj-theme'),
                });
            }
        }
    }).observe(globalThis.document, {
        attributes: true,
        subtree: true,
        attributeFilter: ['data-oj-theme'],
        attributeOldValue: true,
    });
    const sample = () => {
        if (globalThis.document.body && globalThis.document.styleSheets.length >= 2) {
            evidence.firstStyledFrame = {
                theme: globalThis.document.documentElement.getAttribute('data-oj-theme'),
                background: globalThis.getComputedStyle(globalThis.document.body).backgroundColor,
            };
        } else globalThis.requestAnimationFrame(sample);
    };
    globalThis.requestAnimationFrame(sample);
};

const server = createDevServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;

async function prepare(context) {
    const errors = [];
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        if (url.href === 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest') {
            return route.fulfill({ json: { tag_name: '2026.10.29' } });
        }
        return route.abort();
    });
    await context.addInitScript({
        content:
            '(' +
            installScreenshotBridge.toString() +
            ')(' +
            JSON.stringify({ videos: [], version, tags: [tag] }) +
            ');(' +
            installThemeObservation.toString() +
            ')();',
    });
    return errors;
}

async function ready(page) {
    await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);
    await page.evaluate(() => globalThis.document.fonts.ready);
}

async function assertTheme(page, theme, saved) {
    await page.waitForFunction(
        value => globalThis.document.documentElement.getAttribute('data-oj-theme') === value,
        theme
    );
    const chosen = page.locator('#settingsAppearancePanel input[type=radio]:checked');
    assert.deepEqual(await chosen.evaluateAll(nodes => nodes.map(node => node.value)), [saved || 'system', 'en']);
    assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('oj-theme')), saved);
    assert.equal(
        await page
            .locator('html')
            .evaluate(node => globalThis.getComputedStyle(node).getPropertyValue('--oj-accent').trim().toLowerCase()),
        theme === 'light' ? '#007d68' : '#5af4d4',
        'PineFetch branding must remain active in both themes'
    );
}

async function assertSemantic(page, selector, properties, pseudo = null) {
    const result = await page.locator(selector).evaluate(
        (node, { properties, pseudo }) => {
            const actual = globalThis.getComputedStyle(node, pseudo);
            const probe = globalThis.document.createElement('span');
            // An explicit library scope also catches stale OS palette overrides at the app root.
            probe.setAttribute('data-oj-theme', globalThis.document.documentElement.getAttribute('data-oj-theme'));
            // Fields are void elements; resolve the probe in their inherited theme scope.
            (node.closest('[data-oj-theme]') || globalThis.document.body).append(probe);
            const values = Object.entries(properties).map(([property, token]) => {
                probe.style[property] = `var(${token})`;
                return {
                    property,
                    token,
                    actual: actual[property],
                    expected: globalThis.getComputedStyle(probe)[property],
                };
            });
            probe.remove();
            return values;
        },
        { properties, pseudo }
    );
    for (const { property, token, actual, expected } of result)
        assert.equal(actual, expected, `${selector}${pseudo || ''} ${property} must use ${token}`);
}

async function appearance(page) {
    await page.locator('#viewSettingsBtn').click();
    await page.locator('#settingsAppearanceTab').click();
    await page.locator('#settingsAppearancePanel').waitFor();
}

async function snapshot(page, name) {
    await page.mouse.move(1, 1);
    await page.screenshot({ path: join(artifacts, name + '.png') });
}

async function checkBeforeStyles(browser, engine, theme) {
    const context = await browser.newContext({
        viewport: { width: 1400, height: 960 },
        colorScheme: opposite(theme),
        reducedMotion: 'reduce',
        storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'oj-theme', value: theme }] }] },
    });
    const stylesGate = deferred();
    const mainGate = deferred();
    try {
        const errors = await prepare(context);
        const stylePaths = new Set(['/styles.css', '/vendor/oli-designsystem/styles.css']);
        await context.route(origin + '/**', async route => {
            const pathname = new URL(route.request().url()).pathname;
            if (stylePaths.has(pathname)) {
                await stylesGate.promise;
            } else if (pathname === '/main.js') {
                await mainGate.promise;
            }
            return route.continue();
        });
        const page = await context.newPage();
        const heldRequests = Promise.all([...stylePaths, '/main.js'].map(path => page.waitForRequest(origin + path)));
        await page.goto(origin, { waitUntil: 'commit' });
        await heldRequests;
        // A deferred/module bootstrap, or a classic script placed after CSS, cannot pass this.
        await page.waitForFunction(
            value => globalThis.document.documentElement.getAttribute('data-oj-theme') === value,
            theme,
            { polling: 25 } // WebKit can defer animation frames until blocking CSS arrives.
        );
        assert.equal(await page.evaluate(() => globalThis.document.styleSheets.length), 0);
        assert.equal(await page.evaluate(() => globalThis.__pinefetchScreenshot.ready), false);
        stylesGate.resolve();
        await page.waitForFunction(() => globalThis.__themeEvidence.firstStyledFrame !== null);
        const evidence = await page.evaluate(() => globalThis.__themeEvidence);
        assert.equal(evidence.firstStyledFrame.theme, theme);
        assert(evidence.changes.length > 0);
        assert(
            evidence.changes.every(
                change => change.current === theme && (!change.previous || change.previous === theme)
            ),
            `${engine}: startup must never select the opposite stored theme`
        );
        await assertSemantic(page, 'body', { backgroundColor: '--oj-bg', color: '--oj-text' });
        assert.equal(
            evidence.firstStyledFrame.background,
            await page.locator('body').evaluate(node => globalThis.getComputedStyle(node).backgroundColor)
        );
        // The first styled frame is already correct while the app module is still held.
        assert.equal(await page.evaluate(() => globalThis.__pinefetchScreenshot.ready), false);
        mainGate.resolve();
        await ready(page);
        await appearance(page);
        await assertTheme(page, theme, theme);
        assert.deepEqual(errors, []);
    } catch (error) {
        await captureBrowserFailure(browser, origin, theme);
        throw error;
    } finally {
        stylesGate.resolve();
        mainGate.resolve();
        await context.close();
    }
}

async function checkLanguages(page) {
    const panel = page.locator('#settingsAppearancePanel');
    const choose = lang => panel.locator('label:has(input[value="' + lang + '"])').click();
    assert.equal(await panel.locator('.oj-app-settings').count(), 1);
    assert.equal(await page.locator('link[rel="icon"]').getAttribute('href'), '/assets/logo.svg');
    for (const logo of [page.locator('.oj-sidebar-brand > img'), panel.locator('img')]) {
        assert.equal(await logo.getAttribute('src'), '/assets/logo.svg');
        await logo.evaluate(image => image.decode());
    }
    assert.equal(await panel.locator('.oj-app-settings-identity h2').textContent(), 'PineFetch');
    assert.equal(await panel.locator('.oj-app-settings-identity .oj-caption').textContent(), version);
    const preferences = () =>
        page.evaluate(() =>
            ['magicImportEnabled', 'idImportEnabled', 'saveCaptions', 'saveThumbnails', 'notificationsEnabled'].map(
                id => globalThis.document.getElementById(id).checked
            )
        );
    const saved = await preferences();
    await page.evaluate(() => {
        globalThis.localStorage.setItem('test-unrelated', 'History');
        globalThis.document.getElementById('urlInput').value = 'Settings';
    });
    await choose('de');
    assert.equal(await page.locator('html').getAttribute('lang'), 'de');
    assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('pinefetch-language')), 'de');
    assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('oj-theme')), 'light');
    assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('test-unrelated')), 'History');
    assert.equal(await page.locator('#urlInput').inputValue(), 'Settings');
    assert.deepEqual(await preferences(), saved);
    assert.equal(await panel.getByRole('radio', { name: 'Hell' }).isChecked(), true);
    assert.equal(await page.locator('#viewHistoryBtn span').textContent(), 'Verlauf');
    assert.equal(await page.locator('#historySearchInput').getAttribute('placeholder'), 'Titel suchen');
    assert.equal(await page.locator('#queueAutoStartBtn').textContent(), 'Autostart aus');
    assert.equal(await page.locator('#historyDetailsTitle').innerText(), 'Videodetails');
    assert.equal(await page.locator('#fasterWhisperModelValue').textContent(), 'Schnell (base)');
    await panel.getByRole('button', { name: 'Über PineFetch' }).click();
    const modal = page.locator('dialog.oj-about-modal[open]');
    await modal.waitFor();
    assert.equal(await page.locator('.oj-about-modal').count(), 1);
    await modal.getByRole('button', { name: 'Schließen' }).click();
    await page.locator('#viewTagsBtn').click();
    await page.getByRole('button', { name: 'Tag Theme fixture öffnen' }).waitFor();
    await page.locator('[data-tags-create]').click();
    await page.getByRole('dialog', { name: 'Tag erstellen' }).waitFor();
    await page.keyboard.press('Escape');
    await page.reload();
    await ready(page);
    assert.equal(await page.locator('html').getAttribute('lang'), 'de');
    assert.match(await page.locator('#presetValue').innerText(), /Beste Qualität/);
    await appearance(page);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.waitForFunction(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth);
    await page.locator('#settingsCategories[aria-orientation="horizontal"]').waitFor();
    assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth));
    await page.setViewportSize({ width: 1400, height: 960 });
    await choose('en');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await page.locator('#viewHistoryBtn span').textContent(), 'History');
    assert.equal(await page.locator('#queueAutoStartBtn').textContent(), 'Auto-start: off');
    await panel.getByRole('button', { name: 'About PineFetch' }).click();
    await modal.getByRole('button', { name: 'Close' }).click();
    await assertTheme(page, 'light', 'light');
}

async function checkViews(page, theme, engine) {
    await page.locator('#viewDownloadBtn').click();
    await assertSemantic(page, 'body', { backgroundColor: '--oj-bg', color: '--oj-text' });
    await assertSemantic(page, '[data-oj-sidebar]', { backgroundColor: '--oj-bg-elevated', color: '--oj-text' });
    await assertSemantic(page, '.pinefetch-panel-left', { backgroundColor: '--oj-surface', color: '--oj-text' });
    await assertSemantic(page, '#urlInput', { backgroundColor: '--oj-field-bg', color: '--oj-field-text' });
    await page.locator('#presetTrigger').click();
    await page.locator('#presetMenu').waitFor();
    await assertSemantic(page, '#presetMenu', { backgroundColor: '--oj-surface', color: '--oj-text' });
    await page.keyboard.press('Escape');
    await page.locator('#viewHistoryBtn').click();
    await page.locator('#historyView').waitFor();
    await assertSemantic(page, '#historySearchInput', { backgroundColor: '--oj-field-bg', color: '--oj-field-text' });
    await page.locator('#viewTagsBtn').click();
    const tagOverview = page.locator('[data-tags-overview]');
    if (await tagOverview.isVisible()) await tagOverview.click();
    await page.getByRole('button', { name: 'Open tag Theme fixture', exact: true }).waitFor();
    await assertSemantic(page, '#tagsQuery', { backgroundColor: '--oj-field-bg', color: '--oj-field-text' });
    await page.locator('[data-tags-create]').click();
    await page.locator('#tagEditorDialog[open]').waitFor();
    await assertSemantic(page, '#tagEditorDialog', { backgroundColor: '--oj-surface', color: '--oj-text' });
    await assertSemantic(page, '#tagNameInput', { backgroundColor: '--oj-field-bg', color: '--oj-field-text' });
    await page.locator('[data-tag-cancel]').click();
    await page.getByRole('button', { name: 'Open tag Theme fixture', exact: true }).click();
    await page.locator('[data-tags-delete]').click();
    const confirmation = page.getByRole('dialog', { name: 'Delete tag?', exact: true });
    await confirmation.waitFor();
    await assertSemantic(page, 'dialog.oj-dialog[open]', { backgroundColor: '--oj-surface', color: '--oj-text' });
    await assertSemantic(page, 'dialog.oj-dialog[open]', { backgroundColor: '--oj-overlay' }, '::backdrop');
    await page.keyboard.press('Escape');
    await appearance(page);
    await page.setViewportSize({ width: 390, height: 900 });
    await page.waitForFunction(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth);
    assert(
        await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth),
        'Appearance must fit a narrow window'
    );
    await page.locator('#settingsCategories[aria-orientation="horizontal"]').waitFor();
    assert(await page.getByRole('radio', { name: 'System' }).isVisible());
    await snapshot(page, engine + '-' + theme + '-appearance-390');
    await page.setViewportSize({ width: 1400, height: 960 });
}

try {
    for (const engine of [chromium, webkit]) {
        const browser = await engine.launch();
        try {
            for (const theme of ['light', 'dark']) await checkBeforeStyles(browser, engine.name(), theme);
            const context = await browser.newContext({
                viewport: { width: 1400, height: 960 },
                colorScheme: 'light',
                reducedMotion: 'reduce',
            });
            let savedState;
            try {
                const errors = await prepare(context);
                const page = await context.newPage();
                await page.goto(origin);
                await ready(page);
                await appearance(page);
                await assertTheme(page, 'light', null);
                await page.emulateMedia({ colorScheme: 'dark' });
                await assertTheme(page, 'dark', null);
                await checkViews(page, 'dark', engine.name());
                await page.locator('#settingsAppearancePanel label').filter({ hasText: 'Light' }).click();
                await assertTheme(page, 'light', 'light');
                await checkViews(page, 'light', engine.name());
                // Explicit choice remains active as the OS changes in either direction.
                await page.emulateMedia({ colorScheme: 'light' });
                await assertTheme(page, 'light', 'light');
                await page.emulateMedia({ colorScheme: 'dark' });
                await assertTheme(page, 'light', 'light');
                await page.getByRole('radio', { name: 'Light' }).focus();
                await page.keyboard.press('ArrowRight');
                await assertTheme(page, 'dark', 'dark');
                await page.keyboard.press('ArrowLeft');
                await assertTheme(page, 'light', 'light');
                await page.keyboard.press('ArrowLeft');
                await assertTheme(page, 'dark', null);
                await page.keyboard.press('ArrowRight');
                await assertTheme(page, 'light', 'light');
                await page.reload();
                await ready(page);
                await appearance(page);
                await assertTheme(page, 'light', 'light');
                await page.waitForFunction(() => globalThis.__themeEvidence.firstStyledFrame !== null);
                await checkLanguages(page);
                savedState = await context.storageState();
                assert.deepEqual(errors, []);
            } catch (error) {
                await captureBrowserFailure(browser, origin);
                throw error;
            } finally {
                await context.close();
            }
            const reopened = await browser.newContext({
                viewport: { width: 1400, height: 960 },
                colorScheme: 'dark',
                reducedMotion: 'reduce',
                storageState: savedState,
            });
            try {
                const errors = await prepare(reopened);
                const page = await reopened.newPage();
                await page.goto(origin);
                await ready(page);
                await appearance(page);
                await assertTheme(page, 'light', 'light');
                assert.equal(await page.evaluate(() => globalThis.__themeEvidence.firstStyledFrame.theme), 'light');
                assert.deepEqual(errors, []);
            } catch (error) {
                await captureBrowserFailure(browser, origin, 'reopened');
                throw error;
            } finally {
                await reopened.close();
            }
            console.log(
                `[test:theme-ui] ${engine.name()}: pre-style bootstrap/first frame, system tracking, keyboard toggle, persisted reload/reopen, semantic views/forms/menus/dialogs and narrow Appearance passed.`
            );
        } finally {
            await browser.close();
        }
    }
} finally {
    await new Promise(resolve => server.close(resolve));
}
