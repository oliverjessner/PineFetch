import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncIcons, stableIcns } from '../scripts/sync-icons.mjs';

test('desktop icons are reproducible from the web logo and cover every bundle size', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'app-icons-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = new URL('../src-tauri/', import.meta.url);
    const { build, bundle } = JSON.parse(await readFile(new URL('tauri.conf.json', root), 'utf8'));
    const logo = new URL(build.frontendDist + '/assets/logo.svg', root);
    const svg = await readFile(logo, 'utf8');
    assert.match(svg, /<rect width="1024" height="1024" rx="224" fill="#[0-9a-f]{6}"\s*\/>/i);
    assert.doesNotMatch(svg, /opacity|<image\b|<mask\b/i);
    await syncIcons(dir);
    const names = (await readdir(dir)).sort();
    assert.deepEqual(
        names.map(name => 'icons/' + name),
        [...bundle.icon].sort()
    );
    const stamp = new Date('2020-01-01T00:00:00Z');
    for (const name of names) {
        const path = join(dir, name);
        const generated = await readFile(path);
        assert.ok(generated.length > 0);
        const tracked = await readFile(new URL('icons/' + name, root));
        if (name.endsWith('.png')) {
            assert.equal(generated.readUInt32BE(16), tracked.readUInt32BE(16));
            assert.equal(generated.readUInt32BE(20), tracked.readUInt32BE(20));
        } else if (name.endsWith('.icns')) {
            assert.deepEqual(stableIcns(tracked), tracked);
        }
        await utimes(path, stamp, stamp);
    }
    await syncIcons(dir);
    for (const name of names) assert.equal((await stat(join(dir, name))).mtimeMs, stamp.getTime(), name);
});
