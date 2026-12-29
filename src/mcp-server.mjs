// MCP server an agent launches over stdio. Each server process is one agent session: it gets its
// own background tabs and its own tab group, and cannot see or touch any other tabs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { BridgeClient, OLD_BRIDGE } from './bridge-client.mjs';
import { detectHarness } from './harness.mjs';
import { htmlText } from './html-text.mjs';
import { cursorLook } from './settings.mjs';
import { VERSION } from './version.mjs';
import { compareVersions } from '../extension/versions.js';
import { narrowSnapshot } from '../extension/snapshot.js';

const tabLine = ({ tabId, title, url, profile, printed, left }) =>
  `Tab ${tabId}: ${title || '(untitled)'} — ${url || '(nothing loaded yet)'}${left ? ' (left open by an earlier Tabhand session; you can use or close it)' : ''}${profile ? ` (in ${profile})` : ''}${printed ? `\nThe page asked to print, so Tabhand saved it as a PDF: ${printed}` : ''}`;
const STATES = {
  on: 'on',
  paused: 'paused by the user',
  'not answering': "on, but Chrome isn't answering",
  outdated: "can't take work until Chrome restarts (it runs an older Tabhand helper)",
};
/** One line per Chrome profile, for browser_list_profiles. */
const profileLine = (p) =>
  `- ${p.name ? `"${p.name}"` : 'Unnamed'} (id ${p.id}): ${STATES[p.state] ?? p.state}` +
  (p.version ? `, Tabhand ${p.version}` : '') +
  (p.bridge ? ', runs the bridge' : '') +
  (p.tabs ? `, ${p.tabs === 1 ? 'one of your tabs' : `${p.tabs} of your tabs`}` : '') +
  (p.agentPaused ? ', but the user paused you there: your steps fail until they press Resume next to you in Tabhand\'s panel' : '') +
  (p.chosen && p.state !== 'on'
    ? ". You chose it, so your new tabs can't open until it's back, unless you choose another profile."
    : p.newTabs
      ? `. Your new tabs open here${p.chosen ? ' (you chose it)' : ''}.`
      : '.');
const text = (value) => ({ content: [{ type: 'text', text: value }] });
/** For a page handed back before it finished loading (GitHub issue #1). */
const loadingNote = (result) =>
  result.loading
    ? `\nThe page${result.requested ? ` (${result.requested})` : ''} is still loading. browser_snapshot reads what has arrived so far; take another in a few seconds.`
    : '';
/** Tabhand in Chrome older than this MCP server, which doesn't know a command yet. */
const newerExtension = (what) =>
  `${what} needs Tabhand ${VERSION} in Chrome, and Chrome has an older one. Chrome updates it from the Chrome Web Store on its own within a day; the user can update it now at chrome://extensions (Developer mode, then Update).`;
/** Chrome newer than this MCP server: an npx install from before the extension (GitHub issue #4). */
const newerChrome = (extensionVersion) =>
  `Chrome has Tabhand ${extensionVersion} and this MCP server is ${VERSION}. Ask the user to run npx tabhand@latest update and restart the agent.`;
const navigatedNote = (result) =>
  (result.chose ? `\nChose "${result.chose}" in the dropdown.` : '') +
  (result.notes?.length ? `\n${result.notes.join('\n')}` : '') +
  (result.dialog
    ? `\nThe page opened a ${result.dialog.type} dialog: "${result.dialog.message}". Answer it with browser_handle_dialog before doing anything else in this tab.`
    : '') +
  (result.navigated ? '\nThe page changed. Take a new snapshot before using refs.' : '') +
  (result.opened?.length
    ? `\nThis opened ${result.opened.length === 1 ? 'a new tab' : 'new tabs'} in your session:\n${result.opened.map(tabLine).join('\n')}`
    : '');

