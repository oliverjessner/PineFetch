import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const required =
    'postinstall dev dev:web start tauri build build:check cli mcp sync:version sync:design-system update:designsystem sync:icons lint lint:js lint:rust format format:js format:rust format:check format:check:js format:check:rust check:versions check:docs check:syntax check:js check:static check:fast check test test:unit test:rust test:ui test:ui:install test:publish screenshots screenshots:list screenshots:install cleanup cleanup:dry-run clean publish publish:dry-run publish:resume publish:brew'.split(
        ' '
    );

test('the template commands are present and local entry points resolve', () => {
    for (const key of required) {
        const command = pkg.scripts[key];
        assert.ok(command?.trim(), key);
        for (const [, file] of command.matchAll(/(?:^|&& )(?:bash|sh|node) ([a-z0-9_./-]+\.(?:m?js|sh))\b/gi))
            assert.ok(existsSync(join(root, file)), file);
        for (const [, alias] of command.matchAll(/npm run ([\w:-]+)/g)) assert.ok(pkg.scripts[alias], alias);
    }
    assert.equal(pkg.dependencies['oli-designsystem'], '1.1.0');
    assert.equal(pkg.scripts.postinstall, 'npm run sync:design-system');
    assert.equal(pkg.scripts['cleanup:dry-run'], pkg.scripts.cleanup + ' --dry-run');
    assert.equal(pkg.scripts.clean, pkg.scripts.cleanup);
    assert.equal(pkg.scripts.test, 'npm run test:unit && npm run test:rust');
    assert.equal(
        pkg.scripts['check:js'],
        'npm run check:versions && npm run check:syntax && npm run lint:js && npm run format:check:js'
    );
    assert.equal(
        pkg.scripts['check:static'],
        'npm run check:versions && npm run check:docs && npm run check:syntax && npm run lint && npm run format:check'
    );
    assert.equal(pkg.scripts.check, 'npm run check:static && npm test && npm run test:ui');
});

test('update:designsystem installs the exact dependency version and syncs the assets', () => {
    const version = pkg.dependencies['oli-designsystem'];
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.equal(
        pkg.scripts['update:designsystem'],
        `npm install oli-designsystem@${version} --save-exact && npm run sync:design-system`
    );
});

test('screenshot listing and local release preview need no browser, network or publisher', () => {
    const options = { cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, PATH: '' } };
    const list = execFileSync(process.execPath, pkg.scripts['screenshots:list'].split(' ').slice(1), options)
        .trim()
        .split('\n');
    assert.ok(list.length > 1);
    assert.equal(new Set(list).size, list.length);
    for (const entry of list) assert.match(entry, /^[\w-]+ [\w./-]+\.(png|webp)$/);
    const plan = execFileSync(process.execPath, ['scripts/release-tools.mjs', '--dry-run'], options);
    assert.ok(plan.includes('v' + pkg.version));
    assert.match(plan, /\.dmg/);
    const bad = spawnSync(process.execPath, ['scripts/release-tools.mjs', '--dry-run', '--resume'], options);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Unexpected release option/);
});

test('Homebrew recovery requires a matching published stable asset and rejects downgrades', async () => {
    const { verifiedAsset, updateCask } = await import('../scripts/release-tools.mjs');
    const plan = { tag: 'v2.1.0', version: '2.1.0', file: 'PineFetch_2.1.0_aarch64_adhoc.dmg' };
    const sha = 'a'.repeat(64);
    const asset = { name: plan.file, state: 'uploaded', digest: 'sha256:' + sha };
    const release = {
        tag_name: plan.tag,
        published_at: '2026-01-01',
        draft: false,
        prerelease: false,
        assets: [asset],
    };
    assert.equal(verifiedAsset(release, plan), sha);
    for (const change of [
        { draft: true },
        { prerelease: true },
        { published_at: null },
        { tag_name: 'v2.2.0' },
        { assets: [] },
        { assets: [asset, asset] },
        { assets: [{ ...asset, digest: null }] },
    ])
        assert.throws(() => verifiedAsset({ ...release, ...change }, plan));
    const cask =
        'cask "pinefetch" do\n  version "2.0.0"\n  sha256 "' +
        'b'.repeat(64) +
        '"\n  url "https://github.com/oliverjessner/PineFetch/releases/download/v#{version}/PineFetch_#{version}_aarch64_adhoc.dmg"\nend\n';
    const next = updateCask(cask, plan, sha);
    assert.ok(next.includes(sha) && next.includes(plan.version));
    assert.equal(updateCask(next, plan, sha), next);
    assert.throws(() => updateCask(cask.replace('2.0.0', '10.0.0'), plan, sha), /downgrade/);
    assert.throws(() => updateCask(cask.replace('github.com', 'example.org'), plan, sha));
});

test('MCP exposes only version and stats and never accepts native arguments', async () => {
    const { createMcpHandler } = await import('../scripts/mcp.mjs');
    const handle = createMcpHandler();
    const request = (method, params = {}) => handle({ jsonrpc: '2.0', method, id: 1, params });
    assert.ok((await request('tools/list')).error);
    await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
    });
    await handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const { tools } = (await request('tools/list')).result;
    assert.deepEqual(
        tools.map(t => t.name),
        [pkg.name + '_version', pkg.name + '_stats']
    );
    assert.equal((await request('tools/call', { name: tools[0].name })).result.content[0].text, pkg.version);
    assert.ok((await request('tools/call', { name: tools[1].name, arguments: { command: 'anything' } })).error);
    assert.ok((await request('tools/call', { name: 'publish' })).error);
});
