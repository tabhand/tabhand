<p align="center">
  <img src="docs/icon.svg" width="88" height="88" alt="">
</p>

<h1 align="center">Tabhand</h1>

<p align="center">
  Let your AI agents use your own Chrome, signed in to your accounts,<br>
  in background tabs that never steal your focus.
</p>

<p align="center">
  <a href="https://tabhand.dev"><strong>tabhand.dev</strong></a> · <a href="https://tabhand.dev/docs">Docs</a> · <a href="https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei">Chrome Web Store</a>
</p>

<p align="center">
  <a href="https://glama.ai/mcp/servers/tabhand/tabhand"><img src="https://glama.ai/mcp/servers/tabhand/tabhand/badges/score.svg" alt="tabhand/tabhand MCP server"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/tabhand"><img src="https://img.shields.io/npm/v/tabhand?color=7c3aed&label=npm" alt="npm version"></a>
  <a href="https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei"><img src="https://img.shields.io/chrome-web-store/v/gcpbhianocgipfljeephofdmbpahkmei?color=1a73e8&label=chrome%20web%20store" alt="Chrome Web Store"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows-Chrome%20%C2%B7%20Brave%20%C2%B7%20Edge%20%C2%B7%20Dia-4b5563" alt="macOS and Windows: Chrome, Brave, Edge, and Dia on macOS">
</p>

https://github.com/user-attachments/assets/d5fe5c5a-c012-471f-bf3b-10fa754c382d

<p align="center"><sub>Video not playing? <a href="https://tabhand.dev/tabhand-in-39-seconds.mp4">Watch it on tabhand.dev</a></sub></p>

```sh
npx tabhand setup
```

Works with Claude Code, Codex, Cursor, OpenCode, Gemini CLI, Copilot and more: [19 agents](#setup-macos-and-windows) in all, plus anything else that speaks MCP.

Then add the extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei). Setup opens the page for you. It works in Brave, Edge and Dia too.

## Why Tabhand

- **Your logins, not a blank browser.** Agents work in the Chrome you already use, so email, dashboards and admin panels just work. You never hand over a password.
- **You keep working.** Every agent gets tabs of its own in the background, grouped under its name and muted. Chrome never jumps to the front.
- **Your tabs stay yours.** An agent can only reach the tabs it opened, never yours and never another agent's.
- **You can watch.** Each agent has its own cursor that glides, clicks and types, and its tabs wear its icon. The Tabhand button in Chrome's toolbar shows who's working and pauses every agent at once.
- **No servers.** Tabhand runs entirely on your computer, with no analytics. Pages only go to the agent you're running. Read the [privacy policy](PRIVACY.md).

<p align="center">
  <img src="docs/agent-at-work.jpg" width="720" alt="Claude's cursor working on a Wikipedia page in a background tab">
</p>

## How it works

```
agent ──stdio──▶ tabhand mcp ──Unix socket──▶ native host ──native messaging──▶ extension ──chrome.debugger──▶ agent's tabs
```

