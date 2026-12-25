import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { captureBrowserFailure } from './browser-failure.mjs';
import { createDevServer } from './dev-server.mjs';
import { installScreenshotBridge } from './screenshot-fixtures.mjs';
import { withScreenshotOutput } from './screenshot-output.mjs';

const outputDirectory = fileURLToPath(new URL('../src/images/mockups/', import.meta.url));
const fixtureDirectory = fileURLToPath(new URL('../test/fixtures/screenshots/', import.meta.url));
const links = JSON.parse(await readFile(new URL('../test/links.json', import.meta.url), 'utf8'));
assert(
    Array.isArray(links) && links.length > 0 && links.every(url => typeof url === 'string'),
    'test/links.json must contain URLs.'
);
const metadata = JSON.parse(await readFile(join(fixtureDirectory, 'videos.json'), 'utf8'));
const videos = await Promise.all(
    links.map(async (url, index) => {
        const video = metadata.find(video => video.url === url);
        assert(video, `Add metadata and a thumbnail for ${url} to test/fixtures/screenshots/videos.json.`);
        const thumbnail = await readFile(join(fixtureDirectory, video.thumbnail));
        return {
            ...video,
            duration: 510 + index * 72,
            thumbnail: `data:image/jpeg;base64,${thumbnail.toString('base64')}`,
        };
    })
);
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const ocr = JSON.parse(await readFile(join(fixtureDirectory, 'ocr.json'), 'utf8'));
assert(
    videos.some(video => video.url === ocr.url),
    'The OCR fixture must belong to a video in test/links.json.'
);
ocr.frame = `data:image/jpeg;base64,${(await readFile(join(fixtureDirectory, ocr.frame))).toString('base64')}`;

