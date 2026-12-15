import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
    closeSync,
    openSync,
    readSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    rmdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireMutationLock } from './mutation-lock.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const publishLock = '.pinefetch-publish.lock';

// Only generated output belongs here. In particular, never remove an entire
// artifacts, resources, vendor, or docs directory.
export const cleanupPaths = Object.freeze([
    'src-tauri/target',
    'src-tauri/gen/schemas',
    'coverage',
    'src-tauri/resources/whisper-runtime.previous',
    'src-tauri/resources/social-runtime.previous',
    'src-tauri/resources/ffmpeg-runtime.previous',
    'src-tauri/resources/ffmpeg-runtime.staging',
    'src-tauri/resources/deno-runtime.previous',
    'src-tauri/resources/deno-runtime.staging',
]);

export const runtimePaths = Object.freeze([
    'src-tauri/resources/whisper-runtime',
    'src-tauri/resources/ffmpeg-runtime',
    'src-tauri/resources/deno-runtime',
    'src-tauri/resources/ocr-runtime',
    'src-tauri/resources/social-runtime',
]);

export function parseCleanupArgs(args) {
    const options = { dryRun: false, help: false, afterPublish: false };
    for (const arg of args) {
        if (arg === '--dry-run') options.dryRun = true;
        else if (arg === '--help' || arg === '-h') options.help = true;
        else if (arg === '--after-publish') options.afterPublish = true;
        else throw new Error(`Unknown cleanup option: ${arg}`);
    }
    if (options.dryRun && options.afterPublish) throw new Error('--after-publish cannot be combined with --dry-run.');
    return options;
}

function projectRoot(directory) {
    const absolute = realpathSync(directory);
    const metadata = JSON.parse(readFileSync(join(absolute, 'package.json'), 'utf8'));
    const cargo = readFileSync(join(absolute, 'src-tauri/Cargo.toml'), 'utf8');
    const packageSection = cargo.split(/(?=^\[)/m).find(section => section.startsWith('[package]'));
    if (metadata.name !== 'pinefetch' || !/^name\s*=\s*"pinefetch"\s*$/m.test(packageSection ?? '')) {
        throw new Error('Cleanup requires the PineFetch project root.');
    }
    const checkout = execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: absolute,
        encoding: 'utf8',
        timeout: 10000,
    }).trim();
    if (realpathSync(checkout) !== absolute) throw new Error('Cleanup requires the root of the PineFetch checkout.');
    return absolute;
}

