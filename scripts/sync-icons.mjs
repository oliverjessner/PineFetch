import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

// Tauri emits the same representations in arbitrary order. Keep legacy RGB
// images next to their alpha masks so identical builds produce identical ICNS files.
const layout = ['il32', 'l8mk', 'is32', 's8mk', 'ic07', 'ic13', 'ic11', 'ic09', 'ic10', 'ic08', 'ic14', 'ic12'];

export function stableIcns(bytes) {
    if (bytes.length < 8 || bytes.toString('latin1', 0, 4) !== 'icns' || bytes.readUInt32BE(4) !== bytes.length)
        throw new Error('Invalid ICNS header');
    const blocks = [];
    for (let offset = 8; offset < bytes.length;) {
        if (offset + 8 > bytes.length) throw new Error('Truncated ICNS block');
        const length = bytes.readUInt32BE(offset + 4);
        if (length < 8 || offset + length > bytes.length) throw new Error('Invalid ICNS block length');
        const type = bytes.toString('latin1', offset, offset + 4);
        const rank = layout.indexOf(type);
        blocks.push({
            rank: rank < 0 ? layout.length : rank,
            bytes: bytes.subarray(offset, offset + length),
        });
        offset += length;
    }
    blocks.sort((a, b) => a.rank - b.rank || Buffer.compare(a.bytes, b.bytes));
    return Buffer.concat([bytes.subarray(0, 8), ...blocks.map(block => block.bytes)]);
}

const tauri = join(root, 'src-tauri');
const files = ['icon.png', '32x32.png', '128x128.png', '128x128@2x.png', 'icon.icns', 'icon.ico'];

function render(source, output, ...args) {
    execFileSync(
        process.execPath,
        [join(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'icon', source, '--output', output, ...args],
        { cwd: root, stdio: 'pipe' }
    );
}

async function update(target, bytes) {
    try {
        if (bytes.equals(await readFile(target))) return;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    await writeFile(target, bytes);
}

export async function syncIcons(destination = join(tauri, 'icons')) {
    const { build } = JSON.parse(await readFile(join(tauri, 'tauri.conf.json'), 'utf8'));
    const source = join(tauri, build.frontendDist, 'assets/logo.svg');
    const svg = await readFile(source, 'utf8');
    const box = 'viewBox="0 0 1024 1024"';
    if (!svg.includes(box)) throw new Error(`Expected ${box} in ${source}`);

    const stage = await mkdtemp(join(tmpdir(), 'tauri-icons-'));
    try {
        // The full-size SVG serves the web UI. The wider viewBox gives the desktop
        // tile an 81% footprint, with transparent margins on all sides.
        const input = join(stage, 'desktop.svg');
        await writeFile(input, svg.replace(box, 'viewBox="-120 -120 1264 1264"'));
        render(input, stage);
        await mkdir(destination, { recursive: true });
        for (const name of files) {
            const bytes = await readFile(join(stage, name));
            await update(join(destination, name), name === 'icon.icns' ? stableIcns(bytes) : bytes);
        }
    } finally {
        await rm(stage, { recursive: true, force: true });
    }
}

if (import.meta.main) await syncIcons();
