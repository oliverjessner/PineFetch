import { t, setLabel, setAccessibleName } from './i18n.js';
import { formatCitation, formatSimpleCitation } from './transcript-citations.js';

// Intersect the live DOM range with each rendered speech paragraph. Offsets are
// UTF-16 positions in that exact segment, including text nested in search marks.
// Never identify a quote by searching for its words in the full document.
export const citationSelection = (list, rows, selection = window.getSelection()) => {
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!list.contains(range.startContainer) || !list.contains(range.endContainer)) return null;
    const byId = new Map(rows.map(row => [row.id, row]));
    const pieces = [];
    for (const paragraph of list.querySelectorAll('[data-text-id] > .oj-text')) {
        const row = byId.get(paragraph.parentElement.dataset.textId);
        if (!row) continue;
        const bounds = document.createRange();
        bounds.selectNodeContents(paragraph);
        if (bounds.comparePoint(range.startContainer, range.startOffset) > 0) continue;
        if (bounds.comparePoint(range.endContainer, range.endOffset) < 0) continue;
        const clipped = bounds.cloneRange();
        if (paragraph.contains(range.startContainer)) clipped.setStart(range.startContainer, range.startOffset);
        if (paragraph.contains(range.endContainer)) clipped.setEnd(range.endContainer, range.endOffset);
        const prefix = bounds.cloneRange();
        prefix.setEnd(clipped.startContainer, clipped.startOffset);
        const startOffset = prefix.toString().length;
        const endOffset = startOffset + clipped.toString().length;
        if (endOffset > startOffset) pieces.push({ ...row, startOffset, endOffset });
    }
    return pieces.length ? { pieces, range: range.cloneRange() } : null;
};

