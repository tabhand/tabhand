// TAB-15: which pages Chrome keeps every extension off, and what an agent is told about them.
// Plain functions, so no browser: the address decides, and the error text only decides what the
// address can't tell (see extension/restricted-pages.js).
//
//   node test/restricted-pages.mjs

import { explainRefusal, restrictedPage, restrictedPageMessage } from '../extension/restricted-pages.js';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

const OWN = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const WHERE = { ownId: OWN };
const kindOf = (address, where = WHERE) => restrictedPage(address, where)?.kind ?? null;

// The browser's own pages, in every browser Tabhand runs in.
for (const address of [
  'chrome://settings',
  'chrome://settings/passwords',
  'chrome://extensions/',
  'chrome://newtab/',
  'edge://settings',
  'brave://settings',
  'dia://settings',
  'chrome-untrusted://terminal',
  'devtools://devtools/bundled/inspector.html',
]) {
  check(`${address} is a browser page`, kindOf(address) === 'browser', kindOf(address));
}

// Extension stores.
for (const address of [
  'https://chromewebstore.google.com/',
  'https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei',
  'https://chrome.google.com/webstore',
  'https://chrome.google.com/webstore/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei',
  'https://chrome.google.com/webstore/category/extensions',
  'http://chromewebstore.google.com/',
  'https://chromewebstore.google.com./detail/x/y',
]) {
  check(`${address} is an extension store`, kindOf(address) === 'store', kindOf(address));
}

// Edge's own store is only off limits in Edge: to every other browser it is a website.
const EDGE_STORE = 'https://microsoftedge.microsoft.com/addons/detail/tabhand/abc';
check('Edge Add-ons is off limits in Edge', kindOf(EDGE_STORE, { ownId: OWN, edge: true }) === 'store');
check('Edge Add-ons is an ordinary website in Chrome, Brave and Dia', kindOf(EDGE_STORE) === null, kindOf(EDGE_STORE));
check('the Chrome Web Store is off limits in Edge too', kindOf('https://chromewebstore.google.com/', { ownId: OWN, edge: true }) === 'store');

// Other extensions' pages are off limits; Tabhand's own are not.
check("another extension's page is off limits", kindOf(`chrome-extension://${OTHER}/popup.html`) === 'extension');
check("Tabhand's own page is not", kindOf(`chrome-extension://${OWN}/panel.html`) === null);

// Pages Chrome lets extensions into, including ones near the lists above.
for (const address of [
  'https://example.com/',
  'http://127.0.0.1:3000/',
  'https://chrome.google.com/',
  'https://chrome.google.com/webstorefront',
  'https://microsoftedge.microsoft.com/',
  'https://notchromewebstore.google.com/',
  'https://example.com/?next=chrome://settings',
  'https://example.com/chromewebstore.google.com',
  'about:blank',
  'chrome-error://chromewebdata/',
  'view-source:https://example.com/',
  'data:text/html,hello',
  'file:///tmp/a.html',
  '',
  undefined,
  'not a url',
]) {
  check(`${JSON.stringify(address)} is not off limits`, kindOf(address) === null, kindOf(address));
}

