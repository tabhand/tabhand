# Contributing to Tabhand

Thanks for helping. This page covers running Tabhand from a checkout and the tests. For what Tabhand does and how to install it, see the [README](README.md).

## Working on Tabhand

```sh
npm install
node bin/tabhand.mjs setup    # builds dist/tabhand.mjs and installs it from this checkout
node bin/tabhand.mjs reload   # after changing the extension's code
```

From a checkout, setup has you load the extension unpacked (Developer mode, then "Load unpacked") instead of adding it from the Chrome Web Store.

Setup copies a single bundled file (`dist/tabhand.mjs`, built by `npm run build`), because macOS doesn't let Chrome's child processes read Documents, Desktop or Downloads. Agents and Chrome both start it through `~/.tabhand/bin/tabhand`. That launcher remembers which Node.js ran setup, since agent apps don't get your shell's PATH. If that Node.js is removed later, it finds another one. If Chrome never connects, the bridge's log at `~/Library/Application Support/tabhand/host.log` says why.

On Windows, Chrome starts the bridge through `~\.tabhand\bin\tabhand-host.cmd`, which the registry points it to, and agents run the Node.js that ran setup with `~\.tabhand\app\tabhand.mjs` directly, since they start programs without a shell. The log is in `%LOCALAPPDATA%\tabhand\host.log`, and anything the bridge printed while failing to start is in `host-errors.log` next to it.

Windows-only code lives in `src/windows.mjs` and `extension/windows.js`. The shared files call into them only behind a Windows check, and keep their macOS code as it is.

## Tests

