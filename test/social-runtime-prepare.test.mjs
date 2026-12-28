import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const unix = process.platform !== 'win32';
async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'pinefetch social recovery '));
    t.after(() => rm(root, { recursive: true, force: true }));
    const write = async (file, contents) => {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), contents);
    };
    await write('package.json', '{}');
    await write('package-lock.json', '{}');
    const nodeVersion = (await readFile(new URL('../.node-version', import.meta.url), 'utf8')).trim();
    await write('.node-version', `${nodeVersion}\n`);
    for (const name of ['prepare-social-runtime.mjs', 'mutation-lock.mjs']) {
        await mkdir(join(root, 'scripts'), { recursive: true });
        await copyFile(new URL(`../scripts/${name}`, import.meta.url), join(root, 'scripts', name));
    }
    await write('native/social-insights.cjs', 'module.exports = {};');
    await write('native/social-browser.cjs', 'exports.verifyBrowserRuntime = async () => "fixture Chromium";');
    await write(
        'no-network.mjs',
        'import {appendFileSync} from "node:fs"; globalThis.fetch = async url => { appendFileSync(new URL("./network-attempt", import.meta.url), url + "\\n"); throw new Error("offline fixture"); };'
    );
    const files = [
        'package.json',
        'package-lock.json',
        'native/social-insights.cjs',
        'native/social-browser.cjs',
        'scripts/prepare-social-runtime.mjs',
    ];
    const key = createHash('sha256')
        .update(`${nodeVersion}/${process.platform}/${process.arch}`)
        .update(Buffer.concat(await Promise.all(files.map(file => readFile(join(root, file))))))
        .digest('hex');
    const runtime = join(root, 'src-tauri', 'resources', 'social-runtime');
    const previous = `${runtime}.previous`;
    const seed = async (directory, marker = key, label = 'original') => {
        await mkdir(join(directory, 'node_modules', 'fetchary'), { recursive: true });
        await writeFile(join(directory, 'node_modules', 'fetchary', 'index.js'), 'module.exports = {};');
        await writeFile(join(directory, '.inputs'), marker);
        await writeFile(join(directory, 'identity'), label);
        for (const name of ['social-insights.cjs', 'social-browser.cjs'])
            await copyFile(join(root, 'native', name), join(directory, name));
        // Real subprocess/require/verification flow with a deliberately small
        // local fixture. Native browser relocation is tested separately.
        const executable = join(directory, 'node');
        const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
        await writeFile(
            executable,
            `#!/bin/sh\nif [ "$1" = --version ]; then echo ${shellQuote('v' + nodeVersion)}; else exec ${shellQuote(process.execPath)} "$@"; fi\n`
        );
        await chmod(executable, 0o755);
    };
    const run = () =>
        spawnSync(process.execPath, [join(root, 'scripts', 'prepare-social-runtime.mjs')], {
            env: {
                ...process.env,
                PINEFETCH_MUTATION_LOCK: '',
                NODE_OPTIONS: `--import=${pathToFileURL(join(root, 'no-network.mjs')).href}`,
            },
            encoding: 'utf8',
            timeout: 10000,
        });
    return { root, runtime, previous, seed, run };
}

test('changing .node-version invalidates the cache and selects the pinned archive', { skip: !unix }, async t => {
    const f = await fixture(t);
    await f.seed(f.runtime);
    await writeFile(join(f.root, '.node-version'), '99.0.1\n');
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /offline fixture/);
    assert.doesNotMatch(result.stdout, /Reusing bundled/);
    const urls = (await readFile(join(f.root, 'network-attempt'), 'utf8')).trim().split('\n');
    assert.deepEqual(urls, [
        'https://nodejs.org/dist/v99.0.1/SHASUMS256.txt',
        `https://nodejs.org/dist/v99.0.1/node-v99.0.1-${process.platform}-${process.arch}.tar.gz`,
    ]);
});

test('a Node version range is rejected before downloading the runtime', { skip: !unix }, async t => {
    const f = await fixture(t);
    await writeFile(join(f.root, '.node-version'), '^26.0.0\n');
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /exact Node.js version in \.node-version/);
    assert(!(await readdir(f.root)).includes('network-attempt'));
});

test(
    'restart after the first publication rename restores and reuses the runtime without network',
    { skip: !unix },
    async t => {
        const f = await fixture(t);
        await f.seed(f.runtime);
        // Persist exactly the state left between rename(runtime, previous) and
        // rename(stage, runtime), with no process-local rollback left to run.
        await rename(f.runtime, f.previous);
        const result = f.run();
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Restored the previous/);
        assert.match(result.stdout, /Reusing bundled/);
        assert.equal(await readFile(join(f.runtime, 'identity'), 'utf8'), 'original');
        assert.deepEqual(await readdir(dirname(f.runtime)), ['social-runtime']);
        assert(!(await readdir(f.root)).includes('network-attempt'));
        assert(!(await readdir(f.root)).includes('.pinefetch-runtime.lock'));
    }
);

test('a partial destination is replaced only by a validated previous runtime', { skip: !unix }, async t => {
    const f = await fixture(t);
    await f.seed(f.previous);
    await mkdir(f.runtime);
    await writeFile(join(f.runtime, 'partial'), 'interrupted write');
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(join(f.runtime, 'identity'), 'utf8'), 'original');
    assert(!(await readdir(f.runtime)).includes('partial'));
    assert(!(await readdir(f.root)).includes('network-attempt'));
});

test('a current valid runtime wins over a leftover previous directory', { skip: !unix }, async t => {
    const f = await fixture(t);
    await f.seed(f.runtime, undefined, 'current');
    await f.seed(f.previous, 'old fingerprint', 'previous');
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /Restored/);
    assert.equal(await readFile(join(f.runtime, 'identity'), 'utf8'), 'current');
    assert.deepEqual(await readdir(dirname(f.runtime)), ['social-runtime']);
    assert(!(await readdir(f.root)).includes('network-attempt'));
});

test('an invalid previous tree is retained and cannot masquerade as a reusable cache', { skip: !unix }, async t => {
    const f = await fixture(t);
    await f.seed(f.previous);
    await writeFile(join(f.previous, 'social-browser.cjs'), 'throw new Error("broken browser");');
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /offline fixture/);
    assert.equal(await readFile(join(f.previous, 'identity'), 'utf8'), 'original');
    assert.doesNotMatch(result.stdout, /Restored|Reusing/);
    assert(!(await readdir(dirname(f.runtime))).some(name => name.startsWith('.social-runtime-')));
    assert(!(await readdir(f.root)).includes('.pinefetch-runtime.lock'));
});

test('valid older inputs are restored before an offline rebuild fails', { skip: !unix }, async t => {
    const f = await fixture(t);
    await f.seed(f.previous, 'older inputs');
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /Restored the previous/);
    assert.doesNotMatch(result.stdout, /Reusing bundled/);
    assert.equal(await readFile(join(f.runtime, 'identity'), 'utf8'), 'original');
    assert.equal(await readFile(join(f.runtime, '.inputs'), 'utf8'), 'older inputs');
    assert.deepEqual(await readdir(dirname(f.runtime)), ['social-runtime']);
});
