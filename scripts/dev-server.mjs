import http from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncDesignSystem, withDesignSystemAssets } from './sync-design-system.mjs';

await syncDesignSystem();
const root = await realpath(fileURLToPath(new URL('../src/', import.meta.url)));
const host = '127.0.0.1';

const mime = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
};

export const createDevServer = ({ rootDirectory = root } = {}) =>
    http.createServer(async (req, res) => {
        try {
            const urlPath = decodeURIComponent(new URL(req.url ?? '/', `http://${host}`).pathname);
            const safePath = urlPath === '/' ? '/index.html' : urlPath;
            const candidate = resolve(rootDirectory, `.${safePath}`);
            if (!candidate.startsWith(`${rootDirectory}${sep}`)) {
                res.writeHead(404);
                res.end('Not Found');
                return;
            }
            const serve = async () => {
                const filePath = await realpath(candidate);
                if (!filePath.startsWith(`${rootDirectory}${sep}`)) {
                    res.writeHead(404);
                    res.end('Not Found');
                    return;
                }

                const fileStat = await stat(filePath);
                if (!fileStat.isFile()) {
                    res.writeHead(404);
                    res.end('Not Found');
                    return;
                }

                const data = await readFile(filePath);
                const ext = extname(filePath);
                res.writeHead(200, { 'Content-Type': mime[ext] || 'application/octet-stream' });
                res.end(data);
            };
            const assets = resolve(rootDirectory, 'vendor/oli-designsystem');
            if (candidate === assets || candidate.startsWith(`${assets}${sep}`)) {
                await withDesignSystemAssets(serve, { destination: assets });
            } else {
                await serve();
            }
        } catch {
            res.writeHead(404);
            res.end('Not Found');
        }
    });

if (import.meta.main) {
    const port = 1420;
    createDevServer().listen(port, host, () => {
        console.log(`[dev-server] http://${host}:${port}`);
    });
}
