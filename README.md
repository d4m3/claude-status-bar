# Claude Code Usage Bar — VS Code Extension

A status bar extension that surfaces your Claude Code **model**, **5-hour session usage**, **7-day weekly usage**, **time until reset**, and **current workspace folder** — directly in VS Code, no terminal context-switching required.

## What it shows

```
✦ Opus 4.7  5h:░4%  7d:░34%  📁my-project
```

Click the status bar item to open a full dashboard panel.

---

## Quick Install (from source)

### Prerequisites
- Node.js 18+
- VS Code 1.85+
- `vsce` (VS Code extension packager): `npm install -g @vscode/vsce`
- You must be **logged in to Claude Code** (`claude login`) so credentials exist

### Build & install

```bash
# 1. Clone / download this folder, then:
cd claude-usage-bar
npm install
npm run compile
vsce package --no-dependencies

# 2. Install the generated .vsix in VS Code:
code --install-extension claude-usage-bar-1.0.0.vsix
```

Or in VS Code: **Extensions** → `···` menu → **Install from VSIX…**

---

## How it works

1. **Token retrieval** — reads your OAuth token from:
   - Linux/Windows: `~/.claude/.credentials.json`
   - macOS: macOS Keychain (`Claude Code-credentials`) with file fallback
   - Env var: `ANTHROPIC_AUTH_TOKEN`

2. **Usage fetch** — calls `GET https://api.anthropic.com/api/oauth/usage` with the `oauth-2025-04-20` beta header (same endpoint Claude Code's own status bar uses).

3. **Model detection** — uses a pinned `model` override in `~/.claude/settings.json`/`~/.claude.json` if set, otherwise reads the last model used from your most recent session transcript under `~/.claude/projects/`.

4. **Auto-refresh** — every 60 seconds by default (configurable).

---

## Settings

| Setting | Default | Description |
|---|---|---|
| `claudeUsageBar.refreshInterval` | `60` | Seconds between auto-refreshes (min 30) |
| `claudeUsageBar.credentialsPath` | `""` | Override path to credentials JSON (blank = auto) |
| `claudeUsageBar.showInStatusBar` | `true` | Toggle the status bar pill |
| `claudeUsageBar.warnThreshold` | `70` | Usage % at which the bar turns yellow |
| `claudeUsageBar.dangerThreshold` | `90` | Usage % at which the bar turns red and a one-time warning notification fires |

---

## Commands

| Command | Description |
|---|---|
| `Claude Usage: Refresh Now` | Force immediate fetch |
| `Claude Usage: Open Dashboard` | Open the usage panel |

---

## Status bar colour coding

| Colour | Meaning |
|---|---|
| Default | < 70% on both windows |
| ⚠️ Yellow | 70–89% on any window |
| 🔴 Red | 90%+ on any window |

---

## Troubleshooting

**"No Claude Code credentials found"**
→ Run `claude login` in your terminal, then reload VS Code.

**macOS Keychain prompt**
→ The extension needs one-time permission to read the `Claude Code-credentials` keychain entry. Click "Always Allow".

**Usage not updating**
→ Usage data from Anthropic may have a short server-side delay. The `/usage` slash command inside Claude Code shows the same data source.

---

## Notes

- This uses the **undocumented** `api.anthropic.com/api/oauth/usage` endpoint that Claude Code itself uses. Anthropic has not officially stabilized this endpoint — see [Issue #21943](https://github.com/anthropics/claude-code/issues/21943) for the open feature request to expose usage data officially.
- **Programmatic access to usage data is a known gap** — multiple open issues exist requesting a stable `claude usage` CLI command. This extension is a workaround until that ships.
- Works with **Claude Pro and Claude Max** subscriptions. API-key-only users won't have session/weekly quota data.
- The **Monthly Overage** gauge only appears if your plan has pay-as-you-go "extra usage" enabled — it tracks spend against your monthly overage cap, not a rolling 30-day quota (Anthropic doesn't expose one; only 5-hour and 7-day windows exist).
