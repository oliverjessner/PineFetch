import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const runner = fileURLToPath(new URL('../scripts/run-rust-tests.mjs', import.meta.url));
const names = [
    'rules::keeps_zero_values',
    'queue::integration_survives_reopen',
    'integrity_tests::rejects_future_schema',
    'tests::timed_out_child_is_stopped_promptly',
];

// Exercise the real runner. Only its external Cargo/libtest boundary is replaced;
// the fixture records the actual argv rather than reproducing tier selection.
async function fixture(t, changes = {}) {
    const root = await mkdtemp(join(tmpdir(), 'pinefetch-rust-runner-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bin = join(root, 'bin');
    await mkdir(bin);
    const configuration = join(root, 'scenario.json');
    const calls = join(root, 'calls.jsonl');
    const harness = join(bin, 'fixture-tests');
    await writeFile(configuration, JSON.stringify({ names, harness, calls, ...changes }));
    const prelude = `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
const scenario = JSON.parse(readFileSync(process.env.PINEFETCH_RUNNER_SCENARIO, 'utf8'));
const args = process.argv.slice(2);
`;
    const cargo = join(bin, 'cargo');
    await writeFile(
        cargo,
        `${prelude}
appendFileSync(scenario.calls, JSON.stringify({ tool: 'cargo', args }) + '\\n');
if (scenario.compileExit) {
    console.error('fixture compilation failure');
    process.exit(scenario.compileExit);
}
if (!scenario.noArtifacts) console.log(JSON.stringify({
    reason: 'compiler-artifact', profile: { test: true }, executable: scenario.harness,
    target: { name: 'fixture', kind: scenario.kind ?? ['bin'] }
}));
`
    );
    await writeFile(
        harness,
        `${prelude}
appendFileSync(scenario.calls, JSON.stringify({ tool: 'harness', args }) + '\\n');
if (args.includes('--list')) {
    process.stdout.write(scenario.listing ?? scenario.names.map(name => name + ': test').join('\\n') + '\\n');
} else {
    const selected = scenario.names.filter(name => args.includes(name));
    if (!scenario.noSummary) console.log('test result: ok. ' +
        (scenario.reportedPassed ?? selected.length) + ' passed; 0 failed; ' +
        (scenario.reportedIgnored ?? 0) + ' ignored; 0 measured; 0 filtered out;');
    if (scenario.runExit) {
        console.error('fixture test failure');
        process.exit(scenario.runExit);
    }
}
`
    );
    await Promise.all([chmod(cargo, 0o700), chmod(harness, 0o700)]);
    return {
        run: (tier = 'all') =>
            spawnSync(process.execPath, [runner, tier], {
                cwd: dirname(runner),
                env: {
                    ...process.env,
                    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
                    NODE_OPTIONS: '',
                    PINEFETCH_RUNNER_SCENARIO: configuration,
                },
                encoding: 'utf8',
                timeout: 10000,
            }),
        calls: async () =>
            (await readFile(calls, 'utf8'))
                .trim()
                .split('\n')
                .map(line => JSON.parse(line)),
    };
}

const posixFixture = { skip: process.platform === 'win32' && 'The fake Cargo/libtest executables use POSIX shebangs' };
const checked = result => {
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    return result;
};

test(
    'Rust runner executes every discovered test exactly once across fast and integration tiers',
    posixFixture,
    async t => {
        const selected = {};
        for (const tier of ['all', 'fast', 'integration']) {
            const f = await fixture(t);
            const result = checked(f.run(tier));
            assert.equal(result.status, 0, result.stderr);
            const calls = await f.calls();
            assert.deepEqual(calls[0], {
                tool: 'cargo',
                args: [
                    'test',
                    '--manifest-path',
                    'src-tauri/Cargo.toml',
                    '--locked',
                    '--all-targets',
                    '--no-run',
                    '--message-format=json',
                ],
            });
            assert.deepEqual(calls[1], { tool: 'harness', args: ['--list', '--format', 'terse'] });
            assert.equal(calls.length, 3);
            assert.deepEqual(calls[2].args.slice(0, 2), ['--exact', '--include-ignored']);
            selected[tier] = calls[2].args.slice(2);
            assert.match(result.stdout, new RegExp(`${tier}: ${selected[tier].length} tests passed`));
        }
        assert.deepEqual(selected.all, names);
        assert.deepEqual(selected.fast, [names[0]]);
        assert.deepEqual(selected.integration, names.slice(1));
        assert.deepEqual([...selected.fast, ...selected.integration], names);
    }
);

test('Rust runner classifies dedicated Cargo test targets as integration suites', posixFixture, async t => {
    const f = await fixture(t, { kind: ['test'], names: ['reads_cli_stdout'] });
    assert.equal(checked(f.run('integration')).status, 0);
    const calls = await f.calls();
    assert.deepEqual(calls.at(-1).args, ['--exact', '--include-ignored', 'reads_cli_stdout']);
});

test(
    'Rust runner fails closed on incomplete discovery and misleading successful harness exits',
    posixFixture,
    async t => {
        for (const [label, changes, tier, expected] of [
            ['compile failure', { compileExit: 7 }, 'all', /Cargo test compilation failed/],
            ['no artifacts', { noArtifacts: true }, 'all', /Cargo discovered no test artifacts/],
            ['unknown artifact', { kind: ['custom-build'] }, 'all', /Unclassified Cargo test artifact/],
            ['unknown listing', { listing: 'bench_only: benchmark\n' }, 'all', /Unclassified test listing/],
            ['duplicate names', { names: ['same', 'same'] }, 'all', /Duplicate test names/],
            ['empty tier', { names: ['pure_rule'] }, 'integration', /No tests selected for integration/],
            ['nonzero test exit', { runExit: 9 }, 'all', /fixture all tests failed/],
            ['no test summary', { noSummary: true }, 'all', /did not pass every selected test/],
            ['too few tests ran', { reportedPassed: 0 }, 'all', /did not pass every selected test/],
            ['ignored selected test', { reportedIgnored: 1 }, 'all', /did not pass every selected test/],
        ]) {
            await t.test(label, async t => {
                const f = await fixture(t, changes);
                const result = checked(f.run(tier));
                assert.equal(result.status, 1, result.stdout);
                assert.match(result.stderr, expected);
                if (changes.compileExit || changes.noArtifacts || changes.kind) {
                    assert.equal((await f.calls()).length, 1, 'discovery must stop before starting a harness');
                }
            });
        }
    }
);
