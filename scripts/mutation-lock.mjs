import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const defaultName = '.pinefetch-runtime.lock';
const delegationVariable = 'PINEFETCH_MUTATION_LOCK';
const pause = new Int32Array(new SharedArrayBuffer(4));

function location(directory, name) {
    if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw new Error('Invalid mutation lock name.');
    return join(realpathSync(directory), name);
}

function readRecord(filename) {
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid mutation lock record.');
    return JSON.parse(readFileSync(filename, 'utf8'));
}

function ownerAt(lock) {
    const stat = lstatSync(lock);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid mutation lock directory.');
    const owner = readRecord(join(lock, 'owner.json'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !/^[a-f0-9]{64}$/.test(owner.token))
        throw new Error('Invalid mutation lock owner.');
    return owner;
}

function delegatedOwner(lock, caller = process.pid) {
    const delegated = JSON.parse(process.env[delegationVariable] || 'null');
    const owner = ownerAt(lock);
    if (delegated?.lock !== lock || delegated.token !== owner.token)
        throw new Error('Mutation lock delegation does not match its owner.');
    process.kill(owner.pid, 0);
    // The launcher registers the exact child after spawn. A very fast child
    // may reach this check before the registration write completes.
    let grant;
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            grant = readRecord(join(lock, 'child.json'));
            break;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            Atomics.wait(pause, 0, 0, 10);
        }
    }
    if (!grant || (grant.pid !== caller && grant.pid !== process.ppid))
        throw new Error('Mutation lock delegation is not for this child process.');
    return owner;
}

function occupied(lock, cause) {
    return Object.assign(
        new Error(`Resource mutation is locked at ${lock}. Finish the owner first; inspect stale locks manually.`, {
            cause,
        }),
        { code: 'EEXIST' }
    );
}

export function acquireMutationLock(directory, { name = defaultName, allowDelegation = false } = {}) {
    const lock = location(directory, name);
    if (allowDelegation && process.env[delegationVariable]) {
        const owner = delegatedOwner(lock);
        const slot = join(lock, 'delegate');
        try {
            mkdirSync(slot, { mode: 0o700 });
        } catch (error) {
            if (error.code === 'EEXIST') throw occupied(lock, error);
            throw error;
        }
        const delegate = { pid: process.pid, token: randomBytes(32).toString('hex') };
        writeFileSync(join(slot, 'owner.json'), JSON.stringify(delegate), { flag: 'wx', mode: 0o600 });
        let released = false;
        return () => {
            if (released) return;
            const current = ownerAt(lock);
            if (current.pid !== owner.pid || current.token !== owner.token)
                throw new Error('Mutation lock owner changed.');
            const currentDelegate = readRecord(join(slot, 'owner.json'));
            if (currentDelegate.pid !== delegate.pid || currentDelegate.token !== delegate.token)
                throw new Error('Mutation lock delegate changed.');
            unlinkSync(join(slot, 'owner.json'));
            rmdirSync(slot);
            released = true;
        };
    }
    try {
        mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
        if (error.code === 'EEXIST') throw occupied(lock, error);
        throw error;
    }
    const owner = { pid: process.pid, token: randomBytes(32).toString('hex') };
    try {
        writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    } catch (error) {
        rmdirSync(lock);
        throw error;
    }
    let released = false;
    return () => {
        if (released) return;
        const current = ownerAt(lock);
        if (current.pid !== process.pid || current.token !== owner.token)
            throw new Error('Mutation lock owner changed.');
        if (readdirSync(lock).some(entry => !['owner.json', 'child.json'].includes(entry)))
            throw new Error('Mutation lock still contains an active delegate or unexpected files.');
        try {
            unlinkSync(join(lock, 'child.json'));
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        unlinkSync(join(lock, 'owner.json'));
        rmdirSync(lock);
        released = true;
    };
}

export async function withMutationLock(directory, operation, options = {}) {
    const release = acquireMutationLock(directory, options);
    try {
        return await operation();
    } finally {
        release();
    }
}

export async function runMutationCommand(directory, command, args, { name = defaultName } = {}) {
    const release = acquireMutationLock(directory, { name });
    let retainLock = false;
    try {
        const lock = location(directory, name);
        const owner = ownerAt(lock);
        const child = spawn(command, args, {
            stdio: 'inherit',
            env: { ...process.env, [delegationVariable]: JSON.stringify({ lock, token: owner.token }) },
        });
        const completed = new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('close', (code, signal) => {
                if (signal) {
                    // A signalled shell may leave a writing descendant alive.
                    // No successful completion joined that process tree.
                    retainLock = true;
                    console.error(
                        `Child ended with ${signal}; mutation lock retained at ${lock}. Inspect remaining processes before removing it.`
                    );
                }
                resolve(code ?? (signal ? 1 : 0));
            });
        });
        completed.catch(() => {});
        if (child.pid) {
            try {
                writeFileSync(join(lock, 'child.pending'), JSON.stringify({ pid: child.pid }), {
                    flag: 'wx',
                    mode: 0o600,
                });
                renameSync(join(lock, 'child.pending'), join(lock, 'child.json'));
            } catch (error) {
                // The child already exists. Never unlock while it might
                // still be mutating; this lock requires manual inspection.
                retainLock = true;
                throw new Error('Child registration failed; mutation lock retained.', { cause: error });
            }
        }
        return await completed;
    } finally {
        if (!retainLock) release();
    }
}

if (import.meta.main) {
    try {
        const [mode, directory, separator, command, ...args] = process.argv.slice(2);
        if (mode === 'verify' && directory && !separator)
            delegatedOwner(location(directory, defaultName), process.ppid);
        else if (mode === 'run' && directory && separator === '--' && command)
            process.exitCode = await runMutationCommand(directory, command, args);
        else throw new Error('Usage: mutation-lock.mjs verify ROOT | run ROOT -- COMMAND [ARG...]');
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