// Shown to the agent in every session (harnesses add server instructions to their prompts), so it
// knows when to reach for the user's browser and how the tools fit together.
const INSTRUCTIONS = `Tabhand gives you the user's own Chrome, signed in to their accounts, in background tabs that never interrupt them.

Use it whenever a task needs a real browser: pages behind a login (email, dashboards, admin panels), web apps without an API, or checking how a site looks and behaves. Prefer it over fetching URLs when a page needs the user's session or runs on JavaScript.

How it works:
- browser_open_tab opens a tab in your own tab group; you can only reach tabs you opened and tabs those pages open.
- browser_snapshot reads the page and labels what you can act on with refs like e12; browser_click, browser_type, browser_hover and browser_drag take those refs. A ref only works on the page it came from, so take a new snapshot after the page changes. On long pages, pass find to read just the part you need, or interactiveOnly for only what you can act on. If something has no ref, browser_click, browser_hover and browser_drag can take its text.
- Cross-origin iframes (payment forms, share sheets, pickers, embedded editors) show their content under the Iframe node, with refs like f1e12 that the tools take as usual.
- Controls that only show on hover: browser_hover them, and the snapshot it returns shows them. To reorder, browser_drag one onto another.
- Prefer snapshots for reading; use browser_screenshot for visuals. On canvas apps (Figma, maps), click, drag or zoom by x/y.
- If a page may show stale data (changed elsewhere), browser_reload it.
- Close your tabs with browser_close_tab when you're done.
- The user may have Tabhand in several Chrome profiles (work and personal), each signed in differently. When they mention one, or a tool says Tabhand is paused, call browser_list_profiles, then pass the profile to browser_open_tab. If unclear, ask.

You act as the user, with their accounts: ask before sending messages, posting, buying, deleting or changing settings. If a tool says Chrome isn't connected, ask the user to open Chrome and make sure the Tabhand extension is turned on.`;

