import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';

const imageExtensions = new Set([
    '.webp',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.svg',
    '.avif',
    '.bmp',
    '.tif',
    '.tiff',
    '.ico',
]);

// Capture everything before replacing the old set. A private sibling keeps all
// renames on one filesystem and retains the original directory for rollback.
export async function withScreenshotOutput(directory, capture, { renameDirectory = rename } = {}) {
    directory = resolve(directory);
    await mkdir(dirname(directory), { recursive: true });
    assert.equal(await realpath(dirname(directory)), dirname(directory), 'Mockup parent must not be a symlink.');
    const lock = join(dirname(directory), `.${basename(directory)}.capture-lock`);
    await mkdir(lock);
    let staging;
    let preserveBackup = false;
    try {
        const existing = await lstat(directory).catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return null;
        });
        assert(
            !existing || (existing.isDirectory() && !existing.isSymbolicLink()),
            'Mockup directory must be a directory, not a symlink.'
        );
        staging = await mkdtemp(join(dirname(directory), `.${basename(directory)}.capture-`));
        const next = join(staging, 'next');
        const previous = join(staging, 'previous');
        await mkdir(next);
        await capture(next);
        const captures = await readdir(next, { withFileTypes: true });
        assert(
            captures.length > 0 &&
                captures.every(entry => entry.isFile() && imageExtensions.has(extname(entry.name).toLowerCase())),
            'Capture must produce a complete image set.'
        );
        if (existing) {
            for (const entry of await readdir(directory, { withFileTypes: true })) {
                if (
                    (entry.isFile() || entry.isSymbolicLink()) &&
                    imageExtensions.has(extname(entry.name).toLowerCase())
                )
                    continue;
                assert(
                    !captures.some(capture => capture.name === entry.name),
                    `Capture conflicts with preserved entry: ${entry.name}`
                );
                await cp(join(directory, entry.name), join(next, entry.name), {
                    recursive: true,
                    verbatimSymlinks: true,
                });
            }
            await renameDirectory(directory, previous);
        }
        try {
            await renameDirectory(next, directory);
        } catch (error) {
            if (existing) {
                try {
                    await renameDirectory(previous, directory);
                } catch (rollbackError) {
                    preserveBackup = true;
                    throw new AggregateError(
                        [error, rollbackError],
                        `Mockup rollback failed; original files retained at ${previous}`,
                        { cause: rollbackError }
                    );
                }
            }
            throw error;
        }
    } finally {
        try {
            if (staging && !preserveBackup) await rm(staging, { recursive: true, force: true });
        } finally {
            await rm(lock, { recursive: true });
        }
    }
}
