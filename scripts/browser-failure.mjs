import { basename, join } from 'node:path';

// Capture only pages served by this test's local fixture before teardown.
export async function captureBrowserFailure(browser, origin, scenario) {
    const directory = process.env.BROWSER_EVIDENCE_DIR;
    if (!directory || !browser || !origin) return;
    try {
        const stem = [basename(process.argv[1], '.mjs'), browser.browserType().name(), scenario]
            .filter(Boolean)
            .join('-')
            .replace(/[^a-zA-Z0-9_-]/g, '_');
        const pages = browser.contexts().flatMap(context => context.pages());
        let index = 0;
        for (const page of pages) {
            if (page.isClosed() || new URL(page.url()).origin !== origin) continue;
            await page.screenshot({
                path: join(directory, `${stem}-${++index}.png`),
                scale: 'css',
                timeout: 5000,
            });
        }
    } catch {
        // A crashed page or unavailable output path must not mask the test failure.
        console.warn('[browser-evidence] Could not capture the failed fixture.');
    }
}