- **Background by default.** Each agent session opens its own tabs with `active: false`, inside a tab group named after the agent. Focus emulation keeps those tabs rendering, so clicks, typing and screenshots work without bringing anything to the front. Agent tabs are muted, and the agent moves on once a page is usable instead of waiting for every video to load.
- **Agents stay in their lane.** The extension only lets a session reach tabs that session opened, plus any tabs and popups those pages open. Your tabs, and other agents' tabs, are invisible to it.
- **Gets along with password managers.** Chrome won't let Tabhand control a page while it shows another extension's frame, such as iCloud Passwords' autofill menu. Tabhand takes those frames out of agent tabs and carries on with the step it was on.
- **No network port.** The bridge talks over a Unix socket in a directory only you can read, with a fresh token each run. Web pages and other machines can't reach it.
- **Nothing sensitive logged, no telemetry.** The bridge logs connect and disconnect events only: no URLs, page content or typed text.
- **You can watch.** While an agent works in a tab, its cursor sits on the page, even across page loads. It glides to whatever the agent clicks, ripples on each click, shows typing dots while it types, waves when you switch to the tab, and fades out once the agent is done. It only animates while you're looking, and it's hidden from the agent's own screenshots.
- **Agent tabs stand out.** While an agent works in a tab, the tab's icon becomes the agent's arrow. The site's own icon comes back when the agent is done.
- **Each agent wears its own colors, or yours.** Claude, Codex, OpenCode, Cursor, Gemini and Copilot each get their own cursor and tab group color; anything else gets a violet cursor with its own name. To give every agent your team's name, color and icon instead, click the Tabhand icon in Chrome's toolbar, then the gear, and choose Custom. The tag's icon can be the name's first letter, one of ten marks, none, or your own: an SVG of up to 8 KB, with the + tile, drawn either in one color like the marks or in the colors the file has. To set it for every agent on the computer, run `tabhand cursor --name Acme --color '#FF5A1F' --icon initial`, or `tabhand cursor --icon-file logo.svg --keep-colors`.
- **Stop button.** Click the Tabhand icon in Chrome's toolbar and press "Pause every agent" to pause every agent at once. Cancel on Chrome's "started debugging" bar only makes Tabhand let go of its tabs, and an agent may pick them up again on its next step.
- **Several Chrome profiles.** If Tabhand is in more than one profile (say, work and personal), agents see each one and can ask for it: "use my Work profile". Click the Tabhand icon in a profile, then its name at the top of the panel, to give it a name agents know it by, or fill in that profile's Google email. Without a choice, agents use the profile that connected first. Pause Tabhand in one profile and new work goes to a profile where it's on. An agent that asked for a profile stays in it: if you pause that one, the agent hears so rather than signing in somewhere else.

<p align="center">
  <img src="docs/cursors.jpg" width="820" alt="Each agent gets its own cursor: Claude, Codex, OpenCode, Cursor, Gemini, Copilot">
</p>

![Tab badges for each harness](docs/tab-badges.jpg)

## Setup (macOS and Windows)

```sh
npx tabhand setup
```

That's all:

- It installs Tabhand in `~/.tabhand` and connects it to Chrome, Brave, Edge and Dia (macOS), whether you have them yet or not, so the extension works in a browser you install later too.
- It adds Tabhand to every agent it finds, for all your projects. Each new session gets the browser tools, and the server's instructions tell the agent when to reach for them.
- It asks before changing anything. Where an agent has its own `mcp add` command, setup uses it. Otherwise it edits the agent's settings file in place, keeping comments, and backs up the original to `~/.tabhand/backups`.
- It opens Tabhand in the Chrome Web Store, so you can add the extension (once), and waits for Chrome to connect.

Agents it knows:

- Claude Code, Codex, OpenCode, Cursor, Gemini CLI, Qwen Code, VS Code (Copilot), Copilot CLI, Kiro, Amp, Factory Droid, Warp, Junie, Antigravity
- Devin Desktop (Windsurf), Claude Desktop, Cline, Zed

To add it to only some of them, run `npx tabhand setup --harness claude,codex`.

Using Brave, Edge or Dia? Add the extension there from the same Chrome Web Store page. Edge asks you to allow extensions from other stores first. Each browser shows up to agents as one more profile: click the Tabhand icon in it and give it a name, such as "Brave", so agents can ask for it. Arc isn't supported: tab groups and screenshots never finish there, so Tabhand stays out of Arc even if you add the extension. Arc shuts down on December 22, 2026; Dia works.

`tabhand status` checks the install, the Chrome connection and each agent. `tabhand remove` undoes it all. Run `npx tabhand@latest setup` again to update.

Any other MCP client can run `~/.tabhand/bin/tabhand mcp` itself (on Windows, `%USERPROFILE%\.tabhand\bin\tabhand.cmd mcp`).

### On Windows

