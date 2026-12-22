import { t } from './i18n.js';

// Detail and profile panels are shared. Each tab keeps only its controls and reading state.
export const createHistoryOpenTabs = (els, onSelect) => {
    const root = els.historyOpenTabs;
    const home = { button: root.querySelector('#historyHomeTab'), section: 'history' };
    const strip = root.querySelector('.pinefetch-open-strip');
    const tabs = [home];
    let active = home;
    let sequence = 0;

    // The sidebar chooses the list. Switching documents keeps that choice.
    const updateHome = () => {
        const tags = home.section === 'tags';
        const title = t(tags ? 'Tags' : 'History');
        home.button.title = title;
        home.button.querySelector('span').textContent = title;
        home.button.querySelector('i').className = tags ? 'fa-solid fa-tag' : 'fa-solid fa-clock-rotate-left';
        home.button.setAttribute('aria-controls', tags ? 'tagsView' : 'historyView historySummaryView');
    };
    const reveal = tab => {
        if (!tab.item || root.hidden) return;
        const bounds = tab.item.getBoundingClientRect();
        const view = strip.getBoundingClientRect();
        if (bounds.left < view.left) strip.scrollLeft += bounds.left - view.left;
        else if (bounds.right > view.right) strip.scrollLeft += bounds.right - view.right;
    };
    const mark = tab => {
        active = tab;
        for (const entry of tabs) {
            entry.button.setAttribute('aria-selected', String(entry === active));
            entry.button.tabIndex = entry === active ? 0 : -1;
        }
        els.historyDetailsView.setAttribute(
            'aria-labelledby',
            active.kind === 'detail' ? active.button.id : 'historyDetailsTitle'
        );
        els.historyAccountView.setAttribute(
            'aria-labelledby',
            active.kind === 'account' ? active.button.id : 'historyAccountTitle'
        );
        reveal(active);
    };
    new ResizeObserver(() => reveal(active)).observe(strip);
    const select = (tab, keyboard = false) => {
        if (tab !== active) onSelect(tab, keyboard);
        if (!root.hidden && (keyboard || tab.kind)) active.button.focus({ preventScroll: true });
        reveal(active);
    };
    const remove = (matches, focus = false) => {
        let index = tabs.indexOf(active);
        for (let i = tabs.length - 1; i > 0; i--) {
            if (!matches(tabs[i])) continue;
            tabs[i].item.remove();
            tabs.splice(i, 1);
            if (i < index) index--;
        }
        const next = tabs[index] || tabs.at(-1);
        if (!root.hidden && next !== active) return select(next, true);
        mark(next);
        if (focus) active.button.focus({ preventScroll: true });
    };
    const close = tab => remove(entry => entry === tab, true);
    const label = tab => {
        const title = tab.title || (tab.kind === 'account' ? t('Account') : t('Video Details'));
        tab.text.textContent = title;
        tab.button.title = title;
        tab.close.setAttribute('aria-label', t('Close tab “{{value}}”', { value: title }));
        tab.close.title = t('Close tab');
    };
    const create = (kind, id) => {
        const item = document.createElement('div');
        item.className = 'pinefetch-open-item';
        const button = document.createElement('button');
        button.id = 'historyOpenTab-' + ++sequence;
        button.type = 'button';
        button.className = 'pinefetch-open-tab';
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-keyshortcuts', 'Delete Backspace');
        button.setAttribute('aria-controls', kind === 'account' ? 'historyAccountView' : 'historyDetailsView');
        const icon = document.createElement('i');
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.className = 'oj-truncate';
        button.append(icon, text);
        const dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.className = 'pinefetch-open-close';
        dismiss.tabIndex = -1;
        const cross = document.createElement('i');
        cross.className = 'fa-solid fa-xmark';
        cross.setAttribute('aria-hidden', 'true');
        dismiss.append(cross);
        const tab = {
            kind,
            id,
            item,
            button,
            close: dismiss,
            text,
            describe(title, medium) {
                tab.title = title;
                const mediaIcon = { audio: 'file-audio', transcript: 'file-lines' }[medium] || 'file-video';
                icon.className = kind === 'account' ? 'fa-solid fa-user' : 'fa-solid fa-' + mediaIcon;
                label(tab);
            },
        };
        tab.describe();
        button.addEventListener('click', event => select(tab, !event.detail));
        dismiss.addEventListener('click', () => close(tab));
        item.append(button, dismiss);
        strip.append(item);
        tabs.push(tab);
        return tab;
    };

    home.button.addEventListener('click', event => select(home, !event.detail));
    root.addEventListener('keydown', event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const index = tabs.findIndex(tab => tab.button === event.target);
        if (index === -1) return;
        const keys = {
            ArrowLeft: (index + tabs.length - 1) % tabs.length,
            ArrowRight: (index + 1) % tabs.length,
            Home: 0,
            End: tabs.length - 1,
        };
        if (Object.hasOwn(keys, event.key)) {
            event.preventDefault();
            select(tabs[keys[event.key]], true);
        } else if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
            if (tabs[index].kind) close(tabs[index]);
        }
    });

    return {
        currentFor(section) {
            return home.section === section ? active : null;
        },
        open(kind, id, title, medium) {
            const tab = tabs.find(entry => entry.kind === kind && entry.id === id) || create(kind, id);
            if (title) tab.describe(title, medium);
            active = tab;
            return tab;
        },
        show(section, list) {
            root.hidden = !section;
            if (section && section !== home.section) {
                home.section = section;
                updateHome();
            }
            mark(list ? home : active);
        },
        remove: id => remove(tab => id === undefined || tab.id === id),
        updateLanguage() {
            updateHome();
            tabs.slice(1).forEach(label);
        },
    };
};
