# Chrome Web Store listing

What goes into each field of the Chrome Web Store developer dashboard, kept here so updates stay consistent. The images in this folder are the listing's: `icon-128.png` (store icon), `screenshot-1..5.png` (1280×800), `promo-small.png` (small promo tile, 440×280), `marquee-promo.jpg` (marquee promo tile, 1400×560).

The package is `extension/`, zipped with the manifest's `key` removed (the store assigns its own ID): `npm run store-zip` writes `tabhand-extension-<version>.zip`.

## Store listing

**Category:** Developer Tools. **Language:** English.

**Summary (manifest `description`, 128 chars — update in `extension/manifest.json` on the next release):**

```
Your AI agents browse in parallel and never steal your focus. MCP, in the browser you're signed into. Claude Code, Codex & more.
```

**Description:**

```
Let your AI agents browse in parallel without taking over your screen.

I built Tabhand because I wanted Claude Code, Codex, Cursor and other MCP agents to use the browser I'm already signed in to, without stealing my focus or mouse. Each agent works in its own background tabs while you keep working. You skip the blank automation windows and 2FA login loops.

Privacy and control
- Everything runs locally on your computer: no Tabhand servers, no analytics.
- Free and open source (MIT): https://github.com/tabhand/tabhand
- Agents can only touch the tabs they opened. Your own tabs stay off limits.
- Click the Tabhand button in your toolbar to pause every agent at once.
- Each agent gets a named, muted tab group and its own cursor, so you can watch along if you want.

Browsers and profiles
Works on macOS and Windows in Chrome, Brave, Edge and Dia (Dia on macOS). Browser profiles stay separate, so agents in your Work profile never touch Personal.

Works with 19 MCP agents
Claude Code, Codex, Cursor, OpenCode, Gemini CLI, Qwen Code, VS Code (Copilot), Copilot CLI, Kiro, Amp, Factory Droid, Warp, Junie, Antigravity, Devin Desktop, Windsurf, Claude Desktop, Cline and Zed.

Setup
Run one command in a terminal, then ask your agent to open a page:
npx tabhand setup

What's new in 0.17.0
- Paste text, HTML, images and files into pages without touching your clipboard.
- Read and act inside cross-origin iframes, like Stripe card fields.
- Ask for link URLs in snapshots.
- Stale refs after a page re-render are found again by role and name.

Docs: https://tabhand.dev
```

## Privacy practices

**Single purpose:**

```
Lets AI agents running on the user's computer browse in Chrome tabs of their own, in the background.
```

**Permission justifications:**

| Permission | Justification |
|---|---|
| debugger | Tabhand drives only the tabs an AI agent opened: it reads the page (accessibility tree, screenshots) and makes the agent's clicks and typing through the Chrome DevTools Protocol, which works while the tab stays in the background. It never attaches to the user's own tabs. |
| nativeMessaging | Connects to the Tabhand helper on the user's computer (installed with `npx tabhand setup`), which relays requests from the user's own AI agents. No remote servers are involved. |
| tabGroups | Keeps each agent's tabs in a tab group named after the agent, so the user sees what each agent opened. |
| storage | Remembers which tabs belong to which agent and whether the user paused Tabhand, in session storage that's cleared when Chrome restarts. |
| alarms | Periodically reconnects to the local helper and releases tabs an agent stopped using. |
| scripting | Shows the agent's cursor and tab icon in the agent's tabs, and removes other extensions' pop-up frames from those tabs, which would otherwise block the debugger. |
| Host permission (all sites) | The user's agents can be asked to work on any website, so Tabhand needs access to the pages they open. It acts only in tabs an agent opened. |

**Remote code:** No, I am not using remote code.

**Data usage:** check *Website content* (pages in the agent's tabs go to the user's own agent, on their computer). Check all three certifications.

**Privacy policy URL:** https://github.com/tabhand/tabhand/blob/main/PRIVACY.md

## Distribution

Public, all regions, free.

## Test instructions (for reviewers)

```
Tabhand needs its companion helper. On macOS or Windows with Node.js 20+, run: npx tabhand setup
Then ask an MCP-capable agent such as Claude Code: "Open example.com with the browser tools and tell me the page title."
```