- You need Node.js 20 or later, from [nodejs.org](https://nodejs.org) or `winget install OpenJS.NodeJS.LTS`.
- In PowerShell, if `npx` says running scripts is disabled on this system, run `npx.cmd tabhand setup` instead, or use Command Prompt.
- Setup registers Tabhand with Chrome, Edge and Brave, under `HKEY_CURRENT_USER` in the registry, including a browser you haven't installed yet. Nothing needs an administrator.
- Agents reach the bridge over a named pipe, not a network port, and each has to show a token kept in your own AppData, new each time Chrome starts the bridge.
- Tested on Windows 11 with Chrome, and with Claude Code as the agent.

### Working on Tabhand

```sh
npm install
node bin/tabhand.mjs setup    # builds dist/tabhand.mjs and installs it from this checkout
node bin/tabhand.mjs reload   # after changing the extension's code
```

From a checkout, setup has you load the extension unpacked (Developer mode, then "Load unpacked") instead of adding it from the Chrome Web Store.

Setup copies a single bundled file (`dist/tabhand.mjs`, built by `npm run build`), because macOS doesn't let Chrome's child processes read Documents, Desktop or Downloads. Agents and Chrome both start it through `~/.tabhand/bin/tabhand`. That launcher remembers which Node.js ran setup, since agent apps don't get your shell's PATH. If that Node.js is removed later, it finds another one. If Chrome never connects, the bridge's log at `~/Library/Application Support/tabhand/host.log` says why.

On Windows, Chrome starts the bridge through `~\.tabhand\bin\tabhand-host.cmd`, which the registry points it to, and agents run the Node.js that ran setup with `~\.tabhand\app\tabhand.mjs` directly, since they start programs without a shell. The log is in `%LOCALAPPDATA%\tabhand\host.log`, and anything the bridge printed while failing to start is in `host-errors.log` next to it.

Windows-only code lives in `src/windows.mjs` and `extension/windows.js`. The shared files call into them only behind a Windows check, and keep their macOS code as it is.

## Tools

| Tool | What it does |
|---|---|
| `browser_open_tab` | Open a background tab in the agent's tab group, optionally loading a URL, in the Chrome profile it asks for |
| `browser_navigate` | Load a URL in one of the session's tabs |
| `browser_reload` | Reload a tab for fresh data, optionally skipping the cache |
| `browser_snapshot` | Read the page as an accessibility outline, including inside cross-origin iframes; actionable elements, including ones a page made clickable or draggable out of plain elements, get refs like `e123`, or `f1e123` inside a frame. A ref only works on the page its snapshot came from, so take a new snapshot after the page changes. On long pages, `find` reads just the part with some text and `interactiveOnly` just what can be acted on. `links` adds where each link goes: its path within the page's own site, or the whole address for another site |
| `browser_click` | Click an element by ref, or by the text it shows, or a point with `x` and `y` from a screenshot (for a canvas app, which has no outline) |
| `browser_hover` | Move the pointer over an element (by ref, text, or `x` and `y`) to reveal controls that only show on hover, and get a fresh snapshot with refs for them |
| `browser_drag` | Drag one element onto another, by ref or text, or from `x`/`y` to `toX`/`toY`: reorder lists, move cards between columns. Works with the browser's own drag and drop and with pages that follow the mouse |
| `browser_type` | Type into a field, optionally clearing it first and pressing Enter after, or choose a dropdown option by its text |
| `browser_paste` | Paste text, HTML, images or files into a field or rich editor as Cmd+V does, so apps that handle paste themselves (Slack, Notion, Google Docs, Figma) get them |
| `browser_press_key` | Press a key or combination such as `Shift+Tab` |
| `browser_scroll` | Scroll up or down, or with `zoom` zoom a canvas app in or out around a point, as a trackpad pinch does |
| `browser_upload_file` | Attach files from your computer to a file field, or through the button that opens a file picker (no system dialog appears) |
| `browser_handle_dialog` | Accept or dismiss a confirm or prompt dialog the page opened (alerts are closed for you) |
| `browser_screenshot` | Screenshot a tab, even in the background. A visible-area shot is in CSS pixels, so a point in it is what the click tools take as `x` and `y`; a full-page shot says its points are page coordinates |
| `browser_list_tabs` | List the session's tabs, in every Chrome profile |
| `browser_list_profiles` | List the Chrome profiles that have Tabhand, by name, and whether each is on or paused |
| `browser_close_tab` | Close one of the session's tabs |

## Tests

- `npm test` runs all of these except the smoke test.
- `node test/setup.mjs` runs setup, status and remove in a throwaway home folder holding existing agent configs. It checks that Tabhand gets added, that comments and other settings survive, that a second run changes nothing, and that the launcher serves the MCP server.
- `node test/setup-windows.mjs` does the same on Windows, with the registry entries under a key of the test's own, and checks that agents' own `mcp add` commands get called through cmd.exe.
- On Windows the tests that start a browser need `TABHAND_TEST_BROWSER` set to Chrome for Testing's `chrome.exe`.
- `node test/package.mjs` packs the npm package, installs the tarball, and runs setup from it.
- `node test/activator.mjs` checks, on macOS, that the helper the bridge starts to hand the front back to your app goes away with the bridge, even when the bridge is killed, and that a new bridge stops helpers an older Tabhand left running and nothing else.
- `node test/arc.mjs` checks, on macOS, that a bridge Arc starts stays connected but out of agents' way.
- `node test/profiles.mjs` runs two bridges against stand-in extensions, "Work" and "Personal". It checks that agents see both by name and can choose one, that a chosen profile stays chosen, and that pausing one profile sends new work to the other.
- `node test/profile-name.mjs` names a throwaway Chrome for Testing profile in the toolbar panel and checks that agents see the name, and that the panel pauses and resumes agents.
- `node test/debugger-bar.mjs` runs two Chrome profiles in one Chrome, like Work and Personal, and checks that one agent session can work in both without the second being paused: a tab in the first, then a tab in the second, then the next step there.
- `node test/cancel.mjs` closes Chrome's debugging bar on an agent's tab, with the extension's test-only `simulate_detach` command, because Chrome for Testing never takes the bar away by itself. It checks that the profile stays on and the tab's next step works, that a step cut short by the close says so, and that a tab which keeps losing the bar is left alone instead of looping.
- `npm run test:e2e` launches a throwaway Chrome for Testing profile, runs two agents in parallel, and checks they can't reach each other's tabs and that the browser never comes to the front.
- `node test/new-tabs.mjs` checks that links, `window.open()` and popups from an agent's tab never take over your tab, and that the agent gets the new tab.
- `node test/stale-refs.mjs` checks that a ref only works on the page its snapshot came from: one from another tab's snapshot, or from before a navigation, is refused without touching the page, while refs keep working across a same-document route change and a narrowed (`find`) snapshot.
- `node test/drag-hover.mjs` checks, in a background tab, that hover-only buttons (shown by CSS `:hover` or by a `mouseenter` handler) can be reached, and that lists reorder by dragging, with the browser's own HTML5 drag and drop and with mouse events alone, including lists that want a press delay and ones that have to be scrolled while an item is held.
- `node test/canvas-xy.mjs` runs at devicePixelRatio 2 with a full-viewport canvas page that logs every pointer and wheel event. It checks that a screenshot says its size in CSS pixels, that a click, right-click, double-click, hover and drag by `x`/`y` reach the page at those points, that zoom logs a Control wheel at the point without changing Chrome's own page zoom, that points outside the window are refused, and that the snapshot of a canvas page says to use a screenshot and `x`/`y`.
- `node test/upload.mjs` checks that files reach a page byte for byte, through a file field or a button's file picker, including files over Chrome's 1 MB message cap.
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

## Roadmap

- Per-site approval: agents ask before using a site for the first time
- Confirmation before sending, buying or deleting
- Logins filled from your password manager without the AI seeing the password
- Downloads
- Linux

## License

MIT
