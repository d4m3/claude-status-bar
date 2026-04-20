import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as https from "https";
import * as child_process from "child_process";

// ─── Types ────────────────────────────────────────────────────────────────────

interface Credentials {
  token: string;
  refresh_token?: string;
  expires_at?: string;
  token_type?: string;
}

interface WindowUsage {
  utilization: number; // 0–100
  resets_at: string | null; // ISO timestamp
}

interface UsageResponse {
  five_hour?: WindowUsage | null;
  seven_day?: WindowUsage | null;
  seven_day_opus?: WindowUsage | null;
  [key: string]: unknown;
}

interface ParsedUsage {
  session: WindowUsage | null;
  weekly: WindowUsage | null;
  model: string;
  fetchedAt: Date;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getCredentialsPath(override?: string): string {
  if (override && override.trim()) {
    return override.trim().replace(/^~/, os.homedir());
  }
  // Linux/Windows: ~/.claude/.credentials.json
  // macOS also falls back here; Keychain is handled separately via `security` CLI
  return path.join(os.homedir(), ".claude", ".credentials.json");
}

function readCredentialsFile(credPath: string): Credentials | null {
  try {
    const raw = fs.readFileSync(credPath, "utf8");
    const parsed = JSON.parse(raw);
    // Claude Code on Windows writes { claudeAiOauth: { accessToken, refreshToken, ... } }
    // Linux/macOS writes { token, refresh_token, ... } at the top level
    const oauthBlock = parsed?.claudeAiOauth;
    const resolvedToken =
      oauthBlock?.accessToken ||
      parsed?.token ||
      parsed?.access_token ||
      parsed?.accessToken;
    if (resolvedToken) {
      return {
        token: resolvedToken,
        refresh_token: oauthBlock?.refreshToken || parsed?.refresh_token,
        expires_at: oauthBlock?.expiresAt || parsed?.expires_at,
        token_type: parsed?.token_type,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function readCredentialsMacKeychain(): Credentials | null {
  try {
    // Try reading the macOS keychain entry Claude Code uses
    const result = child_process.execSync(
      `security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null`,
      { encoding: "utf8", timeout: 3000 }
    );
    const parsed = JSON.parse(result.trim());
    if (parsed?.token || parsed?.access_token) {
      return {
        token: parsed.token || parsed.access_token,
        refresh_token: parsed.refresh_token,
        expires_at: parsed.expires_at,
        token_type: parsed.token_type,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function getToken(credPathOverride?: string): string | null {
  // 1. File-based credentials (Linux/Windows, and macOS fallback)
  const credPath = getCredentialsPath(credPathOverride);
  const fileCreds = readCredentialsFile(credPath);
  if (fileCreds?.token) {
    return fileCreds.token;
  }

  // 2. macOS Keychain
  if (process.platform === "darwin") {
    const keychainCreds = readCredentialsMacKeychain();
    if (keychainCreds?.token) {
      return keychainCreds.token;
    }
  }

  // 3. Environment variable fallback
  if (process.env.ANTHROPIC_AUTH_TOKEN) {
    return process.env.ANTHROPIC_AUTH_TOKEN;
  }

  return null;
}

function getModelFromSettings(): string {
  // Try ~/.claude/settings.json first
  const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  try {
    const raw = fs.readFileSync(settingsPath, "utf8");
    const s = JSON.parse(raw);
    if (s?.model) {
      return formatModelName(s.model);
    }
  } catch {}

  // Try ~/.claude.json
  const legacyPath = path.join(os.homedir(), ".claude.json");
  try {
    const raw = fs.readFileSync(legacyPath, "utf8");
    const s = JSON.parse(raw);
    if (s?.model) {
      return formatModelName(s.model);
    }
  } catch {}

  return "Claude";
}

function formatModelName(raw: string): string {
  // e.g. "claude-opus-4-7-20260401" → "Opus 4.7"
  // e.g. "claude-sonnet-4-5-20260401" → "Sonnet 4.5"
  const m = raw.match(/claude-(opus|sonnet|haiku)-(\d+)-?(\d*)/i);
  if (m) {
    const tier = m[1].charAt(0).toUpperCase() + m[1].slice(1);
    const major = m[2];
    const minor = m[3] || "0";
    return `${tier} ${major}.${minor}`;
  }
  // Fallback: strip prefix
  return raw.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

function fetchUsage(token: string): Promise<UsageResponse> {
  return new Promise((resolve, reject) => {
    const options: https.RequestOptions = {
      hostname: "api.anthropic.com",
      path: "/api/oauth/usage",
      method: "GET",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "claude-code/2.0.32",
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
    };

    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        if (res.statusCode === 200) {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error("Failed to parse usage response"));
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 120)}`));
        }
      });
    });

    req.on("error", reject);
    req.setTimeout(8000, () => {
      req.destroy();
      reject(new Error("Request timed out"));
    });
    req.end();
  });
}

function formatTimeLeft(isoTimestamp: string | null): string {
  if (!isoTimestamp) {
    return "?";
  }
  const diff = new Date(isoTimestamp).getTime() - Date.now();
  if (diff <= 0) {
    return "resetting…";
  }
  const totalMinutes = Math.floor(diff / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days}d ${remHours}h`;
  }
  if (hours > 0) {
    return `${hours}h${minutes.toString().padStart(2, "0")}m`;
  }
  return `${minutes}m`;
}

function getBarChar(pct: number): string {
  if (pct >= 90) {
    return "▓";
  }
  if (pct >= 60) {
    return "▒";
  }
  return "░";
}

function workspaceName(): string {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return "no folder";
  }
  return folders[0].name;
}

// ─── Extension State ──────────────────────────────────────────────────────────

let statusBarItem: vscode.StatusBarItem;
let refreshTimer: NodeJS.Timeout | undefined;
let lastUsage: ParsedUsage | null = null;
let errorMessage: string | null = null;
let webviewPanel: vscode.WebviewPanel | undefined;

// ─── Core refresh logic ───────────────────────────────────────────────────────

async function refresh(context: vscode.ExtensionContext): Promise<void> {
  const config = vscode.workspace.getConfiguration("claudeUsageBar");
  const credPathOverride: string = config.get("credentialsPath") || "";

  const token = getToken(credPathOverride);

  if (!token) {
    errorMessage =
      "No Claude Code credentials found. Make sure you're logged in (`claude login`).";
    updateStatusBar(null);
    updateWebview(null);
    return;
  }

  try {
    const raw = await fetchUsage(token);
    const model = getModelFromSettings();

    lastUsage = {
      session: raw.five_hour ?? null,
      weekly: raw.seven_day ?? null,
      model,
      fetchedAt: new Date(),
    };
    errorMessage = null;
    updateStatusBar(lastUsage);
    updateWebview(lastUsage);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    errorMessage = `Usage fetch failed: ${msg}`;
    updateStatusBar(lastUsage); // keep last known data
    updateWebview(lastUsage);
  }
}

// ─── Status bar update ────────────────────────────────────────────────────────

function updateStatusBar(usage: ParsedUsage | null): void {
  const config = vscode.workspace.getConfiguration("claudeUsageBar");
  if (!config.get("showInStatusBar")) {
    statusBarItem.hide();
    return;
  }

  if (!usage) {
    statusBarItem.text = "$(anthropic-logo)$(warning) Claude: no data";
    statusBarItem.tooltip = errorMessage || "No usage data yet.";
    statusBarItem.show();
    return;
  }

  const sessPct = usage.session ? Math.round(usage.session.utilization) : null;
  const weekPct = usage.weekly ? Math.round(usage.weekly.utilization) : null;
  const sessLeft = usage.session ? formatTimeLeft(usage.session.resets_at) : "?";
  const weekLeft = usage.weekly ? formatTimeLeft(usage.weekly.resets_at) : "?";

  // Colour based on highest pressure
  const maxPct = Math.max(sessPct ?? 0, weekPct ?? 0);
  if (maxPct >= 90) {
    statusBarItem.color = new vscode.ThemeColor("statusBarItem.errorForeground");
    statusBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.errorBackground"
    );
  } else if (maxPct >= 70) {
    statusBarItem.color = new vscode.ThemeColor(
      "statusBarItem.warningForeground"
    );
    statusBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.warningBackground"
    );
  } else {
    statusBarItem.color = undefined;
    statusBarItem.backgroundColor = undefined;
  }

  const sessBar = sessPct !== null ? `${getBarChar(sessPct)}${sessPct}%` : "?";
  const weekBar = weekPct !== null ? `${getBarChar(weekPct)}${weekPct}%` : "?";

  statusBarItem.text = `$(sparkle) ${usage.model}  5h:${sessBar}  7d:${weekBar}  📁${workspaceName()}`;

  statusBarItem.tooltip = new vscode.MarkdownString(
    [
      `**Claude Code Usage**`,
      ``,
      `**Model:** ${usage.model}`,
      `**Workspace:** ${workspaceName()}`,
      ``,
      `**5h session:** ${sessPct ?? "?"}% used · resets in ${sessLeft}`,
      `**7d weekly:** ${weekPct ?? "?"}% used · resets in ${weekLeft}`,
      ``,
      errorMessage ? `⚠️ _${errorMessage}_` : "",
      `_Fetched ${usage.fetchedAt.toLocaleTimeString()}_`,
      ``,
      `Click to open dashboard · \`Claude Usage: Refresh Now\` to force refresh`,
    ].join("\n")
  );
  statusBarItem.tooltip.isTrusted = true;
  statusBarItem.show();
}

// ─── Webview dashboard ────────────────────────────────────────────────────────

function buildDashboardHtml(
  usage: ParsedUsage | null,
  err: string | null
): string {
  const sessPct = usage?.session ? Math.round(usage.session.utilization) : null;
  const weekPct = usage?.weekly ? Math.round(usage.weekly.utilization) : null;
  const sessLeft = usage?.session
    ? formatTimeLeft(usage.session.resets_at)
    : "—";
  const weekLeft = usage?.weekly
    ? formatTimeLeft(usage.weekly.resets_at)
    : "—";
  const model = usage?.model ?? "Unknown";
  const fetched = usage?.fetchedAt.toLocaleTimeString() ?? "Never";
  const folder = workspaceName();

  function bar(pct: number | null): string {
    if (pct === null) {
      return `<div class="bar-track"><div class="bar-fill unknown"></div></div>`;
    }
    const cls =
      pct >= 90 ? "danger" : pct >= 70 ? "warn" : pct >= 40 ? "mid" : "ok";
    return `<div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct}%"></div></div>`;
  }

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Claude Code Usage</title>
<style>
  :root {
    --bg: var(--vscode-editor-background);
    --fg: var(--vscode-editor-foreground);
    --fg2: var(--vscode-descriptionForeground);
    --border: var(--vscode-panel-border, #333);
    --card: var(--vscode-editorWidget-background, #1e1e1e);
    --ok:     #4ec994;
    --mid:    #e5c07b;
    --warn:   #e06c75;
    --danger: #ff2d55;
    --accent: #61afef;
    --radius: 8px;
    font-family: var(--vscode-font-family, 'Segoe UI', sans-serif);
    font-size: var(--vscode-font-size, 13px);
  }
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: var(--bg);
    color: var(--fg);
    padding: 24px;
    min-height: 100vh;
  }
  header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 20px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 14px;
  }
  header h1 {
    font-size: 16px;
    font-weight: 600;
    letter-spacing: 0.02em;
  }
  .badge {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 20px;
    background: var(--accent);
    color: #000;
    font-weight: 700;
    letter-spacing: 0.03em;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 14px;
    margin-bottom: 20px;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
  }
  .card-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--fg2);
    margin-bottom: 6px;
  }
  .card-value {
    font-size: 22px;
    font-weight: 700;
    line-height: 1.1;
    margin-bottom: 4px;
  }
  .card-sub {
    font-size: 11px;
    color: var(--fg2);
    margin-top: 8px;
  }
  .ok    { color: var(--ok); }
  .mid   { color: var(--mid); }
  .warn  { color: var(--warn); }
  .danger{ color: var(--danger); }
  .bar-track {
    height: 6px;
    background: rgba(255,255,255,0.08);
    border-radius: 4px;
    overflow: hidden;
    margin-top: 10px;
  }
  .bar-fill {
    height: 100%;
    border-radius: 4px;
    transition: width 0.4s ease;
  }
  .bar-fill.ok     { background: var(--ok); }
  .bar-fill.mid    { background: var(--mid); }
  .bar-fill.warn   { background: var(--warn); }
  .bar-fill.danger { background: var(--danger); }
  .bar-fill.unknown{ background: rgba(255,255,255,0.15); width: 100%; }
  .info-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
    font-size: 12px;
  }
  .info-row:last-child { border-bottom: none; }
  .info-key { color: var(--fg2); }
  .info-val { font-weight: 600; }
  .error-box {
    background: rgba(255,45,85,0.1);
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    padding: 12px;
    font-size: 12px;
    color: var(--warn);
    margin-bottom: 16px;
  }
  button {
    background: var(--accent);
    color: #000;
    border: none;
    border-radius: 5px;
    padding: 7px 16px;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    margin-top: 4px;
  }
  button:hover { opacity: 0.85; }
  .footer {
    margin-top: 20px;
    font-size: 11px;
    color: var(--fg2);
  }
</style>
</head>
<body>
<header>
  <span style="font-size:18px">✦</span>
  <h1>Claude Code Usage</h1>
  <span class="badge">${model}</span>
</header>

${err ? `<div class="error-box">⚠️ ${err}</div>` : ""}

<div class="grid">
  <div class="card">
    <div class="card-label">5-Hour Session</div>
    <div class="card-value ${sessPct !== null ? (sessPct >= 90 ? "danger" : sessPct >= 70 ? "warn" : sessPct >= 40 ? "mid" : "ok") : ""}">${sessPct !== null ? sessPct + "%" : "—"}</div>
    <div class="card-sub">Resets in ${sessLeft}</div>
    ${bar(sessPct)}
  </div>
  <div class="card">
    <div class="card-label">7-Day Weekly</div>
    <div class="card-value ${weekPct !== null ? (weekPct >= 90 ? "danger" : weekPct >= 70 ? "warn" : weekPct >= 40 ? "mid" : "ok") : ""}">${weekPct !== null ? weekPct + "%" : "—"}</div>
    <div class="card-sub">Resets in ${weekLeft}</div>
    ${bar(weekPct)}
  </div>
</div>

<div class="card">
  <div class="info-row">
    <span class="info-key">Model</span>
    <span class="info-val">${model}</span>
  </div>
  <div class="info-row">
    <span class="info-key">Workspace</span>
    <span class="info-val">📁 ${folder}</span>
  </div>
  <div class="info-row">
    <span class="info-key">5h resets in</span>
    <span class="info-val">${sessLeft}</span>
  </div>
  <div class="info-row">
    <span class="info-key">7d resets in</span>
    <span class="info-val">${weekLeft}</span>
  </div>
  <div class="info-row">
    <span class="info-key">Last fetched</span>
    <span class="info-val">${fetched}</span>
  </div>
</div>

<div style="margin-top:16px">
  <button onclick="refresh()">↺ Refresh Now</button>
</div>

<div class="footer">
  Auto-refreshes every minute · Data via <code>api.anthropic.com/api/oauth/usage</code>
</div>

<script>
  const vscode = acquireVsCodeApi();
  function refresh() {
    vscode.postMessage({ command: 'refresh' });
  }
  window.addEventListener('message', event => {
    if (event.data.command === 'reload') {
      location.reload();
    }
  });
</script>
</body>
</html>`;
}

function openDashboard(context: vscode.ExtensionContext): void {
  if (webviewPanel) {
    webviewPanel.reveal();
    return;
  }
  webviewPanel = vscode.window.createWebviewPanel(
    "claudeUsageDashboard",
    "Claude Usage",
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );

  webviewPanel.webview.html = buildDashboardHtml(lastUsage, errorMessage);

  webviewPanel.webview.onDidReceiveMessage(
    async (message) => {
      if (message.command === "refresh") {
        await refresh(context);
        webviewPanel?.webview.postMessage({ command: "reload" });
      }
    },
    undefined,
    context.subscriptions
  );

  webviewPanel.onDidDispose(() => {
    webviewPanel = undefined;
  });
}

function updateWebview(usage: ParsedUsage | null): void {
  if (!webviewPanel) {
    return;
  }
  webviewPanel.webview.html = buildDashboardHtml(usage, errorMessage);
}

// ─── Activation & lifecycle ───────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext): void {
  // Status bar item — priority 100 puts it near left-center
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBarItem.command = "claudeUsageBar.openDashboard";
  context.subscriptions.push(statusBarItem);

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand("claudeUsageBar.refresh", () =>
      refresh(context)
    )
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("claudeUsageBar.openDashboard", () =>
      openDashboard(context)
    )
  );

  // Config change listener → restart timer
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeUsageBar")) {
        scheduleRefresh(context);
      }
    })
  );

  // Workspace folder change → update bar immediately
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      updateStatusBar(lastUsage);
      updateWebview(lastUsage);
    })
  );

  scheduleRefresh(context);
}

function scheduleRefresh(context: vscode.ExtensionContext): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }

  // Initial fetch
  refresh(context);

  const config = vscode.workspace.getConfiguration("claudeUsageBar");
  const rawInterval: number = config.get("refreshInterval") ?? 60;
  const intervalMs = Math.max(30, rawInterval) * 1000;

  refreshTimer = setInterval(() => refresh(context), intervalMs);
}

export function deactivate(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
  webviewPanel?.dispose();
  statusBarItem?.dispose();
}
