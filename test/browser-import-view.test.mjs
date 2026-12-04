import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserImportView } from '../src/browser-import-view.js';

test('Browser Import loads and caches its overview without authentication controls or config access', async () => {
    let overviewReads = 0;
    const view = createBrowserImportView({
        els: {},
        api: {
            available: true,
            getConfig: () => {
                assert.fail('Browser Import must not load browser authentication');
            },
            getLinkDumpOverview: async () => {
                overviewReads++;
                return { settings: {}, secrets: [] };
            },
        },
        appendLog: message => assert.fail(message),
    });
    assert.equal(view.hasOverview(), false);
    await view.syncLinkDumpOverview();
    assert.equal(view.hasOverview(), true);
    assert.equal(overviewReads, 1);
});

test('Link Dump overview failure remains retryable without involving authentication', async () => {
    let attempts = 0;
    const errors = [];
    const view = createBrowserImportView({
        els: {},
        api: {
            available: true,
            getLinkDumpOverview: async () => {
                if (!attempts++) throw new Error('Server unavailable');
                return { settings: {}, secrets: [] };
            },
        },
        appendLog: message => errors.push(message),
    });
    await view.syncLinkDumpOverview();
    assert.equal(view.hasOverview(), false);
    assert.match(errors[0], /Server unavailable/);
    await view.syncLinkDumpOverview();
    assert.equal(view.hasOverview(), true);
});

test('concurrent overview reads share their request and a rejected read releases the retry', async () => {
    const firstReply = Promise.withResolvers();
    const errors = [];
    let reads = 0;
    const view = createBrowserImportView({
        els: {},
        api: {
            available: true,
            getLinkDumpOverview: () => {
                reads++;
                return reads === 1 ? firstReply.promise : Promise.resolve({ settings: {}, secrets: [] });
            },
        },
        appendLog: message => errors.push(message),
    });
    const first = view.syncLinkDumpOverview();
    assert.equal(view.syncLinkDumpOverview(), first);
    assert.equal(reads, 1);
    assert.equal(view.hasOverview(), false);
    firstReply.reject(new Error('Synthetic overview failure'));
    await first;
    assert.equal(view.hasOverview(), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Synthetic overview failure/);
    await view.syncLinkDumpOverview();
    assert.equal(reads, 2);
    assert.equal(view.hasOverview(), true);
});

test('an unavailable native bridge leaves Browser Import unloaded without invoking it', async () => {
    const view = createBrowserImportView({
        els: {},
        api: { available: false, getLinkDumpOverview: () => assert.fail('No native bridge is available') },
        appendLog: message => assert.fail(message),
    });
    await view.syncLinkDumpOverview();
    assert.equal(view.hasOverview(), false);
});
