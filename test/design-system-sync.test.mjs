import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
    cp,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    realpath,
    rename,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { syncDesignSystem } from '../scripts/sync-design-system.mjs';
import { createDevServer } from '../scripts/dev-server.mjs';

async function fixture(t) {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'pinefetch-oli-sync-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const packageRoot = join(root, 'package');
    const destination = join(root, 'vendor', 'oli-designsystem');
    await mkdir(join(packageRoot, 'dist', 'assets'), { recursive: true });
    await mkdir(join(packageRoot, 'dist', 'licenses'));
    await writeFile(join(packageRoot, 'package.json'), '{"version":"1.0.0"}');
    for (const [file, content] of Object.entries({
        'dist/styles.css': 'old styles',
        'dist/index.js': 'export default 1;',
        'dist/theme-init.js': '/* initial theme */',
        'dist/assets/font.woff2': 'font bytes',
        'dist/licenses/font.txt': 'font license',
        LICENSE: 'license',
        'README.md': 'readme',
        'THIRD-PARTY-NOTICES.md': 'notices',
    }))
        await writeFile(join(packageRoot, file), content);
    await syncDesignSystem({ packageRoot, destination });
    return { root, packageRoot, destination };
}

test('unchanged verified distributions reuse the installed tree and repair damaged assets', async t => {
    const options = await fixture(t);
    const file = join(options.destination, 'styles.css');
    const before = await stat(file);
    await syncDesignSystem({ ...options, copyDistribution: () => assert.fail('unchanged tree copied') });
    assert.equal((await stat(file)).ino, before.ino);
    await writeFile(file, 'damaged');
    await syncDesignSystem(options);
    assert.equal(await readFile(file, 'utf8'), 'old styles');
    assert.equal(await readFile(join(options.destination, 'THIRD-PARTY-NOTICES.md'), 'utf8'), 'notices');
});

test('a distribution without the startup theme script preserves the installed assets', async t => {
    const options = await fixture(t);
    await rm(join(options.packageRoot, 'dist/theme-init.js'));
    await assert.rejects(syncDesignSystem(options), /Incomplete design-system distribution: theme-init\.js/);
    assert.equal(await readFile(join(options.destination, 'theme-init.js'), 'utf8'), '/* initial theme */');
});

test('copy or stage-validation failures preserve all installed assets', async t => {
    const options = await fixture(t);
    await writeFile(join(options.packageRoot, 'dist', 'styles.css'), 'new styles');
    await assert.rejects(
        syncDesignSystem({
            ...options,
            copyDistribution: async (from, to) => {
                await cp(from, to, { recursive: true });
                throw new Error('copy failed');
            },
        }),
        /copy failed/
    );
    assert.equal(await readFile(join(options.destination, 'styles.css'), 'utf8'), 'old styles');
    await assert.rejects(
        syncDesignSystem({
            ...options,
            copyDistribution: async (from, to) => {
                await cp(from, to, { recursive: true });
                await rm(join(to, 'assets', 'font.woff2'));
            },
        }),
        /do not match/
    );
    assert.equal(await readFile(join(options.destination, 'assets', 'font.woff2'), 'utf8'), 'font bytes');
    assert.deepEqual(await readdir(join(options.root, 'vendor')), ['oli-designsystem']);
});

test('a redirected destination is replaced by a real directory without changing the linked tree', async t => {
    const options = await fixture(t);
    const linked = join(options.root, 'linked-assets');
    await rename(options.destination, linked);
    await symlink(linked, options.destination, 'dir');
    await syncDesignSystem(options);
    assert(!(await lstat(options.destination)).isSymbolicLink());
    assert.equal(await readFile(join(linked, 'styles.css'), 'utf8'), 'old styles');
    assert.equal(await readFile(join(options.destination, 'styles.css'), 'utf8'), 'old styles');
});

test('failed publication rolls back and interrupted publication recovers the previous tree', async t => {
    const options = await fixture(t);
    await writeFile(join(options.packageRoot, 'dist', 'styles.css'), 'new styles');
    await assert.rejects(
        syncDesignSystem({
            ...options,
            renameDirectory: (from, to) => {
                if (from.endsWith('/next')) throw new Error('publication failed');
                return rename(from, to);
            },
        }),
        /publication failed/
    );
    assert.equal(await readFile(join(options.destination, 'styles.css'), 'utf8'), 'old styles');
    const previous = join(options.root, 'vendor', '.oli-assets.previous');
    await rename(options.destination, previous);
    await assert.rejects(
        syncDesignSystem({
            ...options,
            copyDistribution: () => {
                throw new Error('offline copy failure');
            },
        }),
        /offline copy failure/
    );
    assert.equal(await readFile(join(options.destination, 'styles.css'), 'utf8'), 'old styles');
    await syncDesignSystem(options);
    assert.equal(await readFile(join(options.destination, 'styles.css'), 'utf8'), 'new styles');
});

test('parallel processes publish a complete distribution without copy/remove races', async t => {
    const options = await fixture(t);
    await writeFile(join(options.packageRoot, 'dist', 'styles.css'), 'new styles');
    const script = `import {syncDesignSystem} from ${JSON.stringify(new URL('../scripts/sync-design-system.mjs', import.meta.url).href)}; await syncDesignSystem({packageRoot:process.argv[1],destination:process.argv[2]});`;
    await Promise.all(
        Array.from({ length: 5 }, () =>
            promisify(execFile)(process.execPath, [
                '--input-type=module',
                '-e',
                script,
                options.packageRoot,
                options.destination,
            ])
        )
    );
    assert.equal(await readFile(join(options.destination, 'styles.css'), 'utf8'), 'new styles');
    assert.deepEqual(await readdir(join(options.root, 'vendor')), ['oli-designsystem']);
});

test('HTTP readers wait during publication and never observe the missing-directory interval', async t => {
    const options = await fixture(t);
    const server = createDevServer({ rootDirectory: options.root });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
        server.closeAllConnections();
        return new Promise(resolve => server.close(resolve));
    });
    const url = `http://127.0.0.1:${server.address().port}/vendor/oli-designsystem/styles.css`;
    assert.equal(await (await fetch(url)).text(), 'old styles');
    await writeFile(join(options.packageRoot, 'dist', 'styles.css'), 'new styles');
    const ready = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const update = syncDesignSystem({
        ...options,
        renameDirectory: async (from, to) => {
            await rename(from, to);
            if (from === options.destination) {
                ready.resolve();
                await resume.promise;
            }
        },
    });
    await ready.promise;
    let answered = false;
    const reading = fetch(url).then(async response => {
        answered = true;
        assert.equal(response.status, 200);
        return response.text();
    });
    await setTimeout(30);
    assert.equal(answered, false);
    resume.resolve();
    await update;
    assert.equal(await reading, 'new styles');
});
