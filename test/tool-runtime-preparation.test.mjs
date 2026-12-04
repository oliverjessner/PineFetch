import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const unix = process.platform !== 'win32';
const realCp = unix ? execFileSync('which', ['cp'], { encoding: 'utf8' }).trim() : '';
const write = (filename, content) => {
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
    return filename;
};
const executable = (filename, source) => {
    write(filename, `#!${process.execPath}\n${source}`);
    chmodSync(filename, 0o755);
    return filename;
};
const snapshot = root => {
    const result = {};
    const walk = (directory, prefix = '') => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const name = prefix + entry.name;
            const filename = join(directory, entry.name);
            if (entry.isDirectory()) walk(filename, `${name}/`);
            else
                result[name] = {
                    bytes: readFileSync(filename).toString('base64'),
                    mode: lstatSync(filename).mode & 0o777,
                };
        }
    };
    walk(root);
    return result;
};
const fixture = (t, kind) => {
    const root = mkdtempSync(join(tmpdir(), 'pinefetch staged tools '));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    write(join(root, 'package.json'), '{"name":"pinefetch"}');
    for (const name of ['mutation-lock.mjs', 'tool-runtime-stage.mjs', `prepare-${kind}-runtime.sh`]) {
        const destination = join(root, 'scripts', name);
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(new URL(`../scripts/${name}`, import.meta.url), destination);
    }
    const names = kind === 'ffmpeg' ? ['ffmpeg', 'ffprobe'] : ['deno'];
    const current = join(root, 'src-tauri/resources', `${kind}-runtime`);
    for (const name of names) {
        const prefix = `${name}${name === 'deno' ? '' : ' version'} `;
        executable(join(current, 'bin', name), `console.log(${JSON.stringify(prefix + 'old-1.0')});`);
        executable(
            join(root, 'host-tools', name),
            `
const stage = process.argv[1].includes('.staging/');
const selected = !process.env.STAGE_TEST_TOOL || process.env.STAGE_TEST_TOOL === ${JSON.stringify(name)};
if (selected && stage && process.env.STAGE_TEST_MODE === 'stage-version') process.exit(31);
if (selected && !stage && process.env.STAGE_TEST_MODE === 'final-version') process.exit(32);
if (selected && stage && process.env.STAGE_TEST_MODE === 'invalid-output') { console.log('not a version'); process.exit(0); }
console.log(${JSON.stringify(prefix)} + (selected && !stage && process.env.STAGE_TEST_MODE === 'changed-final-version' ? 'different-3.0' : 'new-2.0'));
`
        );
    }
    write(join(current, `.pinefetch-${kind}-runtime`), 'original metadata\n');
    write(join(current, '.keep'), 'original keep\n');
    write(join(current, 'PLACEHOLDER'), 'original placeholder\n');
    write(join(current, 'lib/original.dylib'), 'original library');
    const sourceLibrary = write(join(root, 'host-tools/libfixture.dylib'), 'new fixture library');
    const commands = join(root, 'commands.log');
    executable(join(root, 'tools/uname'), "console.log('Darwin');");
    executable(
        join(root, 'tools/cp'),
        `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const destination = args.at(-1);
if (process.env.STAGE_TEST_COPY && destination.endsWith('/' + process.env.STAGE_TEST_COPY)) {
    fs.writeFileSync(destination, 'partial copy'); process.exit(23);
}
const result = spawnSync(${JSON.stringify(realCp)}, args, { stdio: 'inherit' }); process.exit(result.status ?? 1);
`
    );
    executable(
        join(root, 'tools/otool'),
        String.raw`
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(commands)}, 'otool ' + process.argv.slice(2).join(' ') + '\n');
if (process.env.STAGE_TEST_MODE === 'otool') process.exit(24);
console.log(process.argv.at(-1) + ':');
if (process.argv.at(-1).includes('/bin/')) console.log(${JSON.stringify(`\t${sourceLibrary} (compatibility version 1.0.0, current version 1.0.0)`)});
else console.log('\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)');
`
    );
    executable(
        join(root, 'tools/install_name_tool'),
        String.raw`
require('node:fs').appendFileSync(${JSON.stringify(commands)}, 'install_name_tool ' + process.argv.slice(2).join(' ') + '\n');
if (process.env.STAGE_TEST_MODE === 'normalization' && process.argv[2] === '-change') process.exit(25);
if (process.env.STAGE_TEST_MODE === 'library-id' && process.argv[2] === '-id') process.exit(26);
`
    );
    executable(
        join(root, 'tools/codesign'),
        String.raw`require('node:fs').appendFileSync(${JSON.stringify(commands)}, 'codesign ' + process.argv.slice(2).join(' ') + '\n');`
    );
    const stale = write(
        join(root, 'src-tauri/target/debug/resources', `${kind}-runtime`, 'old-copy'),
        'original target copy'
    );
    const before = snapshot(current);
    const hostBefore = snapshot(join(root, 'host-tools'));
    const run = (overrides = {}) => {
        const environment = {
            ...process.env,
            NODE_OPTIONS: '',
            PATH: `${join(root, 'tools')}:${process.env.PATH}`,
            PINEFETCH_FFMPEG_BIN: join(root, 'host-tools/ffmpeg'),
            PINEFETCH_FFPROBE_BIN: join(root, 'host-tools/ffprobe'),
            PINEFETCH_DENO_BIN: join(root, 'host-tools/deno'),
            ...overrides,
        };
        delete environment.PINEFETCH_MUTATION_LOCK;
        const result = spawnSync('bash', [join(root, 'scripts', `prepare-${kind}-runtime.sh`)], {
            cwd: tmpdir(),
            env: environment,
            encoding: 'utf8',
            timeout: 30000,
        });
        assert.ifError(result.error);
        assert.equal(result.signal, null, result.stderr);
        assert.deepEqual(snapshot(join(root, 'host-tools')), hostBefore, 'host sources must stay unchanged');
        assert(!existsSync(join(root, '.pinefetch-runtime.lock')));
        assert(!existsSync(`${current}.staging`));
        assert(!existsSync(`${current}.previous`));
        return result;
    };
    return { root, current, stale, before, run, commands };
};

