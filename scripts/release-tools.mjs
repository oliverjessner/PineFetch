import { readFileSync } from 'node:fs';
import { checkVersions } from './dev-checks.mjs';

const repository = 'oliverjessner/PineFetch';
function releasePlan() {
    const version = checkVersions();
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a stable version.');
    const notes = readFileSync(new URL('../docs/changelog.md', import.meta.url), 'utf8')
        .trim()
        .split(/^# /m);
    if (notes[1]?.split(/\s/)[0] !== version || !notes[1].slice(version.length).trim())
        throw new Error('Check the latest changelog entry.');
    const tag = 'v' + version;
    const file = `PineFetch_${version}_aarch64_adhoc.dmg`;
    return { version, tag, file };
}
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cask = 'Casks/pinefetch.rb';
const tapRepo = 'oliverjessner/homebrew-tap';
const run = (bin, args, cwd) => execFileSync(bin, args, { cwd, encoding: 'utf8', timeout: 120000 }).trim();

export function verifiedAsset(release, { tag, file }) {
    const assets = release?.assets?.filter(asset => asset.name === file);
    const asset = assets?.[0];
    if (
        release?.tag_name !== tag ||
        release.draft !== false ||
        release.prerelease !== false ||
        !release.published_at ||
        assets?.length !== 1 ||
        asset.state !== 'uploaded' ||
        !/^sha256:[0-9a-f]{64}$/.test(asset.digest)
    )
        throw new Error('A published stable GitHub release and a verified DMG are required.');
    return asset.digest.slice(7);
}

export function updateCask(source, plan, sha) {
    const previous = source.match(/^ {2}version "(\d+\.\d+\.\d+)"$/m)?.[1];
    const url =
        'https://github.com/' +
        repository +
        '/releases/download/v#{version}/' +
        plan.file.replace(plan.version, '#{version}');
    if (
        !previous ||
        !source.startsWith('cask "pinefetch" do\n') ||
        !source.includes('  url "' + url + '"') ||
        !/^ {2}sha256 "[0-9a-f]{64}"$/m.test(source) ||
        !/^[0-9a-f]{64}$/.test(sha)
    )
        throw new Error('Unexpected cask format.');
    const old = previous.split('.').map(BigInt),
        next = plan.version.split('.').map(BigInt);
    const index = old.findIndex((part, i) => part !== next[i]);
    if (index >= 0 && old[index] > next[index]) throw new Error('Refusing to downgrade the cask.');
    return source
        .replace('  version "' + previous + '"', '  version "' + plan.version + '"')
        .replace(/^ {2}sha256 ".*"$/m, '  sha256 "' + sha + '"');
}

// Only finish Homebrew for an already public asset. Never rebuild or create a release.
async function resume(plan) {
    const tap = realpathSync(
        resolve(process.env.HOMEBREW_TAP_DIR || fileURLToPath(new URL('../../homebrew-tap', import.meta.url)))
    );
    const git = (...args) => run('git', args, tap);
    const remotes = ['https://github.com/' + tapRepo, 'git@github.com:' + tapRepo, 'ssh://git@github.com/' + tapRepo];
    for (const args of [[], ['--push']]) {
        if (!remotes.includes(git('remote', 'get-url', '--all', ...args, 'origin').replace(/\.git$/, '')))
            throw new Error('Unexpected tap remote.');
    }
    if (
        git('rev-parse', '--show-toplevel') !== tap ||
        git('branch', '--show-current') !== 'main' ||
        git('status', '--porcelain')
    )
        throw new Error('Use a clean Homebrew tap checkout on main.');
    const filename = join(tap, cask);
    if (realpathSync(filename) !== filename || !lstatSync(filename).isFile()) throw new Error('Invalid cask path.');
    const head = git('rev-parse', 'HEAD');
    const upstream = git('ls-remote', 'origin', 'refs/heads/main').split(/\s/)[0];
    const subject = 'Update pinefetch cask to ' + plan.tag;
    const retry = head !== upstream;
    if (
        retry &&
        (git('rev-list', '--parents', '-1', 'HEAD') !== head + ' ' + upstream ||
            git('log', '-1', '--format=%s').toLowerCase() !== subject.toLowerCase() ||
            git('diff', '--name-only', upstream, 'HEAD') !== cask)
    )
        throw new Error('Synchronize the tap with origin/main first.');
    const release = JSON.parse(
        run('gh', ['api', '--hostname', 'github.com', 'repos/' + repository + '/releases/tags/' + plan.tag])
    );
    const expected = verifiedAsset(release, plan);
    const temp = mkdtempSync(join(tmpdir(), 'cask-check-'));
    try {
        run('gh', [
            'release',
            'download',
            plan.tag,
            '--repo',
            'github.com/' + repository,
            '--pattern',
            plan.file,
            '--dir',
            temp,
        ]);
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(join(temp, plan.file))) hash.update(chunk);
        if (hash.digest('hex') !== expected) throw new Error('DMG checksum mismatch.');
        const original = git('show', upstream + ':' + cask) + '\n';
        const next = updateCask(original, plan, expected);
        const preview = join(temp, 'pinefetch.rb');
        writeFileSync(preview, next);
        run('brew', ['style', preview]);
        if (git('rev-parse', 'HEAD') !== head || git('status', '--porcelain'))
            throw new Error('The tap changed during verification.');
        if (retry) {
            if (readFileSync(filename, 'utf8') !== next)
                throw new Error('Pending commit differs from the verified cask.');
        } else {
            if (next === original) {
                console.log('Homebrew is current.');
                return;
            }
            writeFileSync(filename, next);
            git('commit', '--only', '-m', subject, '--', cask);
        }
        const commit = git('rev-parse', 'HEAD');
        if (
            git('rev-list', '--parents', '-1', commit) !== commit + ' ' + upstream ||
            git('diff', '--name-only', upstream, commit) !== cask ||
            git('show', commit + ':' + cask) + '\n' !== next
        )
            throw new Error('Unexpected tap commit.');
        git('push', 'origin', commit + ':refs/heads/main');
    } finally {
        rmSync(temp, { recursive: true, force: true });
    }
}
if (import.meta.main) {
    const [mode, ...extra] = process.argv.slice(2);
    if (extra.length || !['--dry-run', '--resume', '--homebrew-only'].includes(mode))
        throw new Error('Unexpected release option.');
    const plan = releasePlan();
    if (mode === '--dry-run')
        console.log(
            'Local preview only:',
            repository,
            plan.tag,
            plan.file,
            'Homebrew: pinefetch. No build, upload or cleanup.'
        );
    else await resume(plan);
}
