// Turns Chrome's accessibility tree into a compact outline an agent can read. Elements the agent
// can act on get a ref (e123) that browser_click and browser_type accept. A ref is the element's
// DOM backend node id, so it stays valid until the page navigates or the element is removed.
// Pages also build controls from plain elements (a div with a click handler) that the tree has no
// role for; those the caller found clickable show as "clickable", with a ref too, and so do the
// ones that can be dragged ("draggable"), for browser_drag to name.

const ACTIONABLE = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);
const HAS_VALUE = new Set(['combobox', 'searchbox', 'slider', 'spinbutton', 'textbox']);
// Wrappers that add nothing for the reader: their children are shown in their place.
const TRANSPARENT = new Set(['generic', 'none', 'presentation', 'LineBreak', 'InlineTextBox', 'LabelText', 'Section']);
const STATES = ['checked', 'expanded', 'selected', 'pressed', 'disabled', 'required', 'invalid'];
const MAX_CHARS = 40_000;
const MAX_URL_CHARS = 150;

/** Roles Chrome gives an <iframe>. A frame marked role="presentation" (Stripe's card fields, for
 * one) is IframePresentational, and its document is just as much a frame to read. */
const FRAME_ROLES = new Set(['Iframe', 'iframe', 'IframePresentational']);
export const isFrameRole = (role) => FRAME_ROLES.has(role);

const clean = (text, max = 150) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
};
/** The cleaned accessible name, as an outline shows it and a re-rendered ref is searched for. */
export { clean as cleanName };

/** The text inside a node, for naming a clickable element that has no name of its own. An icon's
 * alt text often repeats the label next to it; that's said once. */
function textInside(node, byId, max = 150) {
  const parts = [];
  let length = 0;
  const visit = (current) => {
    if (!current || length > max) return;
    const role = current.role?.value ?? '';
    if (role === 'StaticText' || ((role === 'image' || role === 'img') && current.name?.value)) {
      const part = clean(current.name?.value);
      if (part && part !== parts.at(-1)) {
        parts.push(part);
        length += part.length + 1;
      }
      return;
    }
    for (const id of current.childIds ?? []) visit(byId.get(id));
  };
  visit(node);
  return clean(parts.join(' '), max);
}

const focusable = (node) => (node.properties ?? []).some((p) => p.name === 'focusable' && p.value?.value === true);

/** The origin of the document a tree was read from, from its root node: a link to the same origin
 * is shown as its path, and a link elsewhere as its whole address. Null when the tree doesn't say. */
