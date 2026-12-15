import { createInstance } from './vendor/i18next/index.js';
import de from './de.js';

// English source strings are the keys, including punctuation. Only registered UI
// messages are translated. Media metadata, user text and logs are never scanned.
const i18n = createInstance();
i18n.init({
    lng: 'en',
    fallbackLng: 'en',
    supportedLngs: ['en', 'de'],
    resources: {
        en: { translation: Object.fromEntries(Object.keys(de).map(key => [key, key])) },
        de: { translation: de },
    },
    initAsync: false,
    keySeparator: false,
    nsSeparator: false,
    interpolation: { escapeValue: false, skipOnVariables: true },
    showSupportNotice: false,
});

export const language = () => i18n.language;
export const t = (key, values) => (Object.hasOwn(de, key) ? i18n.t(key, { replace: values || {} }) : key);

// Associate translations with individual text/attribute nodes, so replacing a
// label with a filename or a tag automatically drops the old binding.
const bindings = new WeakMap();
const attributes = ['aria-label', 'title', 'alt', 'placeholder', 'data-oj-tooltip'];
const visit = (root, callback) => {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = root; node; node = walker.nextNode()) {
        if (node.nodeType === 3) callback(node);
        else
            for (const name of attributes) {
                const attr = node.getAttributeNode(name);
                if (attr) callback(attr);
            }
    }
};
export function bindMarkup(root) {
    visit(root, node => {
        const key = node.nodeValue.trim().replace(/\s+/g, ' ');
        if (!Object.hasOwn(de, key)) return;
        const prefix = node.nodeValue.match(/^\s*/)[0];
        const suffix = node.nodeValue.match(/\s*$/)[0];
        const render = () => prefix + t(key) + suffix;
        bindings.set(node, render);
        if (language() !== 'en') node.nodeValue = render();
    });
}

export function setAccessibleName(element, key) {
    element.setAttribute('aria-label', t(key));
    const attr = element.getAttributeNode?.('aria-label');
    if (attr) bindings.set(attr, () => t(key));
}

export function setLabel(element, key, values) {
    element.textContent = t(key, values);
    if (element.firstChild && Object.hasOwn(de, key)) bindings.set(element.firstChild, () => t(key, values));
}

export function setLanguage(next) {
    if (next !== 'en' && next !== 'de') return;
    // Both resource bundles are local and initialized synchronously.
    i18n.changeLanguage(next);
    if (!globalThis.document) return;
    document.documentElement.lang = next;
    visit(document.body, node => {
        const render = bindings.get(node);
        if (render) node.nodeValue = render();
    });
}