const social = JSON.parse(await readFile(join(fixtureDirectory, 'social_insights.json'), 'utf8'));
const keywords = JSON.parse(await readFile(join(fixtureDirectory, 'keywords.json'), 'utf8'));
const ai = JSON.parse(await readFile(join(fixtureDirectory, 'ai_summary.json'), 'utf8'));
const tags = JSON.parse(await readFile(join(fixtureDirectory, 'tags.json'), 'utf8'));
assert.equal(social.url, ocr.url);
assert.equal(keywords.url, ocr.url);
assert.equal(ai.url, ocr.url);
assert.equal(ai.transcript, keywords.transcript);
assert.match(ai.transcript_hash, /^[a-f\d]{64}$/);
assert.equal(ai.transcript_hash, createHash('sha256').update(ai.transcript).digest('hex'));
assert(ai.summary.quick_summary && ai.summary.key_takeaways.length >= 3 && ai.summary.key_takeaways.length <= 8);
assert(
    ai.messages.some(message => message.role === 'user') && ai.messages.some(message => message.role === 'assistant')
);
assert.deepEqual(
    keywords.ocr,
    ocr.frames.map(frame => frame.full_text)
);
assert(Array.isArray(tags) && tags.length > 0, 'Add example tags to the screenshot fixtures.');
assert.equal(new Set(tags.map(tag => tag.id)).size, tags.length, 'Screenshot tag IDs must be unique.');
for (const tag of tags) {
    assert(tag.id && tag.name && /^#[\dA-F]{6}$/i.test(tag.color), 'Screenshot tags need an ID, name and HEX color.');
    assert(Array.isArray(tag.video_urls), 'Screenshot tags need a video_urls assignment list.');
    assert.equal(new Set(tag.video_urls).size, tag.video_urls.length, 'Screenshot tag assignments must be unique.');
    for (const url of tag.video_urls) {
        assert(
            videos.some(video => video.url === url),
            `Missing tagged screenshot video: ${url}`
        );
    }
}
const primaryTag = tags[0];
assert(primaryTag.video_urls.length > 0, 'The first screenshot tag must have saved content.');
const taggedHistoryIds = videos
    .flatMap((video, index) => (primaryTag.video_urls.includes(video.url) ? [`history-${index + 1}`] : []))
    .sort();

export async function captureScreenshots(directory = outputDirectory) {
    await withScreenshotOutput(directory, async captureDirectory => {
        const server = createDevServer();
        let browser;
        let origin;
        try {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            origin = `http://127.0.0.1:${server.address().port}`;
            browser = await chromium.launch();
            const context = await browser.newContext({
                viewport: { width: 1400, height: 1080 },
                deviceScaleFactor: 2,
                locale: 'en-GB',
                timezoneId: 'Europe/Vienna',
                colorScheme: 'dark',
                reducedMotion: 'reduce',
            });
            // Keep captures offline, including the Settings version check.
            await context.route('**/*', async route => {
                const url = route.request().url();
                if (new URL(url).origin === origin) return route.continue();
                if (url === 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest') {
                    return route.fulfill({ json: { tag_name: '2026.09.19' } });
                }
                return route.abort('blockedbyclient');
            });
            await context.addInitScript(() => globalThis.localStorage.setItem('pinefetch.sidebar.collapsed', 'true'));
            await context.addInitScript(installScreenshotBridge, { videos, version, ocr, social, keywords, ai, tags });
            const page = await context.newPage();
            const errors = [];
            page.on('pageerror', error => errors.push(error.message));
            page.on('console', message => {
                if (message.type() === 'error') errors.push(message.text());
            });
            await page.clock.setFixedTime(new Date('2026-09-20T12:00:00Z'));
            await page.goto(origin);
            await page.waitForFunction(() => globalThis.__pinefetchScreenshot?.ready);

            const capture = async (filename, aliases = []) => {
                assert.equal(await page.locator('[data-oj-sidebar-toggle]').getAttribute('aria-expanded'), 'false');
                // CSS backgrounds are not covered by document.images: decode both kinds.
                await page.evaluate(async () => {
                    await globalThis.document.fonts.ready;
                    const urls = new Set();
                    for (const element of globalThis.document.querySelectorAll('img, .pinefetch-media-thumbnail')) {
                        if (!element.checkVisibility()) continue;
                        const background = globalThis.getComputedStyle(element).backgroundImage;
                        const url =
                            element.tagName === 'IMG' ? element.src : background.match(/^url\(["']?(.*?)["']?\)$/)?.[1];
                        if (url) urls.add(url);
                    }
                    await Promise.all(
                        [...urls].map(async url => {
                            const image = new globalThis.Image();
                            image.src = url;
                            await image.decode();
                        })
                    );
                    globalThis.document.activeElement?.blur();
                });
                await page.mouse.move(0, 0);
                await page.evaluate(
                    () =>
                        new Promise(resolve =>
                            globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))
                        )
                );
                await page.locator('[role="tooltip"]:visible').first().waitFor({ state: 'hidden' });
                const png = await page.screenshot({ animations: 'disabled', caret: 'hide' });
                assert.deepEqual(errors, [], 'The screenshot page reported errors.');
                assert.deepEqual(
                    await page.locator('.pinefetch-log-line.oj-status-error').allTextContents(),
                    [],
                    'A screenshot fixture command failed.'
                );
                await sharp(png).webp({ quality: 90, effort: 6 }).toFile(join(captureDirectory, filename));
                console.log(`[screenshots] ${filename}`);
                for (const alias of aliases) {
                    await copyFile(join(captureDirectory, filename), join(captureDirectory, alias));
                    console.log(`[screenshots] ${alias}`);
                }
            };

            for (const [index, url] of links.entries()) {
                await page.locator('#urlInput').fill(url);
                await page.locator('#loadInfoBtn').click();
                await page.waitForFunction(
                    title => globalThis.document.querySelector('#infoTitle').textContent === title,
                    videos[index].title
                );
                await page.locator('#startDownloadBtn').click();
                await page.waitForFunction(
                    count => globalThis.document.querySelectorAll('.pinefetch-queue-item').length === count,
                    index + 1
                );
            }
            assert.deepEqual(await page.evaluate(() => globalThis.__pinefetchScreenshot.queuedUrls), links);
            // Leave a populated preview beside the complete queue.
            await page.locator('#urlInput').fill(links.at(-1));
            await page.locator('#loadInfoBtn').click();
            await page.waitForFunction(
                title => globalThis.document.querySelector('#infoTitle').textContent === title,
                videos.at(-1).title
            );
            await capture('download.webp');

            await page.locator('#viewHistoryBtn').click();
            await page.waitForFunction(
                count => globalThis.document.querySelectorAll('.pinefetch-history-item').length === count,
                links.length
            );
            await page.waitForFunction(
                count => globalThis.document.querySelector('#historyVideoCount').textContent === String(count),
                links.length
            );
            const openTabs = page.locator('#historyOpenTabs');
            assert.equal(await openTabs.getByRole('tab').count(), 1);
            assert.equal(await page.locator('#historyHomeTab').getAttribute('title'), 'History');
            assert.equal(await page.locator('#historyHomeTab').getAttribute('aria-selected'), 'true');

            await page.locator('.pinefetch-history-open-btn').first().click({ button: 'right' });
            await page.locator('#historyShowMoreDataBtn').click();
            await page.locator('#historyDetailsContent').waitFor({ state: 'visible' });
            assert.equal(await openTabs.getByRole('tab', { selected: true }).textContent(), videos[0].title);
            await capture('more_data.webp');
            await page.locator('#historyHomeTab').click();

            const ocrHistoryId = `history-${videos.findIndex(video => video.url === ocr.url) + 1}`;
            await page
                .locator(`[data-history-id="${ocrHistoryId}"] .pinefetch-history-open-btn`)
                .click({ button: 'right' });
            await page.locator('#historyOpenOcrBtn').click();
            await page.locator('#historyOcrPanel').waitFor({ state: 'visible' });
            await page.waitForFunction(
                () => globalThis.document.querySelector('#historyOcrStatus').textContent === 'OCR complete'
            );
            assert.deepEqual(
                await page.locator('#historyOcrText .oj-text').allTextContents(),
                ocr.frames.map(frame => frame.full_text),
                'The OCR screenshot must show all fixture frame texts.'
            );
            await page.locator('#historyOcrText .pinefetch-ocr-select').first().click();
            await page.locator('#historyOcrFrame').waitFor({ state: 'visible' });
            assert.equal(await page.locator('#historyOcrFrame').getAttribute('src'), ocr.frame);
            assert.equal(await page.locator('#historyOcrCopyBtn').isEnabled(), true);
            await capture('ocr.webp');

            await page.locator('#historySocialTab').click();
            await page.waitForFunction(
                () =>
                    globalThis.document.querySelectorAll('#historySocialMetrics .pinefetch-social-metric').length === 9
            );
            assert.equal(await page.locator('#historySocialLoadBtn').textContent(), 'Refresh Social Insights');
            await capture('social_insights.webp');

            await page.locator('#historyKeywordsTab').click();
            await page.waitForFunction(
                count => globalThis.document.querySelectorAll('#historyKeywordsRows tr').length === count,
                keywords.result.terms.length
            );
            assert.deepEqual(
                await page.locator('#historyKeywordsRows th').allTextContents(),
                keywords.result.terms.map(term => term.term)
            );
            await capture('keywords.webp');

            await page.locator('#historyAiTab').click();
            await page.locator('[data-ai-summary]').waitFor({ state: 'visible' });
            await page.waitForFunction(() => !globalThis.document.querySelector('[data-ai-question]').disabled);
            assert.equal(await page.locator('[data-ai-summary-text]').textContent(), ai.summary.quick_summary);
            assert.deepEqual(
                await page.locator('[data-ai-takeaways] > li').allTextContents(),
                ai.summary.key_takeaways
            );
            assert.equal(await page.locator('[data-ai-messages] > li').count(), ai.messages.length);
            assert.equal(await page.locator('[data-ai-summary-panel]').isVisible(), true);
            assert.equal(await page.locator('[data-ai-chat]').isVisible(), true);
            assert.equal(await page.locator('[data-ai-load-status]').textContent(), '');
            await capture('ai_summary.webp');

            await page.locator('#historyDetailsCreatorBtn').click();
            await page.waitForFunction(
                () => globalThis.document.querySelector('#historyAccountSocialMetrics').childElementCount === 1
            );
            assert.equal(
                await openTabs.getByRole('tab', { selected: true }).textContent(),
                await page.locator('#historyAccountTitle').textContent()
            );
            await capture('account.webp');
            await page.locator('#historyHomeTab').click();
            await page.locator('#historyView').waitFor();
            assert.equal(await page.locator('#historyHomeTab').getAttribute('aria-selected'), 'true');
            await capture('history.webp');

            await page.locator('#viewTagsBtn').click();
            assert.equal(await page.locator('#historyHomeTab').getAttribute('title'), 'Tags');
            assert.equal(await page.locator('#historyHomeTab').getAttribute('aria-selected'), 'true');
            assert.equal(await page.locator('#viewTagsBtn').getAttribute('aria-current'), 'page');
            const tagsView = page.locator('#tagsView');
            await tagsView.waitFor({ state: 'visible' });
            await page.waitForFunction(
                count =>
                    globalThis.document.querySelectorAll('#tagsView .pinefetch-tag-definition').length === count &&
                    globalThis.document.querySelector('#tagsView [data-tags-feedback]').hidden,
                tags.length
            );
            for (const tag of tags) {
                const row = tagsView.locator(`[data-tag-id="${tag.id}"]`);
                assert.equal(await row.locator('.pinefetch-tag-definition-name').textContent(), tag.name);
                assert.deepEqual(await row.locator('.pinefetch-tag-definition-counts span').allTextContents(), [
                    `${tag.video_urls.length} saved items`,
                    `${tag.video_urls.length} accounts`,
                ]);
            }
            await capture('tags.webp');

            await tagsView.locator(`[data-tag-id="${primaryTag.id}"] .pinefetch-tag-definition-open`).click();
            await page.locator('#tagContentPanel').waitFor({ state: 'visible' });
            await page.waitForFunction(
                count =>
                    globalThis.document.querySelectorAll('#tagsView [data-tags-content] [data-history-id]').length ===
                        count && globalThis.document.querySelector('#tagsView [data-tags-feedback]').hidden,
                taggedHistoryIds.length
            );
            const taggedContent = tagsView.locator('[data-tags-content] [data-history-id]');
            assert.deepEqual(
                (await taggedContent.evaluateAll(rows => rows.map(row => row.dataset.historyId))).sort(),
                taggedHistoryIds,
                'The tag Content screenshot must show the assigned fixture videos.'
            );
            assert.equal(await tagsView.locator('#tagsTitle .pinefetch-tag-name').textContent(), primaryTag.name);
            const tagChipNames = await taggedContent.locator('.pinefetch-tag-name').allTextContents();
            assert.equal(
                tagChipNames.filter(name => name === primaryTag.name).length,
                taggedHistoryIds.length,
                'Each tagged video must show its tag chip.'
            );
            await capture('tag_content.webp');

            await page.locator('#tagAccountsTab').click();
            await page.locator('#tagAccountsPanel').waitFor({ state: 'visible' });
            // These cached videos have no verified creator IDs, so each saved item stays separate.
            await page.waitForFunction(
                count =>
                    globalThis.document.querySelectorAll('#tagsView [data-tags-accounts] [data-history-id]').length ===
                        count && globalThis.document.querySelector('#tagsView [data-tags-feedback]').hidden,
                taggedHistoryIds.length
            );
            const taggedAccounts = tagsView.locator('[data-tags-accounts] [data-history-id]');
            assert.deepEqual(
                (await taggedAccounts.evaluateAll(rows => rows.map(row => row.dataset.historyId))).sort(),
                taggedHistoryIds,
                'The tag Accounts screenshot must preserve unverified creator entries.'
            );
            await capture('tag_accounts.webp');

            await page.locator('#viewSettingsBtn').click();
            const settingsCaptures = [
                {
                    category: 'Downloads',
                    title: 'Downloads',
                    filename: 'settings_downloads',
                    aliases: ['settings.webp'],
                },
                { category: 'Files', title: 'Files & Metadata', filename: 'settings_files_metadata' },
                { category: 'Browser', title: 'Browser', filename: 'settings_browser' },
                {
                    category: 'Import',
                    title: 'Browser Import',
                    filename: 'settings_browser_import',
                    aliases: ['browser_import.webp'],
                },
                { category: 'Appearance', title: 'Settings', filename: 'settings_appearance' },
                { category: 'Diagnostics', title: 'Diagnostics', filename: 'settings_diagnostics' },
            ];
            assert.deepEqual(
                await page.locator('#settingsCategories [role="tab"]').evaluateAll(tabs => tabs.map(tab => tab.id)),
                settingsCaptures.map(({ category }) => `settings${category}Tab`),
                'Every Settings category needs a screenshot.'
            );
            const settingsScroll = page.locator('#settingsContent');
            for (const { category, title, filename, aliases } of settingsCaptures) {
                const tab = page.locator(`#settings${category}Tab`);
                const panel = page.locator(`#settings${category}Panel`);
                await tab.click();
                await panel.waitFor({ state: 'visible' });
                assert.equal(await tab.getAttribute('aria-selected'), 'true');
                assert.equal(await page.locator('.pinefetch-settings-category:visible').count(), 1);
                assert.equal(
                    await panel
                        .locator(
                            category === 'Appearance' ? '.oj-app-settings h1' : '.pinefetch-settings-category-header h3'
                        )
                        .textContent(),
                    title
                );
                if (category === 'Import') {
                    await page.waitForFunction(
                        () => globalThis.document.querySelector('#linkDumpServerStatusBadge').textContent === 'Running'
                    );
                    await page.locator('.pinefetch-link-dump-secret-item').waitFor({ state: 'visible' });
                }
                if (category === 'Diagnostics') {
                    await page.waitForFunction(() =>
                        ['[data-ytdlp-diagnostics]', '[data-codex-diagnostics]'].every(
                            selector =>
                                globalThis.document.querySelector(selector).getAttribute('aria-busy') === 'false'
                        )
                    );
                    assert.equal(await page.locator('#ytDlpInstalledVersion').textContent(), 'Installed · v2026.09.19');
                    assert.equal(
                        await page.locator('[data-ytdlp-release]').textContent(),
                        'Latest release: v2026.09.19'
                    );
                    assert.equal(await page.locator('[data-codex-status]').textContent(), 'Connected');
                    assert.equal(await page.locator('[data-codex-version]').textContent(), '· v0.164.0');
                }
                await settingsScroll.evaluate(element => {
                    element.scrollTop = 0;
                });
                await capture(`${filename}.webp`, aliases);
                // Include the rest of long categories at the normal app window size.
                let pageNumber = 1;
                while (
                    await settingsScroll.evaluate(
                        element => element.scrollTop + element.clientHeight < element.scrollHeight - 1
                    )
                ) {
                    const moved = await settingsScroll.evaluate(element => {
                        const previous = element.scrollTop;
                        element.scrollTop += Math.max(1, element.clientHeight * 0.8);
                        return element.scrollTop > previous;
                    });
                    assert(moved, `${title} must scroll to its remaining settings.`);
                    await capture(`${filename}_${++pageNumber}.webp`);
                }
            }
            await context.close();
        } catch (error) {
            await captureBrowserFailure(browser, origin);
            throw error;
        } finally {
            try {
                await browser?.close();
            } finally {
                server.closeAllConnections();
                if (server.listening) {
                    await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
                }
            }
        }
    });
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] || '')).href) {
    if (process.argv.includes('--list')) await import('./list-screenshots.mjs');
    else await captureScreenshots();
}
