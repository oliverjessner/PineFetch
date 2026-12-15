import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const product = 'PineFetch';
export function nativeCli(args, capture = false) {
    const binary = [
        join(root, 'src-tauri/target/release', name),
        `/Applications/${product}.app/Contents/MacOS/PineFetch`,
    ].find(file => existsSync(file));
    if (!binary) throw new Error('Run npm run build:check or install the macOS app before using the native CLI.');
    const result = spawnSync(binary, args, {
        cwd: root,
        encoding: 'utf8',
        stdio: capture ? 'pipe' : 'inherit',
        timeout: capture ? 15000 : undefined,
    });
    if (result.error) throw result.error;
    if (capture && result.status !== 0) throw new Error('The native CLI could not read statistics.');
    return result;
}
if (import.meta.main) {
    const args = process.argv.slice(2);
    if (!args.length || (args.length === 1 && ['--help', '-h'].includes(args[0])))
        console.log(readFileSync(join(root, 'docs/CLI.md'), 'utf8'));
    else if (args.length === 1 && ['--version', '-V'].includes(args[0])) console.log(version);
    else process.exitCode = nativeCli(args).status ?? 1;
}
