import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    rmdirSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { acquireMutationLock, runMutationCommand, withMutationLock } from '../scripts/mutation-lock.mjs';
import { runCleanup } from '../scripts/cleanup.mjs';

const unix = process.platform !== 'win32';
const lockName = '.pinefetch-runtime.lock';
const cleanups = new WeakMap();
const onCleanup = (t, operation) => cleanups.get(t).push(operation);
const env = () => {
    const result = {
        ...process.env,
        NODE_OPTIONS: '',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
    };
    delete result.PINEFETCH_MUTATION_LOCK;
    return result;
};
const write = (root, name, value) => {
    const filename = join(root, name);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, value);
    return filename;
};
const copy = (root, name) => {
    const filename = join(root, name);
    mkdirSync(dirname(filename), { recursive: true });
    copyFileSync(new URL(`../${name}`, import.meta.url), filename);
    return filename;
};
const fixture = t => {
    const root = mkdtempSync(join(tmpdir(), 'pinefetch mutation test '));
    const operations = [];
    cleanups.set(t, operations);
    t.after(async () => {
        try {
            for (const operation of operations.reverse()) await operation();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
    write(root, 'package.json', '{"name":"pinefetch"}');
    write(root, 'src-tauri/Cargo.toml', '[package]\nname="pinefetch"\n');
    copy(root, 'scripts/mutation-lock.mjs');
    copy(root, 'scripts/tool-runtime-stage.mjs');
    copy(root, 'scripts/cleanup.mjs');
    execFileSync('git', ['init', '--quiet', root], { env: env() });
    execFileSync('git', ['-C', root, 'add', '--', 'package.json', 'src-tauri/Cargo.toml'], { env: env() });
    return root;
};
const tool = (root, name, source) => {
    const filename = write(root, name, `#!${process.execPath}\n${source}`);
    chmodSync(filename, 0o755);
    return filename;
};
const trackedChild = (t, command, args, options = {}) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: env(), detached: unix, ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
        stdout += chunk;
    });
    child.stderr.on('data', chunk => {
        stderr += chunk;
    });
    const done = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    onCleanup(t, async () => {
        let timer;
        await Promise.race([
            done.catch(() => {}),
            new Promise(resolve => {
                timer = setTimeout(resolve, 1000);
            }),
        ]);
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) {
            if (unix) process.kill(-child.pid, 'SIGKILL');
            else child.kill();
        }
        await done.catch(() => {});
    });
    return { child, done, output: () => ({ stdout, stderr }) };
};
const waitForFile = async (filename, running) => {
    const deadline = Date.now() + 10000;
    while (!existsSync(filename)) {
        if (running?.child.exitCode !== null && running?.child.exitCode !== undefined)
            assert.fail(`Child exited before readiness: ${JSON.stringify(running.output())}`);
        if (Date.now() > deadline) assert.fail(`Timed out waiting for fixture: ${filename}`);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
};
const heldTool = root =>
    tool(
        root,
        'tools/deno',
        `
const fs = require('node:fs');
fs.writeFileSync(process.env.MUTATION_TEST_READY, 'ready');
(async () => {
    while (!fs.existsSync(process.env.MUTATION_TEST_RELEASE)) await new Promise(resolve => setTimeout(resolve, 10));
    console.log('deno 1.0.0');
})().catch(() => process.exit(1));
`
    );

test('named mutation locks are exclusive, non-reentrant and released after sync or async failure', async t => {
    const root = fixture(t);
    const release = acquireMutationLock(root);
    assert.throws(() => acquireMutationLock(root), { code: 'EEXIST' });
    const other = acquireMutationLock(root, { name: '.oli-assets.lock' });
    other();
    release();
    release();
    await assert.rejects(
        withMutationLock(root, async () => {
            throw new Error('fixture failure');
        }),
        /fixture failure/
    );
    assert(!existsSync(join(root, lockName)));
    assert.throws(() => acquireMutationLock(root, { name: '../outside' }), /Invalid/);
    const exit = await runMutationCommand(root, process.execPath, ['-e', 'process.exit(17)']);
    assert.equal(exit, 17);
    assert(!existsSync(join(root, lockName)));
    await assert.rejects(runMutationCommand(root, join(root, 'missing-executable'), []), /ENOENT/);
    assert(!existsSync(join(root, lockName)));
});

test('stale, incomplete, replaced and symlink locks are never adopted or automatically removed', t => {
    const root = fixture(t);
    const lock = join(root, lockName);
    mkdirSync(lock);
    write(root, `${lockName}/owner.json`, JSON.stringify({ pid: 999999999, token: 'a'.repeat(64) }));
    const before = readFileSync(join(lock, 'owner.json'), 'utf8');
    assert.throws(() => acquireMutationLock(root), { code: 'EEXIST' });
    assert.equal(readFileSync(join(lock, 'owner.json'), 'utf8'), before);
    rmSync(join(lock, 'owner.json'));
    assert.throws(() => acquireMutationLock(root), { code: 'EEXIST' });
    assert.deepEqual(readdirSync(lock), []);
    rmdirFixture(lock);
    const release = acquireMutationLock(root);
    const owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ ...owner, token: 'b'.repeat(64) }));
    assert.throws(release, /owner changed/);
    assert(existsSync(lock));
    rmSync(lock, { recursive: true });
    const outside = write(root, 'outside/private', 'keep');
    symlinkSync(dirname(outside), lock, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => acquireMutationLock(root), { code: 'EEXIST' });
    assert.equal(readFileSync(outside, 'utf8'), 'keep');
});