export const createCitationMenu = ({ list, viewport, getRows, copyCitation, copySelection }) => {
    let context = null;
    let revision = 0;
    let snapshot = null;
    let pointerSelection = null;
    let returnFocus = null;
    const menu = document.createElement('div');
    menu.className = 'oj-menu pinefetch-context-menu pinefetch-citation-menu';
    menu.setAttribute('role', 'menu');
    setAccessibleName(menu, 'Citation actions');
    menu.setAttribute('data-citation-menu', '');
    menu.hidden = true;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'oj-menu-item';
    button.setAttribute('role', 'menuitem');
    button.tabIndex = -1;
    const simpleCopy = document.createElement('button');
    simpleCopy.type = 'button';
    simpleCopy.className = 'oj-menu-item';
    simpleCopy.setAttribute('role', 'menuitem');
    simpleCopy.tabIndex = -1;
    setLabel(simpleCopy, 'Copy as simple citation');
    const normalCopy = document.createElement('button');
    normalCopy.type = 'button';
    normalCopy.className = 'oj-menu-item';
    normalCopy.setAttribute('role', 'menuitem');
    normalCopy.tabIndex = -1;
    setLabel(normalCopy, 'Copy');
    menu.append(button, simpleCopy, normalCopy);
    document.body.append(menu);

    const restoreSelection = range => {
        if (!range || !list.contains(range.startContainer) || !list.contains(range.endContainer)) return;
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
    };
    const close = ({ restoreFocus = false } = {}) => {
        const previous = snapshot;
        menu.hidden = true;
        snapshot = null;
        pointerSelection = null;
        if (restoreFocus && returnFocus?.isConnected) {
            returnFocus.focus({ preventScroll: true });
            restoreSelection(previous?.range);
        }
        returnFocus = null;
    };
    const invalidate = ({ clearSelection = false } = {}) => {
        revision++;
        close();
        if (clearSelection) {
            const selection = window.getSelection();
            if (selection?.rangeCount && list.contains(selection.getRangeAt(0).commonAncestorContainer))
                selection.removeAllRanges();
        }
    };
    const open = (event, keyboard = false) => {
        if (!context) return;
        const selection = pointerSelection || citationSelection(list, getRows());
        const item = event.target.closest('[data-text-id]');
        const row = item && getRows().find(row => row.id === item.dataset.textId);
        // An unstructured document requires a real selection. A blank click
        // must never turn into copying the entire transcript.
        const pieces =
            selection?.pieces || (row?.time != null ? [{ ...row, startOffset: 0, endOffset: row.text.length }] : []);
        if (!pieces.length) return;
        event.preventDefault();
        event.stopPropagation();
        close();
        snapshot = {
            text: formatCitation(pieces, context),
            simpleText: formatSimpleCitation(pieces, context),
            selectedText: selection?.range.toString(),
            range: selection?.range,
            revision,
        };
        if (!snapshot.text) {
            close();
            return;
        }
        returnFocus = viewport.contains(document.activeElement) ? document.activeElement : viewport;
        button.textContent = selection ? t('Copy as citation') : t('Copy segment as citation');
        normalCopy.hidden = !selection;
        menu.hidden = false;
        const rect = keyboard ? selection?.range.getBoundingClientRect() || event.target.getBoundingClientRect() : null;
        const x = keyboard ? rect.left : event.clientX;
        const y = keyboard ? rect.bottom : event.clientY;
        const margin = 12;
        menu.style.left = `${Math.max(margin, Math.min(x, window.innerWidth - menu.offsetWidth - margin))}px`;
        menu.style.top = `${Math.max(margin, Math.min(y, window.innerHeight - menu.offsetHeight - margin))}px`;
        button.focus({ preventScroll: true });
        restoreSelection(snapshot.range);
    };
    // Capture before the browser can change selection or focus on right-click
    // (including the macOS control-click gesture).
    list.addEventListener('pointerdown', event => {
        pointerSelection =
            event.button === 2 || (event.button === 0 && event.ctrlKey) ? citationSelection(list, getRows()) : null;
    });
    list.addEventListener('contextmenu', event => open(event));
    viewport.addEventListener('keydown', event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) open(event, true);
    });
    menu.addEventListener('contextmenu', event => event.preventDefault());
    menu.addEventListener('pointerdown', event => event.preventDefault());
    menu.addEventListener('keydown', event => {
        if (event.key === 'Escape' || event.key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            close({ restoreFocus: true });
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            event.stopPropagation();
            const items = [button, simpleCopy, normalCopy].filter(item => !item.hidden);
            const index = items.indexOf(document.activeElement);
            const next =
                event.key === 'Home'
                    ? items[0]
                    : event.key === 'End'
                      ? items.at(-1)
                      : items[(index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length];
            next.focus({ preventScroll: true });
            restoreSelection(snapshot?.range);
        }
    });
    button.addEventListener('click', () => {
        const pending = snapshot;
        if (!pending || pending.revision !== revision) return;
        close({ restoreFocus: true });
        void copyCitation(pending.text, () => pending.revision === revision);
    });
    simpleCopy.addEventListener('click', () => {
        const pending = snapshot;
        if (!pending?.simpleText || pending.revision !== revision) return;
        close({ restoreFocus: true });
        void copyCitation(pending.simpleText, () => pending.revision === revision);
    });
    normalCopy.addEventListener('click', () => {
        const pending = snapshot;
        if (!pending?.selectedText || pending.revision !== revision) return;
        close({ restoreFocus: true });
        void copySelection(pending.selectedText, () => pending.revision === revision);
    });
    document.addEventListener('pointerdown', event => {
        if (!menu.hidden && !menu.contains(event.target)) close();
    });
    document.addEventListener('contextmenu', event => {
        if (!menu.hidden && !menu.contains(event.target) && !list.contains(event.target)) close();
    });
    document.addEventListener('focusin', event => {
        if (!menu.hidden && !menu.contains(event.target) && !viewport.contains(event.target)) close();
    });
    window.addEventListener('resize', () => close());
    window.addEventListener('blur', () => close());
    return Object.freeze({
        setContext: next => {
            invalidate();
            context = next ? { ...next } : null;
        },
        invalidate,
        isLocked: () => !menu.hidden || Boolean(citationSelection(list, getRows())),
    });
};
