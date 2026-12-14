import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

function readJson(root, filename) {
    return JSON.parse(readFileSync(path.join(root, filename), 'utf8'));
}

function field(section, name) {
    return section.match(new RegExp(`^${name}\\s*=\\s*["']([^"'\\r\\n]+)["']`, 'm'))?.[1];
}

export function checkVersions(root = projectRoot) {
    const metadata = readJson(root, 'package.json');
    const version = metadata.version;
    assert.match(
        version ?? '',
        /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
        'Invalid package.json version'
    );
    const lock = readJson(root, 'package-lock.json');
    const tauri = readJson(root, 'src-tauri/tauri.conf.json');
    let tauriVersion = tauri.version;
    if (typeof tauriVersion === 'string' && tauriVersion.endsWith('.json')) {
        const referenced = path.resolve(root, 'src-tauri', tauriVersion);
        const relative = path.relative(root, referenced);
        assert.ok(
            relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
            'Tauri version file must be inside the repository'
        );
        tauriVersion = JSON.parse(readFileSync(referenced, 'utf8')).version;
    }
    const cargo = readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8')
        .split(/(?=^\[)/m)
        .find(section => /^\[package\]\s*(?:#.*)?$/m.test(section.split('\n')[0]));
    assert.ok(cargo, 'Cargo.toml is missing its [package] section');
    const cargoName = field(cargo, 'name');
    assert.ok(cargoName, 'Cargo.toml is missing its application name');
    const localPackages = readFileSync(path.join(root, 'src-tauri/Cargo.lock'), 'utf8')
        .split(/(?=^\[\[package\]\])/m)
        .filter(section => field(section, 'name') === cargoName && !/^source\s*=/m.test(section));
    assert.equal(localPackages.length, 1, `Cargo.lock must contain one local ${cargoName} package`);
    const versions = [
        ['package-lock.json', lock.version],
        ['package-lock.json root package', lock.packages?.['']?.version],
        ['src-tauri/tauri.conf.json', tauriVersion],
        ['src-tauri/Cargo.toml', field(cargo, 'version')],
        ['src-tauri/Cargo.lock', field(localPackages[0], 'version')],
    ];
    for (const [filename, actual] of versions) {
        assert.equal(
            actual,
            version,
            `${filename} version differs from package.json; synchronize versions explicitly before checking`
        );
    }
    return version;
}

export function checkSyntax(root = projectRoot) {
    const listed = spawnSync(
        'git',
        ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '*.js', '*.mjs', '*.cjs'],
        { cwd: root, encoding: 'utf8' }
    );
    if (listed.error) throw listed.error;
    if (listed.status !== 0)
        throw new Error(listed.stderr || 'Could not discover JavaScript sources with git ls-files');
    const excluded = new Set([
        'node_modules',
        'vendor',
        'target',
        'dist',
        'build',
        'coverage',
        'artifacts',
        'runtime',
        'resources',
        'gen',
    ]);
    const files = [...new Set(listed.stdout.split('\0').filter(Boolean))]
        .filter(filename => !filename.split('/').some(segment => excluded.has(segment)))
        .filter(filename => existsSync(path.join(root, filename)) && lstatSync(path.join(root, filename)).isFile())
        .sort();
    assert.ok(files.length, 'No JavaScript sources found; run checks from a git checkout');
    const failed = [];
    for (const filename of files) {
        const result = spawnSync(process.execPath, ['--check', path.join(root, filename)], {
            cwd: root,
            encoding: 'utf8',
        });
        if (result.error) throw result.error;
        if (result.status !== 0) {
            failed.push(filename);
            process.stderr.write(result.stderr || `Syntax check failed: ${filename}\n`);
        }
    }
    if (failed.length) throw new Error(`JavaScript syntax failed in ${failed.length} file(s): ${failed.join(', ')}`);
    return files.length;
}

if (import.meta.main) {
    try {
        const [command, directory, ...extra] = process.argv.slice(2);
        if (!['versions', 'syntax'].includes(command) || extra.length) {
            throw new Error('Usage: node scripts/dev-checks.mjs <versions|syntax> [repository-directory]');
        }
        if (Number(process.versions.node.split('.')[0]) < 26) {
            throw new Error('Development checks require Node.js 26 or newer. Use the version in .node-version.');
        }
        const root = directory ? path.resolve(directory) : projectRoot;
        if (command === 'versions') console.log(`[versions] All manifests and lockfiles match ${checkVersions(root)}`);
        else console.log(`[syntax] ${checkSyntax(root)} JavaScript files checked`);
    } catch (error) {
        console.error(`[checks] ${error.message}`);
        process.exitCode = 1;
    }
}
