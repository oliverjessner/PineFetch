import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acquireMutationLock } from './mutation-lock.mjs';

const require = createRequire(import.meta.url);
const defaultDestination = fileURLToPath(new URL('../src/vendor/oli-designsystem/', import.meta.url));
const notices = ['LICENSE', 'README.md', 'THIRD-PARTY-NOTICES.md'];

export async function withDesignSystemAssets(operation, { destination = defaultDestination } = {}) {
    const parent = dirname(resolve(destination));
    await mkdir(parent, { recursive: true });
    const deadline = Date.now() + 30_000;
    let release;
    while (!release) {
        try {
            release = await acquireMutationLock(parent, { name: '.oli-assets.lock' });
        } catch (error) {
            if (error.code !== 'EEXIST' || Date.now() >= deadline) throw error;
            await setTimeout(10);
        }
    }
    try {
        return await operation();
    } finally {
        await release();
    }
}

async function manifest(directory) {
    const result = [];
    const visit = async (path, prefix = '') => {
        for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) =>
            a.name.localeCompare(b.name)
        )) {
            const name = prefix + entry.name;
            if (entry.isDirectory()) {
                result.push([name, 'directory']);
                await visit(join(path, entry.name), `${name}/`);
            } else {
                assert(entry.isFile(), `Design-system distribution contains a non-file: ${name}`);
                result.push([
                    name,
                    createHash('sha256')
                        .update(await readFile(join(path, entry.name)))
                        .digest('hex'),
                ]);
            }
        }
    };
    await visit(directory);
    return result.sort(([a], [b]) => a.localeCompare(b));
}
const exists = path =>
    lstat(path).then(
        () => true,
        error => {
            if (error.code === 'ENOENT') return false;
            throw error;
        }
    );

// The unbundled Tauri frontend must also work offline and in the web preview.
async function syncAppAssets(directory) {
    const { productName: appName, version } = JSON.parse(
        await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8')
    );
    const files = {
        'app-info.js': 'export default ' + JSON.stringify({ appName, version, logo: '/assets/logo.svg' }) + ';\n',
        'i18next/index.js': await readFile(fileURLToPath(import.meta.resolve('i18next')), 'utf8'),
        'i18next/LICENSE': await readFile(join(dirname(require.resolve('i18next/package.json')), 'LICENSE'), 'utf8'),
    };
    await mkdir(join(directory, 'i18next'), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        const path = join(directory, name);
        if ((await readFile(path, 'utf8').catch(() => null)) === content) continue;
        await writeFile(path + '.tmp', content);
        await rename(path + '.tmp', path);
    }
}

export const syncDesignSystem = async ({
    packageRoot = dirname(require.resolve('oli-designsystem/package.json')),
    destination = defaultDestination,
    copyDistribution = cp,
    renameDirectory = rename,
} = {}) =>
    withDesignSystemAssets(
        async () => {
            destination = resolve(destination);
            if (destination === resolve(defaultDestination)) await syncAppAssets(dirname(destination));
            const previous = join(dirname(destination), '.oli-assets.previous');
            const finishSync = async () => {
                await rm(previous, { recursive: true, force: true });
                // Tauri embeds all of src/, including the old generated distribution on upgrades.
                if (destination === resolve(defaultDestination)) {
                    await rm(join(dirname(destination), 'oj'), { recursive: true, force: true });
                }
            };
            if (!(await exists(destination)) && (await exists(previous))) await renameDirectory(previous, destination);
            const distribution = join(packageRoot, 'dist');
            const { version } = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
            const expected = await manifest(distribution);
            for (const name of ['styles.css', 'index.js', 'theme-init.js', 'assets', 'licenses']) {
                assert(
                    expected.some(([path]) => path === name),
                    `Incomplete design-system distribution: ${name}`
                );
            }
            for (const file of notices) {
                expected.push([
                    file,
                    createHash('sha256')
                        .update(await readFile(join(packageRoot, file)))
                        .digest('hex'),
                ]);
            }
            expected.sort(([a], [b]) => a.localeCompare(b));
            if (await exists(destination)) {
                const info = await lstat(destination);
                const current =
                    info.isDirectory() && !info.isSymbolicLink() ? await manifest(destination).catch(() => null) : null;
                if (JSON.stringify(current) === JSON.stringify(expected)) {
                    await finishSync();
                    return version;
                }
            }
            const staging = await mkdtemp(join(dirname(destination), '.oli-assets-stage-'));
            let preserveBackup = false;
            try {
                const next = join(staging, 'next');
                await copyDistribution(distribution, next, { recursive: true });
                await Promise.all(notices.map(file => copyFile(join(packageRoot, file), join(next, file))));
                assert.deepEqual(
                    await manifest(next),
                    expected,
                    'Staged design-system assets do not match their source.'
                );
                // The last valid distribution remains installed throughout all copy and
                // validation work. Cooperative readers hold the same lock at publish.
                await rm(previous, { recursive: true, force: true });
                const hadPrevious = await exists(destination);
                if (hadPrevious) await renameDirectory(destination, previous);
                try {
                    await renameDirectory(next, destination);
                } catch (error) {
                    if (hadPrevious) {
                        try {
                            await renameDirectory(previous, destination);
                        } catch (rollbackError) {
                            preserveBackup = true;
                            throw new AggregateError(
                                [error, rollbackError],
                                `Design-system rollback failed; original assets retained at ${previous}`,
                                { cause: rollbackError }
                            );
                        }
                    }
                    throw error;
                }
                await finishSync();
                return version;
            } finally {
                await rm(staging, { recursive: true, force: true });
                if (preserveBackup) console.error(`[design-system] Preserved recovery directory: ${previous}`);
            }
        },
        { destination }
    );

if (import.meta.main) {
    const version = await syncDesignSystem();
    console.log(`[design-system] Prepared local oli-designsystem ${version} assets.`);
}
