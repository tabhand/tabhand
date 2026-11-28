// A page in an agent's tab that calls window.print() doesn't get Chrome's print window, which
// freezes the tab: the extension makes the PDF itself (Page.printToPDF) and hands it here, and the
// host saves it. Only agent tabs ever reach this.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** How much of the page's title a file name keeps. */
const MAX_NAME = 80;

/** Downloads, or the folder an install names (a test run keeps its files to itself). */
const downloadsDir = () => process.env.TABHAND_DOWNLOADS || path.join(os.homedir(), 'Downloads');

/** The page's title as a file name: no path separators, no control characters, not too long. */
const fileName = (title) =>
  String(title ?? '')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME)
    .replace(/^[.\s]+|[.\s]+$/g, '') || 'page';

/** Saves a PDF and returns its path, adding " (2)", " (3)" rather than overwriting one. */
export function savePdf({ title, data }) {
  const dir = downloadsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = fileName(title);
  const pdf = Buffer.from(String(data ?? ''), 'base64');
  for (let copy = 1; copy <= 100; copy++) {
    const file = path.join(dir, copy === 1 ? `${name}.pdf` : `${name} (${copy}).pdf`);
    try {
      fs.writeFileSync(file, pdf, { flag: 'wx' });
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`There are already 100 PDFs called "${name}" in ${dir}.`);
}
