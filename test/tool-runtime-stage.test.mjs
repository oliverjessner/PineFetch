import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { stageToolRuntime } from '../scripts/tool-runtime-stage.mjs';

const unix = process.platform !== 'win32';
const names = { ffmpeg: ['ffmpeg', 'ffprobe'], deno: ['deno'] };
async function fixture(t, kind) {
    const root = await mkdtemp(join(tmpdir(), 'pinefetch staged tools '));
    t.after(() => rm(root, { recursive: true, force: true }));
    const current = join(root, 'src-tauri', 'resources', `${kind}-runtime`);
    const stage = `${current}.staging`;
    const previous = `${current}.previous`;
    await mkdir(dirname(current), { recursive: true });
    const seed = async (directory, label, { invalid = false, failAfterMove = false, versionAfterMove = null } = {}) => {
        await mkdir(join(directory, 'bin'), { recursive: true });
        await writeFile(join(directory, 'identity'), label);
        await writeFile(
            join(directory, `.pinefetch-${kind}-runtime`),
            names[kind].map(name => `${name}=${label}\n`).join('')
        );
        for (const name of names[kind]) {
            const binary = join(directory, 'bin', name);
            const response = `${name}${name === 'deno' ? '' : ' version'} ${label}`;
            const guard = invalid
                ? 'exit 9\n'
                : failAfterMove
                  ? 'case "$0" in *.staging/bin/*) ;; *) exit 8;; esac\n'
                  : '';
            const movedResponse = `${name}${name === 'deno' ? '' : ' version'} ${versionAfterMove}`;
            const output = versionAfterMove
                ? `case "$0" in *.staging/bin/*) echo '${response}';; *) echo '${movedResponse}';; esac\n`
                : `echo '${response}'\n`;
            await writeFile(binary, `#!/bin/sh\n${guard}${output}`);
            await chmod(binary, 0o755);
        }
    };
    return { root, current, stage, previous, seed, sources: names[kind].map(name => `/fixture sources/${name}`) };
}

