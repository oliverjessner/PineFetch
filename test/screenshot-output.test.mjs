import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withScreenshotOutput } from '../scripts/screenshot-output.mjs';

async function fixture(t) {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'pinefetch-captures-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const output = join(root, 'mockups');
    await mkdir(output);
    await writeFile(join(output, 'old.webp'), 'original');
    await writeFile(join(output, 'README.md'), 'keep me');
    return { root, output };
}

test('capture failure preserves the previous image set and unrelated files', async t => {
    const { root, output } = await fixture(t);
    await assert.rejects(
        withScreenshotOutput(output, async next => {
            await writeFile(join(next, 'partial.webp'), 'partial');
            throw new Error('browser capture failed');
        }),
        /browser capture failed/
    );
    assert.deepEqual((await readdir(output)).sort(), ['README.md', 'old.webp']);
    assert.equal(await readFile(join(output, 'old.webp'), 'utf8'), 'original');
    assert.deepEqual(await readdir(root), ['mockups']);
});

test('complete captures replace images together and preserve nonimage entries', async t => {
    const { root, output } = await fixture(t);
    await mkdir(join(output, 'notes'));
    await writeFile(join(output, 'notes', 'keep.txt'), 'notes');
    await withScreenshotOutput(output, async next => {
        await writeFile(join(next, 'one.webp'), 'one');
        await writeFile(join(next, 'two.webp'), 'two');
        assert.equal(await readFile(join(output, 'old.webp'), 'utf8'), 'original');
    });
    assert.deepEqual((await readdir(output)).sort(), ['README.md', 'notes', 'one.webp', 'two.webp']);
    assert.equal(await readFile(join(output, 'README.md'), 'utf8'), 'keep me');
    assert.equal(await readFile(join(output, 'notes', 'keep.txt'), 'utf8'), 'notes');
    assert.deepEqual(await readdir(root), ['mockups']);
});

test('publication failure restores the original directory', async t => {
    const { root, output } = await fixture(t);
    await assert.rejects(
        withScreenshotOutput(output, next => writeFile(join(next, 'new.webp'), 'new'), {
            renameDirectory: async (from, to) => {
                if (from.endsWith('/next')) throw new Error('rename failed');
                return rename(from, to);
            },
        }),
        /rename failed/
    );
    assert.equal(await readFile(join(output, 'old.webp'), 'utf8'), 'original');
    assert.deepEqual(await readdir(root), ['mockups']);
});

test('failed rollback retains the original directory at the reported backup path', async t => {
    const { root, output } = await fixture(t);
    await assert.rejects(
        withScreenshotOutput(output, next => writeFile(join(next, 'new.webp'), 'new'), {
            renameDirectory: async (from, to) => {
                if (from.endsWith('/next') || from.endsWith('/previous')) throw new Error('rename failed');
                return rename(from, to);
            },
        }),
        /original files retained/
    );
    const stage = (await readdir(root)).find(name => name.startsWith('.mockups.capture-'));
    assert.equal(await readFile(join(root, stage, 'previous', 'old.webp'), 'utf8'), 'original');
});

test('redirected output and overlapping captures are rejected without touching old files', async t => {
    const { root, output } = await fixture(t);
    await symlink(output, join(root, 'alias'));
    await assert.rejects(
        withScreenshotOutput(join(root, 'alias'), () => assert.fail()),
        /symlink/
    );
    await withScreenshotOutput(output, async next => {
        await assert.rejects(
            withScreenshotOutput(output, () => assert.fail()),
            { code: 'EEXIST' }
        );
        await writeFile(join(next, 'new.webp'), 'new');
    });
    assert.equal(await readFile(join(output, 'new.webp'), 'utf8'), 'new');
});
