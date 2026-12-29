<p align="center">
  <img src="https://raw.githubusercontent.com/tabhand/tabhand/main/docs/icon.svg" width="88" height="88" alt="Tabhand logo">
</p>

<h1 align="center">Tabhand</h1>

<p align="center">
  <strong>Your AI agents browse in parallel. You keep your screen.</strong><br>
  Never steals your focus or mouse. Uses the browser you're already signed in to<br>
  (Chrome, Brave, Edge and Dia on macOS and Windows).
</p>

<p align="center">
  <a href="https://tabhand.dev"><strong>tabhand.dev</strong></a> · <a href="https://tabhand.dev/docs">Docs</a> · <a href="https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei">Chrome Web Store</a>
</p>

<p align="center">
  <a href="https://glama.ai/mcp/servers/tabhand/tabhand"><img src="https://glama.ai/mcp/servers/tabhand/tabhand/badges/score.svg" alt="tabhand/tabhand MCP server"></a>
  <a href="https://www.npmjs.com/package/tabhand"><img src="https://img.shields.io/npm/v/tabhand?color=7c3aed&label=npm" alt="npm version"></a>
  <a href="https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei"><img src="https://img.shields.io/chrome-web-store/v/gcpbhianocgipfljeephofdmbpahkmei?color=1a73e8&label=chrome%20web%20store" alt="Chrome Web Store version"></a>
  <a href="https://github.com/tabhand/tabhand/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows-Chrome%20%C2%B7%20Brave%20%C2%B7%20Edge%20%C2%B7%20Dia-4b5563" alt="macOS and Windows; Chrome, Brave, Edge and Dia">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/tabhand/tabhand/main/store/screenshot-1.png" width="820" alt="Tabhand running several AI agents in background tabs while you keep working">
  <br>
  <a href="https://tabhand.dev/tabhand-in-39-seconds.mp4">Watch the 39-second demo on tabhand.dev</a>
</p>

## Quick start

```sh
npx tabhand setup
```

This installs Tabhand locally, adds it to your coding agents (19 supported, plus any MCP client), and opens the [Chrome Web Store](https://chromewebstore.google.com/detail/tabhand/gcpbhianocgipfljeephofdmbpahkmei) once so you can add the extension.

**100% local · MIT open source · 0 Tabhand servers · Agents only touch tabs they open · 1-click pause**

## Why Tabhand

- **Browse in parallel.** Every agent works in background tabs of its own. Your browser never jumps to the front and your mouse stays yours.
- **Already signed in.** Email, dashboards and admin panels just work. No blank automation windows, no 2FA loops, and you never hand over a password.
- **Your tabs stay yours.** An agent can only reach the tabs it opened, never yours and never another agent's. Work and Personal profiles stay separate.
- **Pause in one click, and watch.** Each agent gets its own cursor and a named, muted tab group. The toolbar button shows who's working and pauses everyone at once.
- **100% local and open source.** No servers, no analytics. Pages only go to the agent you're running. Read the [privacy policy](PRIVACY.md).

<p align="center">
  <img src="https://raw.githubusercontent.com/tabhand/tabhand/main/store/screenshot-3.png" width="760" alt="The Tabhand panel showing a working agent and a paused one">
</p>

## How it works

<p align="center">
  <img src="https://raw.githubusercontent.com/tabhand/tabhand/main/docs/architecture.png" width="820" alt="Tabhand architecture: AI agent to tabhand mcp over stdio, Unix socket or named pipe to native host, native messaging to browser extension, chrome.debugger to isolated background agent tabs while your own tabs stay off limits">
</p>

- **Background by default.** Agent tabs open with `active: false`, and focus emulation keeps them rendering, so clicks, typing and screenshots work without bringing anything to the front.
- **Tab isolation.** A session can reach only the tabs it opened, plus popups those pages open. Your tabs and other agents' tabs are invisible to it.
- **No network port, no telemetry.** The bridge listens on a Unix socket or named pipe only you can read, with a fresh token each run. It logs connections, never URLs, page content or typed text.
- **Several profiles.** With Tabhand in Work and Personal profiles, agents see each one and can ask for it by name.

Read the [architecture deep dive](https://tabhand.dev/blog/how-tabhand-works), or see the [docs](https://tabhand.dev/docs) for full setup, Windows notes, custom cursors and troubleshooting.

## Supported browsers and agents

**Browsers:** Chrome, Brave, Edge and Dia on macOS. Chrome, Brave and Edge on Windows (Node.js 20 or later). Arc isn't supported.

**Agents (19):** Claude Code, Codex, OpenCode, Cursor, Gemini CLI, Qwen Code, VS Code (Copilot), Copilot CLI, Kiro, Amp, Factory Droid, Warp, Junie, Antigravity, Devin Desktop, Windsurf, Claude Desktop, Cline and Zed. Any other MCP client can run `~/.tabhand/bin/tabhand mcp`.

`tabhand status` checks the install and each agent, `tabhand remove` undoes it all, and `npx tabhand@latest update` updates the helper in a few seconds, with no questions: your agents and browsers stay as they are, so restart any open agent sessions afterwards. See [the setup docs](https://tabhand.dev/docs#setup) for `--harness` and per-browser steps.

## Tools

| Tool | What it does |
|---|---|
| `browser_open_tab` | Open a background tab, optionally at a URL, in the profile you ask for |
| `browser_navigate` | Load a URL in one of the session's tabs |
| `browser_reload` | Reload a tab, optionally skipping the cache |
| `browser_snapshot` | Read the page as an outline, with refs for what you can act on |
| `browser_click` | Click by ref, by visible text, or at `x`/`y` |
| `browser_hover` | Hover to reveal controls that only show on hover |
| `browser_drag` | Drag one element onto another, or between two points |
| `browser_type` | Type into a field, or pick a dropdown option by its text |
| `browser_paste` | Paste text, HTML, images or files into a field or rich editor |
| `browser_press_key` | Press a key or combination such as `Shift+Tab` |
| `browser_scroll` | Scroll a page, or zoom a canvas app |
| `browser_upload_file` | Attach files from your computer to a file field |
| `browser_handle_dialog` | Accept or dismiss a confirm or prompt dialog |
| `browser_screenshot` | Screenshot a tab, even in the background |
| `browser_list_tabs` | List the session's tabs in every profile |
| `browser_list_profiles` | List the profiles that have Tabhand, and whether each is on or paused |
| `browser_close_tab` | Close one of the session's tabs |

Parameters and examples are in the [tools docs](https://tabhand.dev/docs#tools).

## Roadmap

- Per-site approval: agents ask before using a site for the first time
- Confirmation before sending, buying or deleting
- Logins filled from your password manager without the AI seeing the password
- Downloads
- Linux

## Contributing and license

Running from a checkout and the test suite are in [CONTRIBUTING.md](CONTRIBUTING.md). Tabhand is [MIT](LICENSE) licensed.