function documentOrigin(root) {
  const url = (root?.properties ?? []).find((property) => property.name === 'url')?.value?.value;
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Where a link goes, for the line's end: its path within its own document's site, or the whole
 * address for another site. A javascript: link goes nowhere, so it shows nothing. */
function linkAddress(node, origin) {
  const url = (node.properties ?? []).find((property) => property.name === 'url')?.value?.value;
  if (typeof url !== 'string' || !url) return '';
  let target;
  try {
    target = new URL(url);
  } catch {
    return '';
  }
  if (target.protocol === 'javascript:') return '';
  const shown = origin && target.origin === origin ? `${target.pathname}${target.search}${target.hash}` : target.href;
  return clean(shown, MAX_URL_CHARS);
}

/** clickable, draggable: DOM backend node ids of plain elements the page made clickable, or draggable. */
/**
 * Narrows a rendered outline (GitHub issue #2). find keeps the lines that contain the text, widened
 * to the row, list item or card around them (so a row comes with its other cells and buttons), with
 * what holds it (its ancestors) and what's inside it, up to 40 lines.
 * interactiveOnly keeps what can be acted on (lines with a ref) and the headings, as a flat list.
 */
export function narrowSnapshot(text, { find, interactiveOnly } = {}) {
  const lines = text.split('\n');
  const depthOf = (line) => line.length - line.trimStart().length;
  const needle = find?.toLowerCase();
  // A ref is e123, or f1e123 for an element inside a frame (see renderSnapshot).
  const hasRef = (line) => /\[ref=(?:f\d+)?e\d+\]/.test(line);
  if (interactiveOnly) {
    const kept = lines.filter((line) => (hasRef(line) || /^\s*- heading /.test(line)) && (!needle || line.toLowerCase().includes(needle)));
    return kept.length ? kept.map((line) => line.trimStart()).join('\n') : needle ? `Nothing you can act on matches "${find}".` : 'Nothing on the page can be acted on.';
  }
  const RECORDS = new Set(['row', 'listitem', 'article', 'option', 'treeitem']);
  const roleOf = (line) => /^\s*- ([\w-]+)/.exec(line)?.[1];
  const ancestors = (i) => {
    const found = [];
    let depth = depthOf(lines[i]);
    for (let j = i - 1; j >= 0 && depth > 0; j--) {
      if (depthOf(lines[j]) < depth) {
        found.push(j);
        depth = depthOf(lines[j]);
      }
    }
    return found;
  };
  const keep = new Set();
  lines.forEach((line, i) => {
    if (!line.toLowerCase().includes(needle)) return;
    const above = ancestors(i);
    // The nearest row, list item or card around the match, a few levels up at most.
    const record = above.slice(0, 4).find((j) => RECORDS.has(roleOf(lines[j])));
    const base = record ?? i;
    keep.add(i);
    keep.add(base);
    for (const j of ancestors(base)) keep.add(j);
    const own = depthOf(lines[base]);
    for (let j = base + 1, n = 0; j < lines.length && depthOf(lines[j]) > own && n < 40; j++, n++) keep.add(j);
  });
  return keep.size ? lines.filter((_, i) => keep.has(i)).join('\n') : `Nothing on the page matches "${find}".`;
}

/**
 * The page as an outline, and whether it drew anything at all: a page whose app hasn't rendered yet
 * has no lines to read, which is not the same as a page with nothing to act on.
 *
 * A cross-origin frame is a target of its own, so its content comes from its own accessibility
 * tree. `frames` says which frame each Iframe node is and what to show inside it:
 *   frameIds: Map<sessionKey, Map<backendDOMNodeId, frameId>>,
 *   entries: Map<sessionKey, Map<frameId, entry>>,
 * and each entry is either a frame to read ({ label, nodes, clickable, draggable, sessionKey }) or
 * a note about one that can't be read ({ error, url }). A frame's refs carry its label (f1e123),
 * so an element inside one is never mistaken for an element of the page around it.
 * `refs` says what each ref named, so a page that re-renders an element can be searched for it
 * again: its accessibility role and name, and where it sat among the document's elements with
 * the same role and name.
 * With `links`, each link's line ends with where it goes: its path within its own document's site,
 * or the whole address for another site.
 * @returns {{ outline: string, drawn: boolean, refs: Map<string, { role: string, name: string,
 *   index: number|null, count: number|null, kind?: string, label?: string }> }}
 */
export function renderSnapshot(nodes, { clickable = new Set(), draggable = new Set(), frames = null, links = false } = {}, narrow = {}) {
  const refs = new Map();
  if (!nodes?.length) return { outline: '(empty page)', drawn: false, refs };
  // Narrowed, the whole page is read first (within reason), so a match far down still turns up.
  const narrowing = Boolean(narrow.find || narrow.interactiveOnly);
  const limit = narrowing ? 2_000_000 : MAX_CHARS;
  const frameIds = frames?.frameIds ?? new Map();
  const frameEntries = frames?.entries ?? new Map();
  const lines = [];
  let size = 0;
  let truncated = false;

  const push = (line) => {
    if (truncated) return false;
    if (size + line.length > limit) {
      truncated = true;
      return false;
    }
    lines.push(line);
    size += line.length + 1;
    return true;
  };

  // One document: the page, or the document inside one of its frames. Its own tree and its own
  // clickable elements, at startDepth, with refPrefix in front of every ref.
  const renderDocument = (docNodes, { startDepth = 0, refPrefix = '', session = '', clickable, draggable } = {}) => {
    const byId = new Map(docNodes.map((node) => [node.nodeId, node]));
    // A link to this document's own site shows as its path; one elsewhere as its whole address.
    const root = docNodes.find((node) => !node.parentId) ?? docNodes[0];
    const origin = links ? documentOrigin(root) : null;
    // Whether anything inside a node has a ref of its own: then that's what to click, and a card
    // around it needn't be one more clickable.
    const refInside = new Map();
    const hasRefInside = (node) => {
      if (!refInside.has(node.nodeId)) {
        refInside.set(
          node.nodeId,
          (node.childIds ?? []).some((id) => {
            const child = byId.get(id);
            return child && (ACTIONABLE.has(child.role?.value) || focusable(child) || hasRefInside(child));
          }),
        );
      }
      return refInside.get(node.nodeId);
    };

    // The elements of this document with the same role and name, in tree order: a re-rendered
    // element is looked for among them (see findRefAgain in background.js), so each ref remembers
    // its place and how many there were.
    const alike = new Map();
    for (const node of docNodes) {
      const role = node.role?.value ?? '';
      const name = clean(node.name?.value);
      if (node.ignored || !node.backendDOMNodeId || !role || !name) continue;
      const key = `${role}\u0000${name}`;
      let group = alike.get(key);
      if (!group) alike.set(key, (group = { count: 0, at: new Map() }));
      if (!group.at.has(node.backendDOMNodeId)) group.at.set(node.backendDOMNodeId, group.count++);
    }
    const remember = (ref, node, extra = {}) => {
      const role = node.role?.value ?? '';
      const name = clean(node.name?.value);
      const group = alike.get(`${role}\u0000${name}`);
      refs.set(ref, { role, name, index: group?.at.get(node.backendDOMNodeId) ?? null, count: group?.count ?? null, ...extra });
    };

    // inRef: inside an element that already has a ref, so clicking that one does it.
    const walk = (node, depth, parentName, inRef = false) => {
      if (!node || truncated) return;
      const role = node.role?.value ?? '';
      const name = clean(node.name?.value);
      const children = (node.childIds ?? []).map((id) => byId.get(id));
      const pad = '  '.repeat(depth);

      // A focusable one too: without a name, the outline would pass over it as a mere wrapper.
      const kind = clickable.has(node.backendDOMNodeId) ? 'clickable' : draggable.has(node.backendDOMNodeId) ? 'draggable' : null;
      if (!inRef && kind && !ACTIONABLE.has(role) && role !== 'StaticText' && !hasRefInside(node)) {
        const label = name || textInside(node, byId, 80);
        if (label) {
          const ref = `${refPrefix}e${node.backendDOMNodeId}`;
          if (push(`${pad}- ${kind} "${label}" [ref=${ref}]`)) remember(ref, node, { kind, label });
          for (const child of children) walk(child, depth + 1, label, true);
          return;
        }
      }
      if (node.ignored || role === 'RootWebArea' || (TRANSPARENT.has(role) && !name)) {
        for (const child of children) walk(child, depth, parentName, inRef);
        return;
      }
      if (role === 'StaticText') {
        if (name && !parentName.includes(name)) push(`${pad}- text: ${name}`);
        return;
      }
      if ((role === 'image' || role === 'img') && !name) return;

      const properties = new Map((node.properties ?? []).map((p) => [p.name, p.value?.value]));
      let line = `${pad}- ${role}${name ? ` "${name}"` : ''}`;
      if (properties.has('level')) line += ` [level=${properties.get('level')}]`;
      for (const state of STATES) {
        const value = properties.get(state);
        if (value !== undefined && value !== false && value !== 'false') line += value === true || value === 'true' ? ` [${state}]` : ` [${state}=${value}]`;
      }
      if (HAS_VALUE.has(role) && node.value?.value !== undefined && node.value.value !== '') {
        line += ` value="${clean(node.value.value, 100)}"`;
      }
      const hasRef = Boolean(node.backendDOMNodeId && (ACTIONABLE.has(role) || properties.get('focusable') === true));
      const ref = hasRef ? `${refPrefix}e${node.backendDOMNodeId}` : null;
      if (ref) line += ` [ref=${ref}]`;
      if (links && role === 'link') {
        const address = linkAddress(node, origin);
        if (address) line += ` → ${address}`;
      }
      if (push(line) && ref) remember(ref, node, { label: name });

      // An Iframe node opens the document inside it, when that document is a frame of its own.
      if (isFrameRole(role)) {
        const frameId = frameIds.get(session)?.get(node.backendDOMNodeId);
        const entry = frameId ? frameEntries.get(session)?.get(frameId) : null;
        if (entry) {
          const note = frameNote(entry);
          if (note) {
            push(`${pad}  (${note})`);
          } else {
            const started = lines.length;
            renderDocument(entry.nodes, { startDepth: depth + 1, refPrefix: `f${entry.label}`, session: entry.sessionKey, clickable: entry.clickable, draggable: entry.draggable });
            if (lines.length === started && !truncated) push(`${pad}  (nothing readable in this frame yet${entry.url ? `: ${entry.url}` : ''})`);
          }
          return;
        }
      }
      for (const child of children) walk(child, depth + 1, name, inRef || hasRef);
    };

    walk(root, startDepth, '');
  };

  renderDocument(nodes, { clickable, draggable });
  const more = 'Pass find: "some text" to read just that part, or interactiveOnly: true for only what you can act on.';
  const whole = lines.join('\n');
  if (!whole) return { outline: '(no readable content)', drawn: false, refs };
  if (narrowing) {
    const narrowed = narrowSnapshot(whole, narrow);
    if (narrowed.length <= MAX_CHARS) return { outline: narrowed, drawn: true, refs };
    return { outline: `${narrowed.slice(0, narrowed.lastIndexOf('\n', MAX_CHARS))}\n… (still very long. Narrow it with more specific find text.)`, drawn: true, refs };
  }
  if (truncated) lines.push(`… (snapshot truncated: the page is very long. ${more})`);
  return { outline: lines.join('\n'), drawn: true, refs };
}

/** What an Iframe node says instead of a document it can't show: the reason, and the frame's URL. */
function frameNote(entry) {
  if (!entry.error) return null;
  const url = entry.url ? `: ${entry.url}` : '';
  return `${entry.error}${url}`;
}