test(
    'a registration write failure retains the lock while its already-spawned child can still mutate',
    { timeout: 30000 },
    async t => {
        const root = fixture(t);
        const module = pathToFileURL(join(root, 'scripts/mutation-lock.mjs')).href;
        const ready = join(root, 'registration-ready');
        const release = join(root, 'registration-release');
        const finished = join(root, 'registration-finished');
        const child = `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
(async () => {
    while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 10));
    fs.writeFileSync(${JSON.stringify(finished)}, 'finished');
})();
`;
        const source = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { acquireMutationLock, runMutationCommand } from ${JSON.stringify(module)};
const originalWrite = fs.writeFileSync;
fs.writeFileSync = (filename, ...args) => {
    if (String(filename).endsWith('child.pending')) throw Object.assign(new Error('fixture registration failure'), { code: 'EIO' });
    return originalWrite(filename, ...args);
};
syncBuiltinESMExports();
const wait = async filename => {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(filename)) {
        assert(Date.now() < deadline, 'fixture child did not progress');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
};
try {
    await assert.rejects(runMutationCommand(${JSON.stringify(root)}, process.execPath, ['-e', ${JSON.stringify(child)}]), /lock retained/);
    await wait(${JSON.stringify(ready)});
    assert.throws(() => acquireMutationLock(${JSON.stringify(root)}), { code: 'EEXIST' });
} finally { originalWrite(${JSON.stringify(release)}, 'release'); }
await wait(${JSON.stringify(finished)});
assert(fs.existsSync(${JSON.stringify(join(root, lockName))}));
`;
        const running = trackedChild(t, process.execPath, ['--input-type=module', '-e', source]);
        onCleanup(t, () => writeFileSync(release, 'release'));
        const result = await running.done;
        assert.equal(result.code, 0, result.stderr);
        assert(existsSync(join(root, lockName)));
        assert.equal(readFileSync(finished, 'utf8'), 'finished');
    }
);

function rmdirFixture(directory) {
    rmdirSync(directory);
}

test(
    'a held real Deno preparation excludes cleanup and releases the resource lock on completion',
    { skip: !unix, timeout: 30000 },
    async t => {
        const root = fixture(t);
        const script = copy(root, 'scripts/prepare-deno-runtime.sh');
        const ready = join(root, 'prepare-ready');
        const release = join(root, 'prepare-release');
        const binary = heldTool(root);
        const running = trackedChild(t, 'bash', [script], {
            env: { ...env(), PINEFETCH_DENO_BIN: binary, MUTATION_TEST_READY: ready, MUTATION_TEST_RELEASE: release },
        });
        onCleanup(t, () => writeFileSync(release, 'release'));
        await waitForFile(ready, running);
        assert.throws(() => runCleanup({ directory: root }), { code: 'EEXIST' });
        assert(existsSync(join(root, 'src-tauri/resources/deno-runtime.staging/bin/deno')));
        assert(!existsSync(join(root, 'src-tauri/resources/deno-runtime/bin/deno')));
        assert(!existsSync(join(root, '.pinefetch-publish.lock')));
        writeFileSync(release, 'release');
        const result = await running.done;
        assert.equal(result.code, 0, result.stderr);
        assert(!existsSync(join(root, lockName)));
        runCleanup({ directory: root });
        assert(!existsSync(join(root, 'src-tauri/resources/deno-runtime/bin')));
    }
);

test(
    'a held real cleanup excludes shell preparation until deletion and both locks finish',
    { skip: !unix, timeout: 30000 },
    async t => {
        const root = fixture(t);
        const script = copy(root, 'scripts/prepare-deno-runtime.sh');
        write(root, 'src-tauri/target/generated', 'fixture build');
        const ready = join(root, 'cleanup-ready');
        const release = join(root, 'cleanup-release');
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const git = tool(
            root,
            'tools/git',
            `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
(async () => {
    if (process.argv.includes('ls-files')) {
        fs.writeFileSync(process.env.MUTATION_TEST_READY, 'ready');
        while (!fs.existsSync(process.env.MUTATION_TEST_RELEASE)) await new Promise(resolve => setTimeout(resolve, 10));
    }
    const result = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' });
    process.exit(result.status ?? 1);
})();
`
        );
        const running = trackedChild(t, process.execPath, [join(root, 'scripts/cleanup.mjs')], {
            env: {
                ...env(),
                PATH: `${dirname(git)}:${process.env.PATH}`,
                MUTATION_TEST_READY: ready,
                MUTATION_TEST_RELEASE: release,
            },
        });
        onCleanup(t, () => writeFileSync(release, 'release'));
        await waitForFile(ready, running);
        const result = spawnSync('bash', [script], {
            env: { ...env(), PINEFETCH_DENO_BIN: '/not-used' },
            encoding: 'utf8',
            timeout: 10000,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /Resource mutation is locked/);
        assert(existsSync(join(root, 'src-tauri/target/generated')));
        assert(!existsSync(join(root, 'src-tauri/resources/deno-runtime')));
        writeFileSync(release, 'release');
        const cleaned = await running.done;
        assert.equal(cleaned.code, 0, cleaned.stderr);
        assert(!existsSync(join(root, lockName)));
        assert(!existsSync(join(root, '.pinefetch-publish.lock')));
        assert(!existsSync(join(root, 'src-tauri/target')));
    }
);

test(
    'registered child delegation permits nested Node preparation but excludes copied environment and parallel reentry',
    { timeout: 30000 },
    async t => {
        const root = fixture(t);
        for (const name of [
            'prepare-whisper-runtime.mjs',
            'check-whisper-portability.mjs',
            'check-whisper-runtime.py',
            'whisper-runtime.version',
            'whisper-av.version',
            'whisper-requirements.txt',
        ])
            copy(root, `scripts/${name}`);
        write(root, 'scripts/whisper-python.json', JSON.stringify({ version: '3.12.15', targets: {} }));
        const module = pathToFileURL(join(root, 'scripts/mutation-lock.mjs')).href;
        const ready = join(root, 'delegate-ready');
        const release = join(root, 'delegate-release');
        const source = `
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { acquireMutationLock } from ${JSON.stringify(module)};
const result = spawnSync(process.execPath, [${JSON.stringify(join(root, 'scripts/prepare-whisper-runtime.mjs'))}], { env: process.env, encoding: 'utf8' });
assert.equal(result.status, 1);
assert.match(result.stderr, /Unsupported Whisper runtime target/);
assert(!existsSync(${JSON.stringify(join(root, lockName, 'delegate'))}));
const unlock = acquireMutationLock(${JSON.stringify(root)}, { allowDelegation: true });
assert.throws(() => acquireMutationLock(${JSON.stringify(root)}, { allowDelegation: true }), { code: 'EEXIST' });
writeFileSync(${JSON.stringify(ready)}, process.env.PINEFETCH_MUTATION_LOCK);
while (!existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 10));
unlock();
unlock();
`;
        const done = runMutationCommand(root, process.execPath, ['--input-type=module', '-e', source]);
        // Install a handler immediately so a failing fixture cannot create an
        // unhandled rejection while the parent waits for its readiness file.
        done.catch(() => {});
        onCleanup(t, async () => {
            writeFileSync(release, 'release');
            await done.catch(() => {});
        });
        await waitForFile(ready);
        const forged = spawnSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `import { acquireMutationLock } from ${JSON.stringify(module)}; acquireMutationLock(${JSON.stringify(root)}, { allowDelegation: true });`,
            ],
            {
                env: { ...env(), PINEFETCH_MUTATION_LOCK: readFileSync(ready, 'utf8') },
                encoding: 'utf8',
                timeout: 10000,
            }
        );
        assert.equal(forged.status, 1);
        assert.match(forged.stderr, /not for this child/);
        writeFileSync(release, 'release');
        assert.equal(await done, 0);
        assert(!existsSync(join(root, lockName)));
    }
);

test('every shell/Node preparer refuses the shared lock before runtime mutation', { skip: !unix }, t => {
    const root = fixture(t);
    const uname = tool(root, 'tools/uname', "console.log('Darwin');");
    const release = acquireMutationLock(root);
    try {
        for (const name of [
            'prepare-deno-runtime.sh',
            'prepare-ffmpeg-runtime.sh',
            'prepare-ocr-runtime.sh',
            'prepare-whisper-runtime.mjs',
            'prepare-social-runtime.mjs',
        ]) {
            const script = copy(root, `scripts/${name}`);
            if (name === 'prepare-whisper-runtime.mjs') copy(root, 'scripts/check-whisper-portability.mjs');
            const result = spawnSync(name.endsWith('.sh') ? 'bash' : process.execPath, [script], {
                env: { ...env(), PATH: `${dirname(uname)}:${process.env.PATH}` },
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.equal(result.status, 1, `${name}: ${result.stderr}`);
            assert.match(result.stderr, /Resource mutation is locked/, name);
            assert(!existsSync(join(root, 'src-tauri/resources')), name);
        }
    } finally {
        release();
    }
    const windows = readFileSync(new URL('../scripts/prepare-windows-runtime.ps1', import.meta.url), 'utf8');
    assert(windows.indexOf('mutation-lock.mjs') < windows.indexOf('Remove-StaleResourceCopies\n'));
    assert.match(windows, /mutation-lock\.mjs"\) verify/);
});

test('social cache reuse releases its Node-owned shared lock without downloads', { skip: !unix }, t => {
    const root = fixture(t);
    const nodeVersion = readFileSync(copy(root, '.node-version'), 'utf8').trim();
    for (const name of [
        'scripts/prepare-social-runtime.mjs',
        'native/social-insights.cjs',
        'native/social-browser.cjs',
    ])
        copy(root, name);
    write(root, 'package-lock.json', '{}');
    const names = [
        'package.json',
        'package-lock.json',
        'native/social-insights.cjs',
        'native/social-browser.cjs',
        'scripts/prepare-social-runtime.mjs',
    ];
    const key = createHash('sha256')
        .update(`${nodeVersion}/${process.platform}/${process.arch}`)
        .update(Buffer.concat(names.map(name => readFileSync(join(root, name)))))
        .digest('hex');
    const runtime = 'src-tauri/resources/social-runtime';
    write(root, `${runtime}/.inputs`, key);
    for (const name of ['social-insights.cjs', 'social-browser.cjs'])
        write(root, `${runtime}/${name}`, readFileSync(join(root, 'native', name)));
    tool(
        root,
        `${runtime}/node`,
        `if (process.argv.includes('--version')) console.log(${JSON.stringify('v' + nodeVersion)});`
    );
    const result = spawnSync(process.execPath, [join(root, 'scripts/prepare-social-runtime.mjs')], {
        env: env(),
        encoding: 'utf8',
        timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Reusing bundled/);
    assert(!existsSync(join(root, lockName)));
});

test(
    'a signal-ended child retains its lock while a surviving grandchild can still write',
    { skip: !unix, timeout: 30000 },
    async t => {
        const root = fixture(t);
        const ready = join(root, 'grandchild-ready');
        const release = join(root, 'grandchild-release');
        const output = join(root, 'grandchild-output');
        const pidFile = join(root, 'grandchild-pid');
        const writer = write(
            root,
            'writer.cjs',
            `
const fs = require('node:fs');
(async () => {
    fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(${JSON.stringify(release)})) {
        if (Date.now() >= deadline) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    fs.writeFileSync(${JSON.stringify(output)}, 'written after the lock holder exited');
})();
`
        );
        const childScript = write(
            root,
            'signalled.cjs',
            `
const fs = require('node:fs');
const {spawn} = require('node:child_process');
(async () => {
    const writer = spawn(process.execPath, [${JSON.stringify(writer)}], {detached:true,stdio:'ignore'});
    writer.unref();
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(writer.pid));
    while (!fs.existsSync(${JSON.stringify(ready)})) await new Promise(resolve => setTimeout(resolve, 10));
    process.kill(process.pid, 'SIGTERM');
})();
`
        );
        const running = trackedChild(t, process.execPath, [
            join(root, 'scripts/mutation-lock.mjs'),
            'run',
            root,
            '--',
            process.execPath,
            childScript,
        ]);
        onCleanup(t, async () => {
            if (existsSync(ready) && !existsSync(output)) {
                writeFileSync(release, 'continue');
                await waitForFile(output);
            }
        });
        await waitForFile(ready, running);
        const ended = await running.done;
        assert.equal(ended.code, 1, ended.stderr);
        assert(existsSync(join(root, lockName)), 'Signal termination must not unlock an unjoined process tree.');
        assert.match(ended.stderr, /lock retained/i);
        process.kill(Number(readFileSync(pidFile, 'utf8')), 0);
        assert.throws(() => runCleanup({ directory: root }), /Resource mutation is locked/);
        writeFileSync(release, 'continue');
        await waitForFile(output);
        assert.equal(readFileSync(output, 'utf8'), 'written after the lock holder exited');
        assert(existsSync(join(root, lockName)));
    }
);
