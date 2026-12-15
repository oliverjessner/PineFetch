import test from 'node:test';
import assert from 'node:assert/strict';
import de from '../src/de.js';
import { language, setLanguage, t } from '../src/i18n.js';
import { formatFileSize } from '../src/formatters.js';
import { videoInputError } from '../src/url-utils.js';
import { formatCitation } from '../src/transcript-citations.js';
import { createTauriClient } from '../src/tauri-client.js';

test('German messages retain all i18next substitutions', () => {
    const variables = value => (value.match(/{{\w+}}/g) || []).sort();
    for (const [key, translation] of Object.entries(de)) {
        assert(translation.trim(), key);
        assert.deepEqual(variables(translation), variables(key), key);
    }
});

test('Switching languages preserves literal user content and file timing provenance', () => {
    const value = 'Settings <b>& {{second}} $t(History)';
    setLanguage('de');
    try {
        assert.equal(t('Open tag {{value}}', { value }), 'Tag ' + value + ' öffnen');
        assert.equal(formatFileSize(1536), '1,50 KB');
        assert.match(videoInputError('youtube:short', true), /elf Buchstaben/);
        const citation = formatCitation([{ text: value, time: 2000, endTime: 4000 }], { filename: 'Settings.mp4' });
        assert(citation.includes(value));
        assert.match(citation, /Quelle: Settings.mp4/);
        assert.match(citation, /Dateizeit/);
        setLanguage('invalid');
        assert.equal(language(), 'de');
    } finally {
        setLanguage('en');
    }
    assert.equal(t('Open tag {{value}}', { value }), 'Open tag ' + value);
    assert.equal(formatFileSize(1536), '1.50 KB');
});

test('UI language is forwarded to native menus independently of download configuration', async () => {
    const messages = [];
    const api = createTauriClient({ event: { emit: (...args) => messages.push(args) } });
    await api.setMenuLanguage('de');
    await api.setMenuLanguage('en');
    assert.deepEqual(messages, [
        ['app:language', 'de'],
        ['app:language', 'en'],
    ]);
    await createTauriClient().setMenuLanguage('de');
});
