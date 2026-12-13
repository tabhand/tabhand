// Pages Chrome keeps every extension off, and what an agent is told about them.
//
// Chrome gives no hint that a page is off limits until a debugger call fails, and then with an error
// that depends on the browser and the step ("Not allowed", "Cannot access a chrome:// URL",
// "Detached while handling command."). An agent that gets the raw error has nothing to act on, so the
// address is checked first, and the error text only decides what the address can't tell. This file is
// plain functions with no Chrome API, so a test can run it without a browser.
//
// Every function takes `where`: { ownId, edge }. ownId is Tabhand's own extension id, whose pages are
// fine, and edge is true in Microsoft Edge, which also keeps extensions off its own add-ons store.

/** Schemes the browser keeps for its own pages, and what each browser calls itself in them. */
const BROWSER_SCHEMES = new Map([
  ['chrome:', 'Chrome'],
  ['chrome-untrusted:', 'Chrome'],
  ['devtools:', 'Chrome'],
  ['edge:', 'Edge'],
  ['brave:', 'Brave'],
  ['dia:', 'Dia'],
]);

/** Extension stores, which Chrome's browsers (and Edge, for its own store) refuse to let extensions script. */
const STORES = [
  { name: 'Chrome Web Store', host: 'chromewebstore.google.com', prefix: '', browser: 'Chrome' },
  { name: 'Chrome Web Store', host: 'chrome.google.com', prefix: '/webstore', browser: 'Chrome' },
  // An ordinary website in every other browser.
  { name: 'Edge Add-ons store', host: 'microsoftedge.microsoft.com', prefix: '/addons', browser: 'Edge', onlyInEdge: true },
];

const ASK = 'Ask the user to do this step themselves.';

/** The address as an agent reads it: scheme and place, without the query or fragment. */
function shown(url) {
  const place = `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  return place.length > 80 ? `${place.slice(0, 77)}...` : place;
}

/**
 * Says what kind of off-limits page an address is, or null if the browser lets extensions in.
 * @param {string | undefined} address
 * @param {{ ownId?: string, edge?: boolean }} [where]
 * @returns {{ kind: 'browser' | 'store' | 'extension', shown: string, browser?: string, store?: string } | null}
 */
export function restrictedPage(address, { ownId, edge = false } = {}) {
  let url;
  try {
    url = new URL(String(address ?? ''));
  } catch {
    return null;
  }
  if (BROWSER_SCHEMES.has(url.protocol)) return { kind: 'browser', shown: shown(url), browser: BROWSER_SCHEMES.get(url.protocol) };
  if (url.protocol === 'chrome-extension:') {
    return url.host === ownId ? null : { kind: 'extension', shown: shown(url) };
  }
  // Stores answer on http too, and send it on to https once the tab has been opened.
  if (url.protocol === 'https:' || url.protocol === 'http:') {
    const host = url.hostname.replace(/\.$/, '');
    const path = url.pathname.toLowerCase();
    const store = STORES.find(
      (entry) => host === entry.host && (edge || !entry.onlyInEdge) && (!entry.prefix || path === entry.prefix || path.startsWith(`${entry.prefix}/`)),
    );
    if (store) return { kind: 'store', shown: shown(url), browser: store.browser, store: store.name };
  }
  return null;
}

/** What an agent is told about a page `restrictedPage` named. */
export function restrictedPageMessage(page) {
  if (page.kind === 'store') return `${page.browser} doesn't let extensions control ${page.store} pages. ${ASK}`;
  if (page.kind === 'extension') {
    return `This tab is another extension's own page (${page.shown}), which the browser never lets Tabhand control. Ask the user to do this step.`;
  }
  return `${page.browser} doesn't let extensions control ${page.shown}. ${ASK}`;
}

/** Errors Chrome gives for a page it keeps every extension off, whatever the address says. */
const BROWSER_REFUSALS = [
  /Cannot access a chrome:\/\/ URL/,
  /Cannot access chrome:\/\/ and edge:\/\/ URLs/,
  /The extensions gallery cannot be scripted/,
  /Navigating to a URL with a privileged scheme is not allowed/,
  /Cannot navigate to a .* page/,
];

/** What Chrome's own errors for a refused or dropped debugger say, as opposed to Tabhand's. */
const FROM_CHROME =
  /Not allowed|Detached while handling command|is not attached|Cannot access|Cannot attach|Cannot navigate|cannot be scripted|privileged scheme|ExtensionsSettings policy|restricted by policy|net::ERR_ABORTED/;

export const errorFromChrome = (errorText) => FROM_CHROME.test(errorText);

/**
 * An agent-facing message for a failed step, or null if nothing here knows better than the error.
 * The tab's address wins: a page on the list is off limits whatever the error said (a step that
 * navigates there fails with "Detached while handling command." or "Not allowed"). The error text
 * is for what the address can't tell: another store or scheme, company policy, or a tab Chrome
 * won't attach to. "Not allowed" and "Cannot attach to this target." are used for many things, so
 * "Not allowed" is only explained by the address, and the other only on an address not on the list.
 * @param {string} errorText
 * @param {string | undefined} address The tab's address when the step failed.
 * @param {{ ownId?: string, edge?: boolean }} [where]
 * @returns {string | null}
 */
export function explainRefusal(errorText, address, where) {
  // Tabhand's own errors (paused, a stuck tab) stay as they are, even on one of these pages.
  if (!errorFromChrome(errorText)) return null;
  const page = restrictedPage(address, where);
  if (page) return restrictedPageMessage(page);
  if (BROWSER_REFUSALS.some((pattern) => pattern.test(errorText))) {
    return `The browser doesn't let extensions control this page. ${ASK}`;
  }
  if (/ExtensionsSettings policy|restricted by policy/.test(errorText)) {
    return "An organization policy blocks extensions on this page. Ask the user to do this step, or to ask their admin to allow Tabhand here.";
  }
  // On an ordinary address this is a security warning page or a tab of another profile.
  if (/Cannot attach to this target\b/.test(errorText)) {
    return "The browser won't let Tabhand attach to this tab; it's usually showing a security warning. Ask the user to check it.";
  }
  return null;
}