// What the agent reads: names the page, says it is the browser's rule, and ends by asking the user.
const messageFor = (address, where = WHERE) => restrictedPageMessage(restrictedPage(address, where));
check(
  'a browser page names the page and asks the user',
  messageFor('chrome://settings') === "Chrome doesn't let extensions control chrome://settings. Ask the user to do this step themselves.",
  messageFor('chrome://settings'),
);
check('the query and fragment are left out of the address', messageFor('chrome://settings/search?q=secret#x') === "Chrome doesn't let extensions control chrome://settings/search. Ask the user to do this step themselves.", messageFor('chrome://settings/search?q=secret#x'));
check(
  'the Web Store gets its own message',
  messageFor('https://chromewebstore.google.com/detail/x/y') === "Chrome doesn't let extensions control Chrome Web Store pages. Ask the user to do this step themselves.",
  messageFor('https://chromewebstore.google.com/detail/x/y'),
);
check('Edge Add-ons is named as itself, by Edge', messageFor(EDGE_STORE, { ownId: OWN, edge: true }) === "Edge doesn't let extensions control Edge Add-ons store pages. Ask the user to do this step themselves.", messageFor(EDGE_STORE, { ownId: OWN, edge: true }));
check('each browser is named for its own pages', messageFor('edge://settings').startsWith("Edge doesn't") && messageFor('brave://settings').startsWith("Brave doesn't") && messageFor('dia://settings').startsWith("Dia doesn't"));
check("another extension's page says it is another extension's", /another extension's own page/.test(messageFor(`chrome-extension://${OTHER}/a.html`)), messageFor(`chrome-extension://${OTHER}/a.html`));
check('a long address is cut short', messageFor(`chrome://settings/${'a'.repeat(300)}`).length < 200);

// The address wins, whatever the error said. The first error is often not the real one: a tab that
// navigates to chrome://settings gets there, and the step fails with "Detached while handling command."
const explain = (text, address) => explainRefusal(text, address, WHERE);
for (const text of [
  'Detached while handling command.',
  '{"code":-32000,"message":"Not allowed"}',
  'Not allowed',
  'Cannot access a chrome:// URL',
  'Cannot access chrome:// and edge:// URLs',
  'The extensions gallery cannot be scripted.',
  'Navigating to a URL with a privileged scheme is not allowed',
  'Debugger is not attached to the tab with id: 7.',
]) {
  check(`"${text}" on chrome://settings reads as a browser page`, /doesn't let extensions control chrome:\/\/settings/.test(explain(text, 'chrome://settings') ?? ''), explain(text, 'chrome://settings'));
}
check('a JSON-wrapped "Cannot attach to this target." is still explained', /security warning/.test(explain('{"code":-32000,"message":"Cannot attach to this target."}', 'https://example.com/') ?? ''));
check('"Not allowed" on the Web Store reads as the Web Store', /Chrome Web Store pages/.test(explain('Not allowed', 'https://chromewebstore.google.com/') ?? ''));

// The error text covers what the address can't tell.
check(
  'a store or scheme the list lacks is still explained by the error',
  explain('The extensions gallery cannot be scripted.', 'https://example-store.test/') === "The browser doesn't let extensions control this page. Ask the user to do this step themselves.",
  explain('The extensions gallery cannot be scripted.', 'https://example-store.test/'),
);
check('a chrome:// error on an address that is not listed is still explained', /control this page/.test(explain('Cannot access a chrome:// URL', 'https://example.com/') ?? ''));
check(
  'a company policy is named',
  /organization policy/.test(explain('This page cannot be scripted due to an ExtensionsSettings policy.', 'https://intranet.example.com/') ?? ''),
);
check('and says whom to ask', /ask their admin/.test(explain('This page cannot be scripted due to an ExtensionsSettings policy.', 'https://intranet.example.com/') ?? ''));
check(
  '"Cannot attach to this target." on an ordinary address says it is usually a security warning',
  /security warning/.test(explain('Cannot attach to this target.', 'https://expired.badssl.com/') ?? ''),
);

// A navigation the page was taken away from fails as aborted; where the tab ended up says why.
check('an aborted navigation of a tab now on a browser page reads as a browser page', /chrome:\/\/version/.test(explain('Could not open https://example.com/: net::ERR_ABORTED', 'chrome://version') ?? ''));
check('an aborted navigation of a tab on an ordinary page is left alone', explain('Could not open https://example.com/: net::ERR_ABORTED', 'https://example.com/') === null);

// What must stay as it was.
check('"Not allowed" on an ordinary address is left alone', explain('Not allowed', 'https://example.com/') === null);
check('"Detached while handling command." on an ordinary address is left alone', explain('Detached while handling command.', 'https://example.com/') === null);
check('a load failure is left alone', explain('Could not open https://nope.invalid/: net::ERR_NAME_NOT_RESOLVED', 'chrome-error://chromewebdata/') === null);
check('another extension\'s frame inside an ordinary page is left to the foreign-frame handling', explain('Cannot access a chrome-extension:// URL of different extension', 'https://example.com/') === null);
check(
  "Tabhand's own errors are left alone, even on a browser page",
  explain('The user paused Tabhand in Chrome. Ask them to click the Tabhand icon in Chrome’s toolbar and press Resume.', 'chrome://settings') === null &&
    explain("Chrome's debugging bar was closed, so Tabhand let go of this tab.", 'chrome://settings') === null &&
    explain('That tab was closed.', 'chrome://settings') === null,
);
check('a step with no address is explained by the error text alone', explain('Cannot access a chrome:// URL', undefined) !== null && explain('Not allowed', undefined) === null);

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