for (const kind of Object.keys(names)) {
    test(
        `${kind}: valid replacement is checked after relocation and publishes its source/version marker`,
        { skip: !unix },
        async t => {
            const f = await fixture(t, kind);
            await f.seed(f.current, 'original');
            assert.equal(
                await stageToolRuntime('begin', f.root, kind),
                join(await realpath(dirname(f.stage)), `${kind}-runtime.staging`)
            );
            await f.seed(f.stage, 'replacement');
            await stageToolRuntime('publish', f.root, kind, f.sources);
            assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'replacement');
            const marker = await readFile(join(f.current, `.pinefetch-${kind}-runtime`), 'utf8');
            for (const name of names[kind]) {
                assert(marker.includes(`${name}=replacement`));
                assert(marker.includes(`source_${name}=/fixture sources/${name}`));
            }
            assert.deepEqual(await readdir(dirname(f.current)), [`${kind}-runtime`]);
            assert(!(await readdir(f.root)).includes('.pinefetch-runtime.lock'));
        }
    );

    test(
        `${kind}: failed stage validation never removes the original and abort cleans only staging`,
        { skip: !unix },
        async t => {
            const f = await fixture(t, kind);
            await f.seed(f.current, 'original');
            await stageToolRuntime('begin', f.root, kind);
            await f.seed(f.stage, 'invalid', { invalid: true });
            await assert.rejects(stageToolRuntime('publish', f.root, kind, f.sources));
            assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'original');
            await stageToolRuntime('abort', f.root, kind);
            assert.deepEqual(await readdir(dirname(f.current)), [`${kind}-runtime`]);
        }
    );

    test(`${kind}: a replacement that fails after moving rolls back to the original`, { skip: !unix }, async t => {
        const f = await fixture(t, kind);
        await f.seed(f.current, 'original');
        await stageToolRuntime('begin', f.root, kind);
        await f.seed(f.stage, 'location-sensitive', { failAfterMove: true });
        await assert.rejects(stageToolRuntime('publish', f.root, kind, f.sources));
        assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'original');
        assert.deepEqual(await readdir(dirname(f.current)), [`${kind}-runtime`]);
    });

    test(
        `${kind}: initial publication needs no old directory and failed relocation leaves no broken runtime`,
        { skip: !unix },
        async t => {
            const f = await fixture(t, kind);
            await stageToolRuntime('begin', f.root, kind);
            await f.seed(f.stage, 'location-sensitive', { failAfterMove: true });
            await assert.rejects(stageToolRuntime('publish', f.root, kind, f.sources));
            assert.deepEqual(await readdir(dirname(f.current)), []);
            await stageToolRuntime('begin', f.root, kind);
            await f.seed(f.stage, 'first');
            await stageToolRuntime('publish', f.root, kind, f.sources);
            assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'first');
        }
    );

    test(
        `${kind}: restart recovers the backup with missing or invalid current and discards stale staging`,
        { skip: !unix },
        async t => {
            for (const partial of [false, true]) {
                await t.test(partial ? 'invalid current' : 'missing current', async t => {
                    const f = await fixture(t, kind);
                    await f.seed(f.previous, 'original');
                    if (partial) await f.seed(f.current, 'partial', { invalid: true });
                    await f.seed(f.stage, 'stale');
                    await stageToolRuntime('begin', f.root, kind);
                    assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'original');
                    assert.deepEqual(await readdir(f.stage), ['bin']);
                    assert.deepEqual((await readdir(dirname(f.current))).sort(), [
                        `${kind}-runtime`,
                        `${kind}-runtime.staging`,
                    ]);
                    await stageToolRuntime('abort', f.root, kind);
                });
            }
        }
    );

    test(`${kind}: a valid current runtime wins over an abandoned previous directory`, { skip: !unix }, async t => {
        const f = await fixture(t, kind);
        await f.seed(f.current, 'current');
        await f.seed(f.previous, 'previous');
        const marker = join(f.current, `.pinefetch-${kind}-runtime`);
        await writeFile(marker, '\uFEFF' + (await readFile(marker, 'utf8')));
        await stageToolRuntime('begin', f.root, kind);
        assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'current');
        assert.deepEqual((await readdir(dirname(f.current))).sort(), [`${kind}-runtime`, `${kind}-runtime.staging`]);
        await stageToolRuntime('abort', f.root, kind);
    });

    test(
        `${kind}: missing source metadata and redirected stage binaries cannot publish or change the original`,
        { skip: !unix },
        async t => {
            const f = await fixture(t, kind);
            await f.seed(f.current, 'original');
            await stageToolRuntime('begin', f.root, kind);
            await f.seed(f.stage, 'replacement');
            await assert.rejects(stageToolRuntime('publish', f.root, kind), /Missing tool runtime source/);
            const binary = join(f.stage, 'bin', names[kind][0]);
            const originalBinary = join(f.current, 'bin', names[kind][0]);
            const bytes = await readFile(originalBinary);
            await rm(binary);
            await symlink(originalBinary, binary);
            await assert.rejects(stageToolRuntime('publish', f.root, kind, f.sources), /not a regular file/);
            assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'original');
            await stageToolRuntime('abort', f.root, kind);
            assert.deepEqual(await readFile(originalBinary), bytes);
        }
    );
    test(
        `${kind}: failed rollback cleanup cannot promote mismatched final versions on restart`,
        { skip: !unix },
        async t => {
            const f = await fixture(t, kind);
            await f.seed(f.current, 'original');
            await stageToolRuntime('begin', f.root, kind);
            await f.seed(f.stage, 'replacement', { versionAfterMove: 'changed-after-rename' });
            const current = join(await realpath(dirname(f.current)), `${kind}-runtime`);
            const remove = fs.rmSync;
            let injected = false;
            fs.rmSync = (filename, options) => {
                if (filename === current && !injected) {
                    injected = true;
                    throw new Error('injected removal failure');
                }
                return remove(filename, options);
            };
            syncBuiltinESMExports();
            try {
                await assert.rejects(stageToolRuntime('publish', f.root, kind, f.sources), /injected removal failure/);
            } finally {
                fs.rmSync = remove;
                syncBuiltinESMExports();
            }
            assert(injected);
            assert.equal(await readFile(join(f.previous, 'identity'), 'utf8'), 'original');
            assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'replacement');
            await stageToolRuntime('begin', f.root, kind);
            assert.equal(await readFile(join(f.current, 'identity'), 'utf8'), 'original');
            assert.deepEqual((await readdir(dirname(f.current))).sort(), [
                `${kind}-runtime`,
                `${kind}-runtime.staging`,
            ]);
            await stageToolRuntime('abort', f.root, kind);
        }
    );
}

test('current, staging and previous symlinks are rejected without touching their targets', { skip: !unix }, async t => {
    for (const field of ['current', 'stage', 'previous']) {
        await t.test(field, async t => {
            const f = await fixture(t, 'deno');
            const foreign = join(f.root, 'foreign');
            await f.seed(foreign, 'untouched');
            await symlink(foreign, f[field], 'dir');
            await assert.rejects(stageToolRuntime('begin', f.root, 'deno'), /not a regular directory/);
            assert((await lstat(f[field])).isSymbolicLink());
            assert.equal(await readFile(join(foreign, 'identity'), 'utf8'), 'untouched');
        });
    }
});