function safeTarget(directory, relative) {
    const parts = relative.split('/');
    const destination = resolve(directory, ...parts);
    if (
        isAbsolute(relative) ||
        parts.some(part => !part || part === '.' || part === '..') ||
        !destination.startsWith(directory + sep)
    ) {
        throw new Error(`Cleanup path must stay inside the checkout: ${relative}`);
    }
    let current = directory;
    for (const part of parts) {
        current = join(current, part);
        let stat;
        try {
            stat = lstatSync(current);
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        if (stat.isSymbolicLink()) throw new Error(`Refusing cleanup through a symlink: ${current}`);
        if (current !== destination && !stat.isDirectory())
            throw new Error(`Cleanup parent is not a directory: ${current}`);
    }
    return destination;
}

function sizeOf(filename) {
    const stat = lstatSync(filename);
    if (!stat.isDirectory()) return stat.size;
    return readdirSync(filename).reduce((bytes, name) => bytes + sizeOf(join(filename, name)), 0);
}

function assertPreparationIdle(directory) {
    if (safeTarget(directory, 'src-tauri/resources/.whisper-runtime.lock')) {
        throw new Error(
            'Whisper runtime preparation is locked. Finish preparation before cleanup; inspect stale locks manually.'
        );
    }
}

function assertPublishIdle(directory) {
    if (safeTarget(directory, publishLock)) {
        throw new Error(
            'Another publish or cleanup holds .pinefetch-publish.lock. Finish it first; inspect stale locks manually.'
        );
    }
}

function assertPublishOwner(directory, pid) {
    const lock = safeTarget(directory, publishLock);
    const owner = `${pid}.pid`;
    if (!lock || !lstatSync(lock).isDirectory()) throw new Error('The publish lock is missing.');
    const entries = readdirSync(lock);
    if (entries.length !== 1 || entries[0] !== owner || !safeTarget(directory, `${publishLock}/${owner}`)) {
        throw new Error('Cleanup must be invoked by the owner of the publish lock.');
    }
    if (!lstatSync(join(lock, owner)).isFile()) throw new Error('The publish lock owner is invalid.');
}

function acquireCleanupLock(directory) {
    assertPublishIdle(directory);
    const lock = join(directory, publishLock);
    try {
        mkdirSync(lock);
    } catch (error) {
        if (error.code === 'EEXIST')
            throw new Error('Another publish or cleanup has just acquired .pinefetch-publish.lock.', { cause: error });
        throw error;
    }
    const owner = join(lock, `${process.pid}.pid`);
    try {
        writeFileSync(owner, '', { flag: 'wx' });
    } catch (error) {
        rmdirSync(lock);
        throw error;
    }
    return () => {
        assertPublishOwner(directory, process.pid);
        unlinkSync(owner);
        rmdirSync(lock);
    };
}

function sha256(filename) {
    const hash = createHash('sha256');
    const fd = openSync(filename, 'r');
    try {
        const buffer = Buffer.alloc(1024 * 1024);
        let bytes;
        while ((bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
        return hash.digest('hex');
    } finally {
        closeSync(fd);
    }
}

function githubRelease(tag, directory) {
    return JSON.parse(
        execFileSync('gh', ['api', '--hostname', 'github.com', `repos/oliverjessner/PineFetch/releases/tags/${tag}`], {
            cwd: directory,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 30_000,
            maxBuffer: 8 * 1024 ** 2,
        })
    );
}

function olderThan(version, current) {
    const parts = value =>
        /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) ? value.split('.').map(BigInt) : null;
    const left = parts(version),
        right = parts(current);
    if (!left || !right) return false;
    for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] < right[i];
    return false;
}

// Keep native and cross-compiled bundles. Collapse disposable subtrees into
// one removal each, without descending into symlinks or app bundles.
function splitTarget(directory, relative, bundles) {
    const children = readdirSync(join(directory, relative), { withFileTypes: true });
    const before = bundles.length;
    const paths = [];
    for (const item of children) {
        const child = `${relative}/${item.name}`;
        if (item.isDirectory() && item.name === 'bundle') bundles.push(child);
        else if (item.isDirectory()) paths.push(...splitTarget(directory, child, bundles));
        else if (!item.isSymbolicLink()) paths.push(child);
    }
    return bundles.length === before ? [relative] : paths;
}

function planOldDmgs(directory, bundles, getRelease) {
    const entries = [],
        preserved = [];
    const { version: current } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    let unavailable = false;
    for (const bundle of bundles) {
        preserved.push({ path: bundle, reason: 'App bundles, current releases and unverified files are retained.' });
        const dmgDirectory = safeTarget(directory, `${bundle}/dmg`);
        if (!dmgDirectory) continue;
        for (const name of readdirSync(dmgDirectory)) {
            const version = /^PineFetch_(\d+\.\d+\.\d+)_aarch64_adhoc\.dmg$/.exec(name)?.[1];
            if (!version || !olderThan(version, current)) continue;
            const relative = `${bundle}/dmg/${name}`;
            const filename = safeTarget(directory, relative);
            if (!filename || !lstatSync(filename).isFile()) continue;
            try {
                if (unavailable) throw new Error('GitHub verification unavailable.');
                let remote;
                try {
                    remote = getRelease(`v${version}`, directory);
                } catch {
                    unavailable = true;
                    throw new Error('GitHub verification unavailable; DMG retained.');
                }
                const asset = remote?.assets?.find(asset => asset.name === name);
                if (
                    remote?.tag_name !== `v${version}` ||
                    remote.draft !== false ||
                    remote.prerelease !== false ||
                    !remote.published_at ||
                    asset?.state !== 'uploaded' ||
                    asset.digest !== `sha256:${sha256(filename)}`
                ) {
                    throw new Error('No published GitHub DMG with a matching SHA-256 digest.');
                }
                entries.push({ path: relative, bytes: sizeOf(filename), digest: asset.digest });
            } catch (error) {
                preserved.push({ path: relative, reason: error.message });
            }
        }
    }
    return { entries, preserved };
}

function assertUntracked(directory, paths) {
    if (!paths.length) return;
    const tracked = execFileSync('git', ['--literal-pathspecs', 'ls-files', '-z', '--', ...paths], {
        cwd: directory,
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 8 * 1024 ** 2,
    })
        .split('\0')
        .filter(Boolean);
    if (tracked.length) throw new Error(`Refusing to remove tracked files: ${tracked.join(', ')}`);
}

export function planCleanup(directory = root, { getRelease = githubRelease } = {}) {
    const absolute = projectRoot(directory);
    assertPreparationIdle(absolute);
    const bundles = [];
    const candidates = cleanupPaths.flatMap(relative =>
        relative === 'src-tauri/target' && safeTarget(absolute, relative)
            ? splitTarget(absolute, relative, bundles)
            : [relative]
    );
    const releases = planOldDmgs(absolute, bundles, getRelease);
    for (const relative of runtimePaths) {
        const runtime = safeTarget(absolute, relative);
        if (!runtime) continue;
        if (!lstatSync(runtime).isDirectory()) throw new Error(`Runtime path is not a directory: ${relative}`);
        for (const name of readdirSync(runtime).sort()) {
            // These source-owned markers keep Tauri resource paths present.
            if (name !== '.keep' && name !== 'PLACEHOLDER') candidates.push(`${relative}/${name}`);
        }
    }
    // Validate every target and ancestor before deleting the first file.
    const entries = candidates.flatMap(relative => {
        const filename = safeTarget(absolute, relative);
        return filename ? [{ path: relative, bytes: sizeOf(filename) }] : [];
    });
    entries.push(...releases.entries);
    assertUntracked(
        absolute,
        entries.map(entry => entry.path)
    );
    return {
        root: absolute,
        entries,
        preserved: releases.preserved,
        bytes: entries.reduce((bytes, entry) => bytes + entry.bytes, 0),
    };
}

export function cleanupBuildArtifacts({ directory = root, dryRun = false, getRelease = githubRelease } = {}) {
    const absolute = projectRoot(directory);
    const release = acquireMutationLock(absolute);
    try {
        const plan = planCleanup(absolute, { getRelease });
        if (!dryRun) {
            for (const entry of plan.entries) {
                const filename = safeTarget(plan.root, entry.path);
                if (entry.digest) {
                    if (!filename || !lstatSync(filename).isFile() || `sha256:${sha256(filename)}` !== entry.digest)
                        throw new Error(`DMG changed after verification: ${entry.path}`);
                    rmSync(filename);
                } else if (filename) rmSync(filename, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
            }
        }
        return { ...plan, dryRun };
    } finally {
        release();
    }
}

export function runCleanup({
    directory = root,
    dryRun = false,
    afterPublish = false,
    getRelease = githubRelease,
} = {}) {
    const absolute = projectRoot(directory);
    if (afterPublish) {
        if (dryRun) throw new Error('--after-publish cannot be combined with --dry-run.');
        // publish.sh invokes Node directly while retaining its own lock. The
        // internal mode cannot bypass a lock belonging to another process.
        assertPublishOwner(absolute, process.ppid);
        return cleanupBuildArtifacts({ getRelease, directory: absolute });
    }
    if (dryRun) {
        assertPublishIdle(absolute);
        return cleanupBuildArtifacts({ getRelease, directory: absolute, dryRun: true });
    }
    const unlock = acquireCleanupLock(absolute);
    try {
        return cleanupBuildArtifacts({ getRelease, directory: absolute });
    } finally {
        unlock();
    }
}

export function formatCleanupReport(result) {
    return [
        `${result.dryRun ? 'Would remove' : 'Removed'} ${result.entries.length} generated paths (${(result.bytes / 1024 ** 2).toFixed(1)} MiB of file contents).`,
        ...result.entries.map(entry => `  ${entry.path}`),
        ...result.preserved.map(entry => `  Kept ${entry.path}: ${entry.reason}`),
        'Kept app bundles, current or unverified DMGs, source files, runtime placeholders, dependencies and application data.',
    ].join('\n');
}

export function main(args = process.argv.slice(2)) {
    const options = parseCleanupArgs(args);
    if (options.help) {
        console.log(
            'Usage: npm run cleanup -- [--dry-run]\n\nRemove generated build and runtime files. Keep app bundles and current or unverified DMGs. Older DMGs require a matching published GitHub SHA-256 digest (gh required).\n--dry-run previews paths and file sizes without changing files.\nSuccessful publishes run cleanup automatically after the GitHub release and Homebrew tap push. Failed publishes keep build output. See docs/CLEANUP.md.'
        );
        return;
    }
    console.log(formatCleanupReport(runCleanup(options)));
}

if (import.meta.main) {
    try {
        main();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
