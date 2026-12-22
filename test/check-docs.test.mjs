import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkDocs } from '../scripts/check-docs.mjs';

function fixture(t, files) {
    const root = mkdtempSync(join(tmpdir(), 'pinefetch-docs-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q'], { cwd: root });
    for (const [file, content] of Object.entries(files)) {
        const path = join(root, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
    }
    execFileSync('git', ['add', '--force', '.'], { cwd: root });
    return root;
}

test('checks Markdown, reference images and raw HTML across the Git tree without fetching URLs', t => {
    const root = fixture(t, {
        'README.md': [
            '[Guide](docs/My%20Guide.md?ref=readme#usage)',
            '![Preview][image]',
            '',
            '[image]: img/preview.png',
            '',
            '<a href="docs/"><img src="img/preview.png"></a>',
            '',
            '[Online](https://example.invalid) [CDN](//example.invalid) [Mail](mailto:me@example.invalid) [Here](#usage)',
            '`[example](missing.md)`',
            '',
            '```md',
            '![sample](absent.png)',
            '```',
        ].join('\n'),
        'docs/My Guide.md': '[Home](../README.md)',
        'img/preview.png': '',
        'src-tauri/test-fixtures/README.md': '[Guide](../../docs/My%20Guide.md) [Home](/README.md)',
    });
    assert.deepEqual(checkDocs(root), { documents: 3, checked: 7 });
});

test('only accepts a trailing slash for directories', t => {
    const root = fixture(t, {
        'README.md': '[Folder](docs/) [File](docs/Guide.md/)',
        'docs/Guide.md': '[Root](../)',
    });
    assert.throws(() => checkDocs(root), /1 invalid local documentation link:\nREADME.md: docs\/Guide\.md\//);
});

test('reports every broken link including case differences, untracked files and unstaged deletions', t => {
    const root = fixture(t, {
        'README.md': '[Guide](docs/guide.md) [Draft](draft.md) <img src="old.png">',
        'docs/Guide.md': '[Outside](../../escape.md) [Malformed](bad%FF.md) ![Image](gone.png)',
        'old.png': '',
    });
    writeFileSync(join(root, 'draft.md'), '');
    rmSync(join(root, 'old.png'));
    assert.throws(
        () => checkDocs(root),
        error => {
            assert.match(error.message, /6 invalid local documentation links/);
            for (const url of ['docs/guide.md', 'draft.md', 'old.png', '../../escape.md', 'bad%FF.md', 'gone.png']) {
                assert.ok(error.message.includes(url), url);
            }
            assert.ok(error.message.includes('docs/Guide.md:'));
            return true;
        }
    );
});
