import assert from 'node:assert/strict';
import { basename, dirname } from 'node:path';
import test from 'node:test';
import { captureBrowserFailure } from '../scripts/browser-failure.mjs';

const origin = 'http://127.0.0.1:1234';
const browserWith = (...pages) => ({
    browserType: () => ({ name: () => 'webkit' }),
    contexts: () => [{ pages: () => pages }],
});

test('failure screenshots are opt-in and limited to live fixture pages', async t => {
    const paths = [];
    const fixture = {
        isClosed: () => false,
        url: () => origin + '/?private-parameter',
        screenshot: async ({ path }) => paths.push(path),
    };
    const browser = browserWith(
        fixture,
        { ...fixture, url: () => origin + '5/' },
        { ...fixture, isClosed: () => true }
    );
    t.mock.property(process, 'env', { ...process.env, BROWSER_EVIDENCE_DIR: '' });
    await captureBrowserFailure(browser, origin);
    assert.deepEqual(paths, []);

    process.env.BROWSER_EVIDENCE_DIR = 'evidence';
    await captureBrowserFailure(browser, origin, '../first');
    await captureBrowserFailure(browser, origin, 'second');
    assert.equal(new Set(paths).size, 2);
    for (const path of paths) {
        assert.equal(dirname(path), 'evidence');
        assert.match(basename(path), /^[\w-]+-webkit-[\w-]+\.png$/);
    }
});

test('a crashed page cannot replace the original test failure', async t => {
    t.mock.property(process, 'env', { ...process.env, BROWSER_EVIDENCE_DIR: 'evidence' });
    const warn = t.mock.method(console, 'warn', () => {});
    const browser = browserWith({
        isClosed: () => false,
        url: () => origin,
        screenshot: async () => {
            throw new Error('page crashed');
        },
    });
    await captureBrowserFailure(browser, origin);
    assert.equal(warn.mock.callCount(), 1);
});
