import { setLabel } from './i18n.js';
// Keep technical information available without competing with the saved text.
export const renderContentMetadata = (list, rows) => {
    list.replaceChildren();
    for (const [label, value] of rows) {
        if (value === null || value === undefined || value === '') continue;
        const term = document.createElement('dt');
        setLabel(term, label);
        const description = document.createElement('dd');
        description.textContent = `${value}`;
        list.append(term, description);
    }
    list.hidden = !list.childElementCount;
};