for (const kind of ['ffmpeg', 'deno']) {
    test(
        `${kind} success validates and relocates its complete staged runtime before clearing target copies`,
        { skip: !unix, timeout: 30000 },
        t => {
            const f = fixture(t, kind);
            const result = f.run();
            assert.equal(result.status, 0, result.stderr);
            const names = kind === 'ffmpeg' ? ['ffmpeg', 'ffprobe'] : ['deno'];
            for (const name of names) {
                assert.equal(
                    readFileSync(join(f.current, 'bin', name), 'utf8'),
                    readFileSync(join(f.root, 'host-tools', name), 'utf8')
                );
                assert.match(
                    readFileSync(join(f.current, `.pinefetch-${kind}-runtime`), 'utf8'),
                    new RegExp(`${name}=new-2\\.0`)
                );
            }
            assert(!existsSync(f.stale));
            assert(!existsSync(join(f.current, 'lib/original.dylib')));
            if (kind === 'ffmpeg') {
                assert.equal(readFileSync(join(f.current, 'lib/libfixture.dylib'), 'utf8'), 'new fixture library');
                const calls = readFileSync(f.commands, 'utf8');
                assert.match(calls, /install_name_tool -change/);
                assert.match(calls, /@loader_path\/\.\.\/lib\/libfixture\.dylib/);
                assert.match(calls, /codesign --force --sign - .*\.staging/);
                assert(!calls.split('\n').some(line => line.includes(`${kind}-runtime/bin/`)));
            }
        }
    );

    for (const mode of ['stage-version', 'final-version', 'invalid-output', 'changed-final-version']) {
        test(
            `${kind} ${mode} failure preserves the entire previous runtime and target copy`,
            { skip: !unix, timeout: 30000 },
            t => {
                const f = fixture(t, kind);
                const result = f.run({
                    STAGE_TEST_MODE: mode,
                    STAGE_TEST_TOOL: kind === 'ffmpeg' ? 'ffprobe' : 'deno',
                });
                assert.equal(result.status, 1, result.stderr);
                if (mode === 'invalid-output') assert.match(result.stderr, /Invalid .* version response/);
                else if (mode === 'changed-final-version')
                    assert.match(result.stderr, /versions changed after relocation/);
                else
                    assert(
                        result.stderr.includes(
                            `${kind}-runtime${mode === 'stage-version' ? '.staging' : ''}/bin/${kind === 'ffmpeg' ? 'ffprobe' : 'deno'}`
                        ),
                        result.stderr
                    );
                assert.deepEqual(snapshot(f.current), f.before);
                assert.equal(readFileSync(f.stale, 'utf8'), 'original target copy');
            }
        );
    }

    test(
        `${kind} partial binary copy failure leaves no candidate and preserves the previous runtime`,
        { skip: !unix, timeout: 30000 },
        t => {
            const f = fixture(t, kind);
            const result = f.run({ STAGE_TEST_COPY: kind === 'ffmpeg' ? 'ffprobe' : 'deno' });
            assert.equal(result.status, 23, result.stderr);
            assert.deepEqual(snapshot(f.current), f.before);
            assert(existsSync(f.stale));
        }
    );
}

for (const mode of ['otool', 'normalization', 'library-id', 'library-copy']) {
    test(`FFmpeg ${mode} failure aborts before replacing the old runtime`, { skip: !unix, timeout: 30000 }, t => {
        const f = fixture(t, 'ffmpeg');
        const result = f.run(
            mode === 'library-copy' ? { STAGE_TEST_COPY: 'libfixture.dylib' } : { STAGE_TEST_MODE: mode }
        );
        assert.equal(
            result.status,
            { otool: 24, normalization: 25, 'library-id': 26, 'library-copy': 23 }[mode],
            result.stderr
        );
        assert.deepEqual(snapshot(f.current), f.before);
        assert(existsSync(f.stale));
    });
}

test('Windows preparation uses the shared staged publisher and defers stale-copy removal until success', () => {
    const source = readFileSync(new URL('../scripts/prepare-windows-runtime.ps1', import.meta.url), 'utf8');
    assert(!source.includes('Reset-Directory'));
    assert.match(source, /tool-runtime-stage\.mjs/);
    for (const kind of ['ffmpeg', 'deno']) {
        assert(source.includes(`"begin", $RootDir, "${kind}"`));
        assert(source.includes(`"publish", $RootDir, "${kind}"`));
        assert(source.includes(`"abort", $RootDir, "${kind}"`));
    }
    const whisperPreparation = source.lastIndexOf('"prepare-whisper-runtime.mjs"');
    const staleRemoval = source.lastIndexOf('Remove-StaleResourceCopies');
    assert(whisperPreparation >= 0, 'Windows preparation must include the Whisper phase');
    assert(staleRemoval >= 0, 'Windows preparation must include stale-copy cleanup');
    assert(staleRemoval > whisperPreparation, 'Stale copies may be removed only after Whisper preparation');
});
