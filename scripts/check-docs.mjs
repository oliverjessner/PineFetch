import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Parser } from 'htmlparser2';
import { marked } from 'marked';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

// Parse Markdown first so reference links, raw HTML and code examples behave as rendered.
function destinations(markdown) {
    const links = [];
    const parser = new Parser({
        onopentag(_tag, attributes) {
            for (const url of [attributes.href, attributes.src]) {
                if (url && !/^(?:[a-z][a-z\d+.-]*:|\/\/|[?#])/i.test(url)) links.push(url);
            }
        },
    });
    parser.end(marked.parse(markdown, { async: false }));
    return links;
}

export function checkDocs(root = projectRoot) {
    // Match Git's exact spelling even on case-insensitive filesystems. Ignore untracked
    // output and filter out tracked files that have been deleted in the working tree.
    const tracked = execFileSync('git', ['ls-files', '--cached', '-z'], { cwd: root, encoding: 'utf8' });
    const files = tracked
        .split('\0')
        .filter(file => file && lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile());
    const docs = files.filter(file => /\.md$/i.test(file));
    if (!docs.length) throw new Error('No tracked Markdown files found.');
    const targets = new Set([...files, '.', './']);
    for (const file of files) {
        for (let dir = posix.dirname(file); !targets.has(dir); dir = posix.dirname(dir)) {
            targets.add(dir);
            targets.add(`${dir}/`);
        }
    }

    const errors = [];
    let checked = 0;
    for (const file of docs) {
        for (const url of destinations(readFileSync(join(root, file), 'utf8'))) {
            checked++;
            let path;
            try {
                path = decodeURIComponent(url.split(/[?#]/, 1)[0]);
            } catch {
                errors.push(`${file}: invalid URL encoding in ${url}`);
                continue;
            }
            const base = path.startsWith('/') ? '.' : posix.dirname(file);
            const target = posix.join(base, path);
            if (!targets.has(target)) errors.push(`${file}: ${url} -> ${target}`);
        }
    }
    if (errors.length)
        throw new Error(
            `${errors.length} invalid local documentation link${errors.length === 1 ? '' : 's'}:\n${errors.join('\n')}`
        );
    return { documents: docs.length, checked };
}

if (import.meta.main) {
    try {
        const { documents, checked } = checkDocs();
        console.log(`[docs] Checked ${checked} local links in ${documents} Markdown files.`);
    } catch (error) {
        console.error(`[docs] ${error.message}`);
        process.exitCode = 1;
    }
}
