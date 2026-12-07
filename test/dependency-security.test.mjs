import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('locked GLib packages use upstream fixes for RUSTSEC-2024-0429', async () => {
    const lock = await readFile(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8');
    const packages = lock
        .split(/(?=^\[\[)/m)
        .filter(block => /^\[\[(?:package|patch\.unused)\]\][ \t]*\r?\n/.test(block))
        .filter(block => /^name\s*=\s*"glib"[ \t]*\r?$/m.test(block));

    assert.ok(packages.length > 0, 'Cargo.lock must include the resolved GLib dependency');
    for (const block of packages) {
        const lockedVersion = block.match(/^version\s*=\s*"([^"]+)"[ \t]*\r?$/m)?.[1];
        const version = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.+)?$/.exec(lockedVersion ?? '');
        assert.ok(version, `unrecognized GLib version ${lockedVersion}`);
        const [major, minor, patch] = version.slice(1, 4).map(Number);
        // https://rustsec.org/advisories/RUSTSEC-2024-0429.html: fixed upstream in 0.20.0.
        const vulnerable = major === 0 && (minor < 20 || (minor === 20 && patch === 0 && Boolean(version[4])));
        assert.ok(!vulnerable, `glib@${lockedVersion} must include the upstream RUSTSEC-2024-0429 fix`);
        assert.match(
            block,
            /^source\s*=\s*"registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index"[ \t]*\r?$/m,
            `glib@${lockedVersion} must come from crates.io instead of the obsolete local backport`
        );
    }
});

test('locked minimatch packages exclude GHSA-g3hv-75wg-m249', async () => {
    const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));

    // Check nested copies and npm aliases as well as the hoisted dependency.
    for (const [path, dependency] of Object.entries(lock.packages)) {
        if (!/(?:^|\/)node_modules\/minimatch$/.test(path) && dependency.name !== 'minimatch') continue;

        const version = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.+)?$/.exec(dependency.version);
        assert.ok(version, `${path}: unrecognized minimatch version ${dependency.version}`);
        const [major, minor, patch] = version.slice(1, 4).map(Number);
        // https://github.com/advisories/GHSA-g3hv-75wg-m249: >=7.0.0, <11.0.1.
        const vulnerable =
            major >= 7 &&
            (major < 11 || (major === 11 && minor === 0 && (patch === 0 || (patch === 1 && Boolean(version[4])))));

        assert.ok(
            !vulnerable,
            `${path}@${dependency.version} is affected by GHSA-g3hv-75wg-m249; update to minimatch >=11.0.1`
        );
    }
});
