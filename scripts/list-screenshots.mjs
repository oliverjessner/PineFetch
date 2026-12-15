import { readdir } from 'node:fs/promises';
// Navigation tabs and overflow pages are determined by the actual capture.
const directory = 'src/images/mockups';
const files = await readdir(new URL('../' + directory + '/', import.meta.url));
for (const file of files.sort()) if (file.endsWith('.webp')) console.log(file.slice(0, -5), directory + '/' + file);