- `npm test` runs all of these except the smoke test.
- `node test/setup.mjs` runs setup, status and remove in a throwaway home folder holding existing agent configs. It checks that Tabhand gets added, that comments and other settings survive, that a second run changes nothing, and that the launcher serves the MCP server.
- `node test/setup-windows.mjs` does the same on Windows, with the registry entries under a key of the test's own, and checks that agents' own `mcp add` commands get called through cmd.exe.
- On Windows the tests that start a browser need `TABHAND_TEST_BROWSER` set to Chrome for Testing's `chrome.exe`.
- `node test/setup-wait.mjs` checks, with no browser, the wait at the end of `tabhand setup` for the extension to connect: the `✓ Extension connected — ready in <agents>` line, the next step when it times out, polling until the deadline, and that setup only waits for a person at a terminal (or with `--wait`), so agents and CI that run it are never held up.
- `node test/update.mjs` runs `tabhand update` in a throwaway home folder: nothing installed yet, an install from an older version, and one already current. It checks that no question is asked, nothing waits for a browser, and the agents' configs stay as they are.
- `node test/package.mjs` packs the npm package, installs the tarball, and runs setup from it.
- `node test/activator.mjs` checks, on macOS, that the helper the bridge starts to hand the front back to your app goes away with the bridge, even when the bridge is killed, and that a new bridge stops helpers an older Tabhand left running and nothing else.
- `node test/arc.mjs` checks, on macOS, that a bridge Arc starts stays connected but out of agents' way.
- `node test/profiles.mjs` runs two bridges against stand-in extensions, "Work" and "Personal". It checks that agents see both by name and can choose one, that a chosen profile stays chosen, and that pausing one profile sends new work to the other.
- `node test/profile-name.mjs` names a throwaway Chrome for Testing profile in the toolbar panel and checks that agents see the name, and that the panel pauses and resumes agents.
- `node test/pause-agent.mjs` pauses one of three agents from the toolbar panel in a throwaway Chrome for Testing profile, and saves a screenshot of the panel (`TABHAND_SHOTS` picks the folder, `/tmp` by default). It checks that the paused agent's steps fail with a message of its own, not the whole-profile pause's, which the bridge answers by moving work to another profile; that its tabs stay off the debugger; that the others carry on; that the badge, the tooltip and the panel's Paused list follow; that pausing every agent and resuming leaves the paused one paused; that a paused agent with no tabs can still be resumed; and that a paused agent that ends takes its pause with it.
- `node test/review-nudge.mjs` checks the one-line review nudge at the bottom of the toolbar panel: it counts the steps agents have finished in `chrome.storage.local` (not Tabhand's own housekeeping), shows from the fifth, goes for good when the review link is pressed or × is, stays gone in a reopened panel, and the counter has no way to send anything anywhere. It saves a screenshot of the panel at twice the pixel density (`TABHAND_SHOTS` picks the folder, `/tmp` by default).
- `node test/debugger-bar.mjs` runs two Chrome profiles in one Chrome, like Work and Personal, and checks that one agent session can work in both without the second being paused: a tab in the first, then a tab in the second, then the next step there.
- `node test/cancel.mjs` closes Chrome's debugging bar on an agent's tab, with the extension's test-only `simulate_detach` command, because Chrome for Testing never takes the bar away by itself. It checks that the profile stays on and the tab's next step works, that a step cut short by the close says so, and that a tab which keeps losing the bar is left alone instead of looping.
- `node test/restricted-pages.mjs` checks, with no browser, which addresses Chrome keeps every extension off (browser pages, the Chrome Web Store and Edge Add-ons, another extension's pages) and what an agent is told about them. The address decides, and the error text only decides what the address can't tell.
- `node test/restricted-tabs.mjs` opens, navigates and lands tabs on those pages in a throwaway Chrome for Testing profile. It checks that the agent is refused with the reason before a tab is made, that a tab that lands there says why on its next step instead of failing with Chrome's raw errors, that Tabhand doesn't try to attach to it again, and that a tab whose debugger is dropped on an ordinary page is still taken back.
- `npm run test:e2e` launches a throwaway Chrome for Testing profile, runs two agents in parallel, and checks they can't reach each other's tabs and that the browser never comes to the front.
- `node test/new-tabs.mjs` checks that links, `window.open()` and popups from an agent's tab never take over your tab, and that the agent gets the new tab.
- `node test/stale-refs.mjs` checks that a ref only works on the page its snapshot came from: one from another tab's snapshot, or from before a navigation, is refused without touching the page, while refs keep working across a same-document route change and a narrowed (`find`) snapshot.
- `node test/drag-hover.mjs` checks, in a background tab, that hover-only buttons (shown by CSS `:hover` or by a `mouseenter` handler) can be reached, and that lists reorder by dragging, with the browser's own HTML5 drag and drop and with mouse events alone, including lists that want a press delay and ones that have to be scrolled while an item is held.
- `node test/canvas-xy.mjs` runs at devicePixelRatio 2 with a full-viewport canvas page that logs every pointer and wheel event. It checks that a screenshot says its size in CSS pixels, that a click, right-click, double-click, hover and drag by `x`/`y` reach the page at those points, that zoom logs a Control wheel at the point without changing Chrome's own page zoom, that points outside the window are refused, and that the snapshot of a canvas page says to use a screenshot and `x`/`y`.
- `node test/upload.mjs` checks that files reach a page byte for byte, through a file field or a button's file picker, including files over Chrome's 1 MB message cap.
- `node test/upload-custom-buttons.mjs` (TAB-77) clicks custom upload buttons that open no file picker, and checks that the page's own `<input type="file">` is used instead: the button's label, the field beside it, or the only one on the page, in a shadow root, a frame of the page's own or another site's frame. With two fields and nothing to tell them apart it must refuse and file nothing, and with none the error must name `showOpenFilePicker()`.
- `node test/foreign-frames.mjs` checks that an agent gets through pages where a password manager's autofill menu pops up, using a stand-in extension.
- `node test/cross-origin-frames.mjs` serves a page and its iframe from two sites, so Chrome runs the frame out of process. It checks that the frame's content appears under its Iframe node with refs of its own, that hovering, clicking (by ref and by text), typing, pressing a key, uploading and opening a file picker work inside it, that a nested same-origin iframe still reads as a frame node, and that a ref from before the frame navigated is refused.
- `npm run test:smoke` runs a short check against the Chrome you have open.
- `node test/live.mjs --profile Dia --app Dia` runs every tool in a real browser profile you have Tabhand in (Dia, Brave, Edge or a Chrome profile), through your install: two agents at once on a local test page, checking that their tabs stay apart and that the browser never comes to the front.
- `node test/cursor-presence.mjs` checks the cursor and tab badge show before the first action, survive page loads, and leave when the agent is done.
- `node test/load-speed.mjs [--real]` compares how long the agent waits for pages with a plain tab.
- `node test/cursor-look.mjs` sets the cursor look with `tabhand cursor` and in the toolbar panel, and checks the tab group, the tab icon and each agent's cursor follow it.
- `node test/cursor-icon.mjs` uploads an SVG through the toolbar panel in a throwaway Chrome for Testing profile: the + tile opens the cursor view in a window of its own (a native file chooser closes a toolbar popup), Save puts the icon on every agent in the profile, and the agent's name tag on a real page draws it, in one color or its own. It also checks that a look stored with a hostile drawing, bypassing the panel, is cleaned before it reaches a page. Set `TABHAND_SHOTS` to keep the screenshots somewhere other than `/tmp`.
- `node test/custom-icon.mjs` checks the SVG sanitiser without a browser: a logo becomes icon data that fits the 16 by 16 tag, and scripts, event handlers, `foreignObject`, hrefs, `url()` paints, oversized files and oversized trees are left out of the tree pages draw.
- `node test/cursor-gallery.mjs` renders every cursor theme side by side, and `node test/badge-preview.mjs` every tab badge.
