// The text a browser would paste into a plain field from HTML. Tabhand works it out here, before
// the paste, rather than in the page: a page that requires Trusted Types (Google Docs) refuses to
// parse HTML for it, and the insert must not fail once the page has already been given the event.

import { parse } from 'parse5';

/** Elements a browser starts a new line for when it pastes their text. */
const BLOCKS = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'center', 'dd', 'details', 'dir', 'div',
  'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'header', 'hr', 'legend', 'li', 'main', 'menu', 'nav', 'ol', 'p', 'section', 'summary',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);

/** Elements whose text isn't pasted at all, since a copy only carries what the page shows. */
const UNPASTED = new Set(['head', 'noscript', 'script', 'style', 'template']);

const textIn = (node) => (node.nodeName === '#text' ? node.value : (node.childNodes ?? []).map(textIn).join(''));

/** The body of a parsed document, whether the HTML was a whole document or a fragment. */
function bodyOf(node) {
  if (node.nodeName === 'body') return node;
  for (const child of node.childNodes ?? []) {
    const body = bodyOf(child);
    if (body) return body;
  }
  return null;
}

/**
 * The text of an HTML string: a line per block, whitespace collapsed inside a line, and preformatted
 * text kept as it was written, as pasting the same HTML into a plain field gives.
 */
export function htmlText(html) {
  const lines = [];
  let line = '';
  const endLine = () => {
    line = line.trimEnd();
    if (line) lines.push(line);
    line = '';
  };
  const add = (value) => {
    let text = value.replace(/\s+/g, ' ');
    if (!text) return;
    if (!line || line.endsWith(' ')) text = text.replace(/^ /, '');
    if (!text.trim()) {
      if (line) line += ' ';
      return;
    }
    line += text;
  };
  const walk = (node) => {
    if (node.nodeName === '#text') return add(node.value);
    if (UNPASTED.has(node.nodeName)) return;
    if (node.nodeName === 'br') return endLine();
    if (node.nodeName === 'pre') {
      endLine();
      lines.push(...textIn(node).split('\n'));
      return;
    }
    const block = BLOCKS.has(node.nodeName);
    if (block) endLine();
    for (const child of node.childNodes ?? []) walk(child);
    if (block) endLine();
  };
  const body = bodyOf(parse(html));
  if (body) walk(body);
  endLine();
  return lines.join('\n');
}