// Files travel to the extension in pieces, since messages to an extension are capped at 1 MB.
const UPLOAD_PIECE = 512 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MIME_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', zip: 'application/zip', json: 'application/json', txt: 'text/plain', csv: 'text/csv',
  md: 'text/markdown', html: 'text/html', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg',
};
const mimeType = (file) => MIME_TYPES[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';

export async function runMcpServer({ label, theme } = {}) {
  const server = new McpServer({ name: 'tabhand', version: VERSION }, { instructions: INSTRUCTIONS });
  let bridge = null;
  // Connect on first use, once the client has introduced itself.
  const bridgeFor = () => {
    if (!bridge) {
      const harness = detectHarness({ clientInfo: server.server.getClientVersion(), label, theme });
      // Who this agent is, so a restarted MCP server gets its tabs back: the conversation, where the
      // app says (Claude Code does, and keeps it when it resumes one in a new process), or else the
      // app process and folder.
      const conversation = process.env.CLAUDE_CODE_SESSION_ID;
      // The name and color set with `tabhand cursor`, for this agent's cursor and tab group.
      const look = cursorLook() ?? undefined;
      bridge = new BridgeClient({ sessionId: crypto.randomUUID(), ...harness, look, conversation, parent: process.ppid, cwd: process.cwd() });
    }
    return bridge;
  };
  const call = (cmd, params) => bridgeFor().request(cmd, params);
  /**
   * A file's bytes for an upload or a paste, refusing one over the cap before reading it. A missing
   * file is the mistake agents make most here, so it says where it looked.
   */
  const readFile = (full, capBytes) => {
    let size;
    try {
      size = fs.statSync(full).size;
    } catch (error) {
      throw new Error(error.code === 'ENOENT' ? `No file at ${full}.` : `Couldn't read ${full}: ${error.message}`);
    }
    if (size > capBytes) throw new Error(`That's more than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB of files.`);
    try {
      return fs.readFileSync(full);
    } catch (error) {
      throw new Error(`Couldn't read ${full}: ${error.message}`);
    }
  };
  /** Sends a file's bytes to the extension in pieces: messages to an extension are capped at 1 MB. */
  const sendFile = async (uploadId, index, data, forTab) => {
    const base64 = data.toString('base64');
    for (let at = 0; at < base64.length; at += UPLOAD_PIECE) {
      await call('upload_part', { uploadId, file: index, data: base64.slice(at, at + UPLOAD_PIECE), forTab });
    }
  };
  /** Profiles need a bridge from 0.9 on; an older one would open the tab wherever it likes. */
  const needProfiles = async () => {
    await bridgeFor().connect();
    if (!bridge.knowsProfiles) throw new Error(OLD_BRIDGE);
  };

  /** The warning about Chrome's Tabhand being newer, once the bridge has said which it is. */
  const drift = () => (bridge?.extensionVersion && compareVersions(bridge.extensionVersion, VERSION) > 0 ? newerChrome(bridge.extensionVersion) : null);
  /** Whether the agent has heard about the versions already: the first result says it once. */
  let saidDrift = false;
  /** Puts the versions first in the session's first result, where the agent can't miss it. */
  const withDrift = (result) => {
    const warning = saidDrift ? null : drift();
    const at = warning && Array.isArray(result?.content) ? result.content.findIndex((item) => item?.type === 'text') : -1;
    if (at < 0) return result;
    saidDrift = true;
    const content = [...result.content];
    content[at] = { ...content[at], text: `${warning}\n${content[at].text}` };
    return { ...result, content };
  };

  const tool = (name, description, inputSchema, run, annotations = {}) =>
    server.registerTool(name, { description, inputSchema, annotations: { openWorldHint: true, ...annotations } }, async (args) => {
      try {
        return withDrift(await run(args));
      } catch (error) {
        return withDrift({ isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] });
      }
    });

  const tabId = z.number().int().describe('Tab id from browser_open_tab or browser_list_tabs.');

  tool(
    'browser_open_tab',
    "Open a new tab in the user's own Chrome, with their logins, and optionally load a URL. The tab opens in the background inside this session's tab group: Chrome is not brought to the front and the user's tabs are untouched, so they can keep working. Returns the tabId the other browser tools need.",
    {
      url: z.string().optional().describe('Page to load, e.g. https://example.com. Omit for a blank tab.'),
      profile: z
        .string()
        .optional()
        .describe('Chrome profile to open the tab in, by its name or id from browser_list_profiles. Only needed when the user has Tabhand in several profiles. Your later tabs open there too.'),
    },
    async ({ url, profile }) => {
      const wanted = profile?.trim();
      if (!wanted) {
        const result = await call('open_tab', { url });
        return text(tabLine(result) + loadingNote(result));
      }
      await needProfiles();
      // The choice is told to the bridge again whenever this reconnects, so it holds if the bridge
      // moves to another profile: by the profile's id once known, since names can change.
      const before = bridge.profile;
      bridge.profile = wanted;
      try {
        const result = await call('open_tab', { url, profile: wanted });
        if (result.profileId) bridge.profile = result.profileId;
        return text(tabLine(result) + loadingNote(result));
      } catch (error) {
        // Nothing was chosen if no profile matched. (One that's paused is still chosen.)
        if (/^(No Chrome profile|More than one Chrome profile)/.test(error.message)) bridge.profile = before;
        throw error;
      }
    },
  );

  tool(
    'browser_list_profiles',
    "List the Chrome profiles that have Tabhand (for example work and personal, each signed in to different accounts): each one's name, whether Tabhand is on or paused there, and which one your new tabs open in.",
    {},
    async () => {
      await needProfiles();
      const { profiles, chosenMissing } = await call('profiles', {});
      const lines = profiles.map(profileLine);
      if (chosenMissing) lines.push(`You chose ${chosenMissing}, which isn't connected now: its Chrome window may be closed.`);
      if (profiles.length > 1 && profiles.some((p) => !p.name && p.state !== 'outdated')) {
        lines.push('The user can name a profile: click the Tabhand icon in that profile\'s Chrome toolbar, then the name at the top of the panel.');
      }
      if (profiles.length > 1) lines.push('To choose one, pass its name or id as profile to browser_open_tab.');
      const heading = profiles.length === 1 ? 'Tabhand is in one Chrome profile:' : `Tabhand is in ${profiles.length} Chrome profiles:`;
      // Every list says it, the first result of the session included (see withDrift).
      const warning = drift();
      if (warning) saidDrift = true;
      return text(`${warning ? `${warning}\n` : ''}${heading}\n${lines.join('\n')}`);
    },
    { readOnlyHint: true },
  );

  tool(
    'browser_navigate',
    'Load a URL in one of this session\'s tabs and wait for it to finish loading (15 seconds at most: a slower page is handed back still loading).',
    { tabId, url: z.string().describe('Page to load.') },
    async (args) => {
      const result = await call('navigate', args);
      return text(tabLine(result) + navigatedNote(result) + loadingNote(result));
    },
  );

  tool(
    'browser_reload',
    "Reload one of this session's tabs, to get fresh data after something changed elsewhere (through an API, a database or another session). ignoreCache skips the browser's cache, like a hard reload.",
    { tabId, ignoreCache: z.boolean().optional().describe('Skip the browser cache, like a hard reload (Shift+Reload).') },
    async (args) => {
      try {
        const result = await call('reload', args);
        return text(tabLine(result) + loadingNote(result));
      } catch (error) {
        if (/Unknown command/.test(error.message)) throw new Error(newerExtension('browser_reload'));
        throw error;
      }
    },
  );

  tool(
    'browser_snapshot',
    'Read the page as an accessibility outline (headings, text, links, buttons, fields), including inside cross-origin iframes. Elements you can act on carry a ref like e123, or f1e123 inside a frame, for browser_click and browser_type; plain elements the page made clickable show as "clickable". A ref only works on the page it came from, so take a new snapshot after the page changes. On long pages (dashboards, admin lists), pass find or interactiveOnly to read less.',
    {
      tabId,
      find: z
        .string()
        .optional()
        .describe('Only the parts of the page that contain this text (any case), with what they sit in and what they hold, like a table row with its cells and buttons.'),
      interactiveOnly: z.boolean().optional().describe('Only what you can act on (links, buttons, fields and anything else with a ref), plus the headings, as a flat list.'),
      links: z
        .boolean()
        .optional()
        .describe('Also show where each link goes: after its line, its path within this site, or its whole address for another site. Off by default, since it makes the outline longer.'),
    },
    async (args) => {
      const result = await call('snapshot', args);
      let outline = result.snapshot;
      // An older Tabhand in Chrome sends the whole page, cut at its limit: narrow what came.
      if ((args.find?.trim() || args.interactiveOnly) && !result.narrowed) outline = narrowSnapshot(outline, { find: args.find?.trim(), interactiveOnly: args.interactiveOnly });
      // A Tabhand in Chrome from before link addresses ignores the option: the result says so,
      // rather than leaving the agent to wonder where the addresses went.
      const linksNote = args.links && !result.links ? `\n\n${newerExtension('Showing link addresses')}` : '';
      return text(`${tabLine(result)}\n\n${outline}${linksNote}`);
    },
    { readOnlyHint: true },
  );

  tool(
    'browser_click',
    'Click an element by its ref from browser_snapshot, or else by the text it shows. Or click a point: pass x and y from a browser_screenshot, for a canvas app (FigJam, a map) that has no outline. Left click by default: pass button "right" for a context menu, or double for a double-click. Waits for any page load the click starts. Links and popups that open a new tab stay in the background, join this session, and are listed in the result. Clicking an option of a dropdown chooses it.',
    {
      tabId,
      ref: z.string().optional().describe('Element ref from browser_snapshot, e.g. e123.'),
      text: z
        .string()
        .optional()
        .describe("Instead of a ref: the visible text of the element to click, for something the snapshot gives no ref but you can see in a screenshot."),
      x: z.number().optional().describe('Instead of a ref or text: the point to click, x in viewport pixels from browser_screenshot.'),
      y: z.number().optional().describe('Instead of a ref or text: the point to click, y in viewport pixels from browser_screenshot.'),
      button: z.enum(['left', 'right']).optional().describe('Mouse button, left by default. Right opens the context menu.'),
      double: z.boolean().optional().describe('Click twice, so the page gets a double-click.'),
    },
    async (args) => {
      if (args.x === undefined && args.y === undefined && !args.ref && !args.text) throw new Error('Give the ref of the element to click, from browser_snapshot, its text, or x and y.');
      const result = await call('click', args);
      return text(tabLine(result) + navigatedNote(result));
    },
  );

  tool(
    'browser_hover',
    "Move the pointer over an element and leave it there, to reveal controls that only show on hover (a delete button on an image, a menu that opens under the pointer). Pass its ref from browser_snapshot, or else the text it shows, or the point as x and y. Waits a moment for what the hover brings up, then returns a fresh snapshot, so what appeared has refs you can click. If a card or menu is still loading, take another browser_snapshot.",
    {
      tabId,
      ref: z.string().optional().describe('Element ref from browser_snapshot, e.g. e123.'),
      text: z.string().optional().describe('Instead of a ref: the visible text of the element to hover.'),
      x: z.number().optional().describe('Instead of a ref or text: the point to hover, x in viewport pixels from browser_screenshot.'),
      y: z.number().optional().describe('Instead of a ref or text: the point to hover, y in viewport pixels from browser_screenshot.'),
    },
    async (args) => {
      if (args.x === undefined && args.y === undefined && !args.ref && !args.text) throw new Error('Give the ref of the element to hover, from browser_snapshot, its text, or x and y.');
      const result = await call('hover', args);
      return text(`${tabLine(result)}${navigatedNote(result)}\n\n${result.snapshot}`);
    },
  );

  tool(
    'browser_drag',
    "Drag one element onto another: press on the first, move to the second in small steps, and let go. For reordering lists and boards, moving cards between columns, and the like. Works with the browser's own drag and drop and with pages that follow the mouse themselves, and scrolls while holding the item if the drop target is out of sight. Name each end by its ref from browser_snapshot, or else by the text it shows, or by a point: x and y for the start, toX and toY for the drop. Says what moved where when the page shows it; take a new snapshot to check the result.",
    {
      tabId,
      fromRef: z.string().optional().describe('Ref of the element to drag, from browser_snapshot, e.g. e123.'),
      fromText: z.string().optional().describe('Instead of fromRef: the visible text of the element to drag.'),
      x: z.number().optional().describe("Instead of fromRef or fromText: the point to start the drag, x in viewport pixels from browser_screenshot."),
      y: z.number().optional().describe("Instead of fromRef or fromText: the point to start the drag, y in viewport pixels from browser_screenshot."),
      toRef: z.string().optional().describe('Ref of the element to drop it on, from browser_snapshot.'),
      toText: z.string().optional().describe('Instead of toRef: the visible text of the element to drop it on.'),
      toX: z.number().optional().describe('Instead of toRef or toText: the point to drop on, x in viewport pixels from browser_screenshot.'),
      toY: z.number().optional().describe('Instead of toRef or toText: the point to drop on, y in viewport pixels from browser_screenshot.'),
    },
    async (args) => {
      if (args.x === undefined && args.y === undefined && !args.fromRef && !args.fromText) throw new Error('Give the ref of the element to drag, from browser_snapshot, its text, or x and y.');
      if (args.toX === undefined && args.toY === undefined && !args.toRef && !args.toText) throw new Error('Give the ref of the element to drop it on, from browser_snapshot, its text, or toX and toY.');
      const result = await call('drag', args);
      return text(`${result.dragged}\n${tabLine(result)}${navigatedNote(result)}`);
    },
  );

  tool(
    'browser_type',
    'Type text into a field. Pass the field\'s ref to focus it first; omit ref to type into whatever already has focus. Set clear to replace the existing text and submit to press Enter afterwards. Given a dropdown\'s ref, chooses the option with that text.',
    {
      tabId,
      ref: z.string().optional().describe('Field ref from browser_snapshot, e.g. e123.'),
      text: z.string().describe('Text to type.'),
      clear: z.boolean().optional().describe('Replace the field\'s current text.'),
      submit: z.boolean().optional().describe('Press Enter after typing.'),
    },
    async (args) => {
      const result = await call('type', args);
      return text(tabLine(result) + navigatedNote(result));
    },
  );

  tool(
    'browser_paste',
    'Paste into a field or rich editor as Cmd+V would, so apps that handle paste themselves (Slack, Notion, Google Docs, Figma) get text, HTML and images or files from this computer. Pass text, html and/or file. The target is the element that has focus, or pass a field\'s ref to focus it first. The page\'s own paste handler sees the paste; when it doesn\'t handle it, Tabhand inserts the content into the field.',
    {
      tabId,
      ref: z.string().optional().describe('Field or editor ref from browser_snapshot to paste into. Omit to paste where the focus already is.'),
      text: z.string().optional().describe('Plain text to paste.'),
      html: z.string().optional().describe('HTML to paste, which rich editors keep formatted.'),
      file: z.string().optional().describe('An image or any file from this computer to paste: an absolute path, or relative to the directory you run in.'),
    },
    async ({ tabId, ref, text: plain, html, file }) => {
      if (plain === undefined && html === undefined && !file?.trim()) throw new Error('Give text, html or a file to paste.');
      const uploadId = file?.trim() ? crypto.randomUUID() : null;
      let pasted = null;
      if (uploadId) {
        const full = path.resolve(file);
        await sendFile(uploadId, 0, readFile(full, MAX_UPLOAD_BYTES), tabId);
        pasted = { name: path.basename(full), type: mimeType(full) };
      }
      // What a page would paste into a plain field from HTML. Worked out here, since a page that
      // requires Trusted Types won't parse HTML for Tabhand.
      const fallback = plain === undefined && html !== undefined ? htmlText(html) : undefined;
      const result = await call('paste', {
        tabId,
        ref,
        text: plain,
        html,
        ...(fallback !== undefined ? { plain: fallback } : {}),
        uploadId,
        ...(pasted ? { file: pasted } : {}),
      });
      const content = [plain !== undefined ? 'text' : null, html !== undefined ? 'HTML' : null, pasted?.name].filter(Boolean).join(', ');
      const how = result.handled
        ? 'The page handled the paste itself.'
        : result.inserted === 'html'
          ? "Tabhand inserted the HTML, since the page didn't handle the paste."
          : result.inserted === 'text'
            ? "Tabhand inserted the text, since the page didn't handle the paste."
            : result.inserted === 'image'
              ? "Tabhand inserted the image, since the page didn't handle the paste."
              : "The page didn't handle the paste, and the field can't take it, so nothing was inserted.";
      const held = result.field === undefined ? '' : `\nThe field now reads "${result.field}".`;
      return text(`Pasted ${content}.\n${tabLine(result)}${navigatedNote(result)}\n${how}${held}`);
    },
  );

  tool(
    'browser_press_key',
    'Press a key in the page: Enter, Tab, Escape, Backspace, Delete, Insert, Home, End, PageUp, PageDown, an arrow, Space, F1 to F12, Shift, Control, Alt, Meta, a letter, a digit, or punctuation such as = , . / ; \' [ ] \\ - `, alone or combined with +, as in Shift+Tab or Meta+=.',
    { tabId, key: z.string().describe('Key or combination, e.g. Enter or Shift+Tab.') },
    async (args) => {
      const result = await call('press_key', args);
      return text(tabLine(result) + navigatedNote(result));
    },
  );

  tool(
    'browser_handle_dialog',
    'Answer a confirm or prompt dialog the page opened: accept it (OK) or dismiss it (Cancel). The page waits until it is answered. Alerts are closed for you. Ask the user first if accepting would send, buy, delete or change something.',
    {
      tabId,
      accept: z.boolean().describe('true for OK, false for Cancel.'),
      text: z.string().optional().describe('What to enter, for a prompt dialog.'),
    },
    async (args) => {
      const result = await call('handle_dialog', args);
      return text(`${args.accept ? 'Accepted' : 'Dismissed'} the dialog.\n${tabLine(result)}${navigatedNote(result)}`);
    },
  );

  tool(
    'browser_scroll',
    'Scroll the page up or down, e.g. to load more content or bring something into view for a screenshot. With zoom "in" or "out", turns the wheel with Control at x and y, as a trackpad pinch does, which zooms a canvas app (FigJam, Figma, Miro, a map) around that point. Chrome\'s own page zoom is not changed.',
    {
      tabId,
      direction: z.enum(['up', 'down']).optional().describe('Defaults to down.'),
      amount: z.number().optional().describe('Pixels to scroll. Defaults to 600.'),
      zoom: z.enum(['in', 'out']).optional().describe('Instead of scrolling: zoom the page around x and y. For canvas apps.'),
      x: z.number().optional().describe('For zoom: the point to zoom around, x in viewport pixels from browser_screenshot. Defaults to the centre.'),
      y: z.number().optional().describe('For zoom: the point to zoom around, y in viewport pixels from browser_screenshot. Defaults to the centre.'),
    },
    async (args) => {
      const result = await call('scroll', args);
      if (result.zoom) return text(`${tabLine(result)}\nZoomed ${result.zoom} around (${result.at.x}, ${result.at.y}).`);
      return text(`${tabLine(result)}\nScroll position ${result.scroll?.y ?? '?'} of ${result.scroll?.max ?? '?'} px.`);
    },
  );

  tool(
    'browser_screenshot',
    'Take a screenshot of one of this session\'s tabs, even though it is in the background. Prefer browser_snapshot for reading text; use screenshots to check layout and visuals, and for a canvas app (FigJam, a map) to find the x and y that browser_click, browser_hover, browser_drag and browser_scroll take.',
    { tabId, fullPage: z.boolean().optional().describe('Capture the whole page instead of the visible area (capped at 8000 px tall).') },
    async (args) => {
      const result = await call('screenshot', args);
      const where = args.fullPage
        ? 'This is the whole page, so points in it are page coordinates, not the viewport x/y that browser_click, browser_hover, browser_drag and browser_scroll take.'
        : result.viewport
          ? `${result.width}×${result.height} px; x/y in this image are what browser_click, browser_hover, browser_drag and browser_scroll take.`
          : newerExtension('A screenshot whose x and y match the click tools');
      return { content: [{ type: 'image', data: result.data, mimeType: result.mimeType }, { type: 'text', text: `${tabLine(result)}\n${where}` }] };
    },
    { readOnlyHint: true },
  );

  tool(
    'browser_list_tabs',
    "List the tabs this session has open, including tabs an earlier Tabhand session opened and left behind (for example a sign-in page or a half-written post): those are marked, and you can use or close them. Tabs of sessions still at work and the user's own tabs and tab groups are never shown.",
    {},
    async () => {
      const { tabs, notes = [] } = await call('list_tabs', {});
      return text([tabs.length ? tabs.map(tabLine).join('\n') : 'No open tabs in this session.', ...notes].join('\n'));
    },
    { readOnlyHint: true },
  );

  tool(
    'browser_upload_file',
    'Attach files from this computer to the page, as if the user picked them. Pass the ref of a file field, or of the button that opens a file picker (no system dialog appears). If the button opens no picker, the page’s own file field is used, when it has exactly one.',
    {
      tabId,
      ref: z.string().describe('Ref of the file field, or of the button that opens the file picker.'),
      paths: z.array(z.string()).min(1).describe('Files to attach: absolute paths, or relative to the directory you run in.'),
    },
    async ({ tabId, ref, paths }) => {
      const uploadId = crypto.randomUUID();
      const files = [];
      let total = 0;
      for (const [index, file] of paths.entries()) {
        const full = path.resolve(file);
        const data = readFile(full, MAX_UPLOAD_BYTES - total);
        total += data.length;
        await sendFile(uploadId, index, data, tabId);
        files.push({ name: path.basename(full), type: mimeType(full) });
      }
      const result = await call('upload_files', { tabId, ref, uploadId, files });
      return text(`Attached ${files.map((file) => file.name).join(', ')}.${navigatedNote(result)}`);
    },
  );

  tool(
    'browser_close_tab',
    'Close one of this session\'s tabs when you are done with it.',
    { tabId },
    async (args) => {
      await call('close_tab', args);
      return text(`Closed tab ${args.tabId}.`);
    },
    { destructiveHint: true },
  );

  const transport = new StdioServerTransport();
  transport.onclose = () => bridge?.close();
  await server.connect(transport);
}
