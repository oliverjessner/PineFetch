import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Dock, Tauri and tray menus share one native menu event dispatcher', async () => {
    const lock = await readFile(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8');
    const packages = lock
        .split(/(?=^\[\[)/m)
        .filter(block => /^\[\[package\]\][ \t]*\r?\n/.test(block))
        .map(block => {
            const name = block.match(/^name = "([^"]+)"\r?$/m)?.[1];
            const version = block.match(/^version = "([^"]+)"\r?$/m)?.[1];
            assert(name && version, 'Every Cargo.lock package must have a name and version');
            const dependencyList = block.match(/^dependencies = \[\r?\n([\s\S]*?)^\][ \t]*\r?$/m);
            assert(
                dependencyList || !/^dependencies\s*=/m.test(block),
                `Cannot read ${name}@${version} dependencies from Cargo.lock`
            );
            const dependencies = (dependencyList?.[1] ?? '')
                .split(/\r?\n/)
                .map(line => line.trim())
                .filter(Boolean)
                .map(line => {
                    assert.match(line, /^"[^"\r\n]+",?$/, `Unexpected ${name} dependency: ${line}`);
                    return JSON.parse(line.replace(/,$/, ''));
                });
            return { name, version, dependencies };
        });

    const menuPackages = packages.filter(pkg => pkg.name === 'muda');
    assert.equal(
        menuPackages.length,
        1,
        `Dock menus and Tauri must share one muda package; found ${menuPackages.map(pkg => pkg.version).join(', ') || 'none'}`
    );
    const menuVersion = menuPackages[0].version;
    const consumers = ['pinefetch', 'tauri'];
    if (packages.some(pkg => pkg.name === 'tray-icon')) consumers.push('tray-icon');
    for (const name of consumers) {
        const matches = packages.filter(pkg => pkg.name === name);
        assert.equal(matches.length, 1, `Expected one ${name} package in Cargo.lock`);
        const references = matches[0].dependencies.filter(value => value === 'muda' || value.startsWith('muda '));
        assert.equal(references.length, 1, `${name} must depend on the shared muda dispatcher`);
        assert(
            references[0] === 'muda' || references[0] === `muda ${menuVersion}`,
            `${name} uses ${references[0]}, but the shared dispatcher is muda ${menuVersion}`
        );
    }
});
