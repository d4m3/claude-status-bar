import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as https from "https";
import * as child_process from "child_process";
import * as crypto from "crypto";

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

interface ExtraUsage {
  is_enabled: boolean;
  monthly_limit: number | null;
  used_credits: number | null;
  utilization: number | null;
  currency: string | null;
  decimal_places: number | null;
}

interface UsageResponse {
  five_hour?: WindowUsage | null;
  seven_day?: WindowUsage | null;
  seven_day_opus?: WindowUsage | null;
  extra_usage?: ExtraUsage | null;
  [key: string]: unknown;
}

interface ParsedUsage {
  session: WindowUsage | null;
  weekly: WindowUsage | null;
  weeklyOpus: WindowUsage | null;
  monthly: ExtraUsage | null;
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

function getPinnedModel(): string | null {
  // A "model" field in settings/.claude.json only exists when the user has
  // explicitly pinned a model override — most users have neither set.
  const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  try {
    const raw = fs.readFileSync(settingsPath, "utf8");
    const s = JSON.parse(raw);
    if (s?.model) {
      return s.model;
    }
  } catch {}

  const legacyPath = path.join(os.homedir(), ".claude.json");
  try {
    const raw = fs.readFileSync(legacyPath, "utf8");
    const s = JSON.parse(raw);
    if (s?.model) {
      return s.model;
    }
  } catch {}

  return null;
}

function encodeProjectPath(absPath: string): string {
  // Mirrors Claude Code's own project-directory encoding: every
  // non-alphanumeric character (path separators, colons, etc.) becomes '-'.
  return absPath.replace(/[^A-Za-z0-9]/g, "-");
}

function findLatestSessionFile(): string | null {
  const projectsDir = path.join(os.homedir(), ".claude", "projects");

  const candidateDirs: string[] = [];
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (folder) {
    candidateDirs.push(path.join(projectsDir, encodeProjectPath(folder)));
  }

  let allDirs: string[] = [];
  try {
    allDirs = fs
      .readdirSync(projectsDir)
      .map((d) => path.join(projectsDir, d));
  } catch {
    return null;
  }
  for (const dir of allDirs) {
    if (!candidateDirs.includes(dir)) {
      candidateDirs.push(dir);
    }
  }

  let bestFile: string | null = null;
  let bestMtime = 0;
  for (const dir of candidateDirs) {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > bestMtime) {
          bestMtime = mtime;
          bestFile = full;
        }
      } catch {}
    }
    // The workspace-scoped directory (if it exists) is the best signal for
    // "the model in use here" — prefer it over a newer file in another project.
    if (dir === candidateDirs[0] && bestFile) {
      return bestFile;
    }
  }
  return bestFile;
}

function extractLastModelFromTranscript(filePath: string): string | null {
  try {
    const size = fs.statSync(filePath).size;
    const readSize = Math.min(size, 200_000);
    const fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, size - readSize);
    fs.closeSync(fd);

    const lines = buffer.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) {
        continue;
      }
      try {
        const entry = JSON.parse(line);
        const model = entry?.message?.model;
        if (typeof model === "string" && model) {
          return model;
        }
      } catch {
        // Likely a truncated line at the start of our read window; skip it.
      }
    }
  } catch {}
  return null;
}

function getCurrentModel(): string {
  const pinned = getPinnedModel();
  if (pinned) {
    return formatModelName(pinned);
  }

  const sessionFile = findLatestSessionFile();
  if (sessionFile) {
    const model = extractLastModelFromTranscript(sessionFile);
    if (model) {
      return formatModelName(model);
    }
  }

  return "Claude";
}

function formatModelName(raw: string): string {
  // e.g. "claude-opus-4-7-20260401" → "Opus 4.7"
  // e.g. "claude-sonnet-5" → "Sonnet 5"
  // e.g. "claude-fable-5-1" → "Fable 5.1"
  const m = raw.match(/claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/i);
  if (m) {
    const tier = m[1].charAt(0).toUpperCase() + m[1].slice(1);
    const major = m[2];
    const minor = m[3];
    return minor ? `${tier} ${major}.${minor}` : `${tier} ${major}`;
  }
  // Fallback: strip prefix and any trailing date stamp
  return raw.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

class UsageFetchError extends Error {
  constructor(message: string, public readonly statusCode?: number) {
    super(message);
  }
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
          reject(
            new UsageFetchError(
              `HTTP ${res.statusCode}: ${data.slice(0, 120)}`,
              res.statusCode
            )
          );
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

function formatMonthlySpend(monthly: ExtraUsage | null | undefined): string {
  if (
    !monthly ||
    monthly.used_credits === null ||
    monthly.monthly_limit === null
  ) {
    return "";
  }
  const places = monthly.decimal_places ?? 2;
  const used = monthly.used_credits / Math.pow(10, places);
  const limit = monthly.monthly_limit / Math.pow(10, places);
  const currency = monthly.currency ?? "";
  return `${used.toFixed(places)}/${limit.toFixed(places)} ${currency}`.trim();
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
let isRefreshing = false;
let notifiedDanger = false; // avoid re-notifying every 60s while parked above the danger threshold

function getThresholds(): { warn: number; danger: number } {
  const config = vscode.workspace.getConfiguration("claudeUsageBar");
  const warn = clampPct(config.get<number>("warnThreshold"), 70);
  const danger = clampPct(config.get<number>("dangerThreshold"), 90);
  return { warn, danger };
}

function clampPct(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return fallback;
  }
  return Math.min(100, Math.max(0, value));
}

// ─── Core refresh logic ───────────────────────────────────────────────────────

async function refresh(context: vscode.ExtensionContext): Promise<void> {
  if (isRefreshing) {
    return;
  }
  isRefreshing = true;

  try {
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
      const model = getCurrentModel();

      lastUsage = {
        session: raw.five_hour ?? null,
        weekly: raw.seven_day ?? null,
        weeklyOpus: raw.seven_day_opus ?? null,
        monthly: raw.extra_usage?.is_enabled ? raw.extra_usage : null,
        model,
        fetchedAt: new Date(),
      };
      errorMessage = null;
      updateStatusBar(lastUsage);
      updateWebview(lastUsage);
      maybeNotifyThreshold(lastUsage);
    } catch (e: unknown) {
      if (e instanceof UsageFetchError && e.statusCode === 401) {
        errorMessage =
          "Your Claude Code session has expired. Run `claude login` to re-authenticate.";
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        errorMessage = `Usage fetch failed: ${msg}`;
      }
      updateStatusBar(lastUsage); // keep last known data
      updateWebview(lastUsage);
    }
  } finally {
    isRefreshing = false;
  }
}

function maybeNotifyThreshold(usage: ParsedUsage): void {
  const { danger } = getThresholds();
  const parts: string[] = [];
  if (usage.session && usage.session.utilization >= danger) {
    parts.push(`5h session ${Math.round(usage.session.utilization)}%`);
  }
  if (usage.weekly && usage.weekly.utilization >= danger) {
    parts.push(`7d weekly ${Math.round(usage.weekly.utilization)}%`);
  }
  if (
    usage.monthly?.utilization !== null &&
    usage.monthly?.utilization !== undefined &&
    usage.monthly.utilization >= danger
  ) {
    parts.push(`monthly overage ${Math.round(usage.monthly.utilization)}%`);
  }

  if (parts.length > 0 && !notifiedDanger) {
    notifiedDanger = true;
    vscode.window.showWarningMessage(
      `Claude Code usage is at or above ${danger}% — ${parts.join(", ")}`
    );
  } else if (parts.length === 0) {
    notifiedDanger = false;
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
  const opusPct = usage.weeklyOpus
    ? Math.round(usage.weeklyOpus.utilization)
    : null;
  const monthlyPct =
    usage.monthly?.utilization !== null && usage.monthly?.utilization !== undefined
      ? Math.round(usage.monthly.utilization)
      : null;
  const sessLeft = usage.session ? formatTimeLeft(usage.session.resets_at) : "?";
  const weekLeft = usage.weekly ? formatTimeLeft(usage.weekly.resets_at) : "?";
  const opusLeft = usage.weeklyOpus
    ? formatTimeLeft(usage.weeklyOpus.resets_at)
    : "?";

  const { warn, danger } = getThresholds();

  // Colour based on highest pressure
  const maxPct = Math.max(
    sessPct ?? 0,
    weekPct ?? 0,
    opusPct ?? 0,
    monthlyPct ?? 0
  );
  if (maxPct >= danger) {
    statusBarItem.color = new vscode.ThemeColor("statusBarItem.errorForeground");
    statusBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.errorBackground"
    );
  } else if (maxPct >= warn) {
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
  const monthlyBar =
    monthlyPct !== null ? `  📅:${getBarChar(monthlyPct)}${monthlyPct}%` : "";

  statusBarItem.text = `$(sparkle) ${usage.model}  5h:${sessBar}  7d:${weekBar}${monthlyBar}  📁${workspaceName()}`;

  const monthlySpend = formatMonthlySpend(usage.monthly);
  const monthlyLine =
    monthlyPct !== null
      ? `**Monthly overage:** ${monthlyPct}% used${
          monthlySpend ? ` (${monthlySpend})` : ""
        }`
      : "";

  statusBarItem.tooltip = new vscode.MarkdownString(
    [
      `**Claude Code Usage**`,
      ``,
      `**Model:** ${usage.model}`,
      `**Workspace:** ${workspaceName()}`,
      ``,
      `**5h session:** ${sessPct ?? "?"}% used · resets in ${sessLeft}`,
      `**7d weekly:** ${weekPct ?? "?"}% used · resets in ${weekLeft}`,
      opusPct !== null
        ? `**7d Opus:** ${opusPct}% used · resets in ${opusLeft}`
        : "",
      monthlyLine,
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
  const opusPct = usage?.weeklyOpus
    ? Math.round(usage.weeklyOpus.utilization)
    : null;
  const sessLeft = usage?.session
    ? formatTimeLeft(usage.session.resets_at)
    : "—";
  const weekLeft = usage?.weekly
    ? formatTimeLeft(usage.weekly.resets_at)
    : "—";
  const opusLeft = usage?.weeklyOpus
    ? formatTimeLeft(usage.weeklyOpus.resets_at)
    : "—";
  const monthlyPct =
    usage?.monthly?.utilization !== null &&
    usage?.monthly?.utilization !== undefined
      ? Math.round(usage.monthly.utilization)
      : null;
  const monthlySpend = formatMonthlySpend(usage?.monthly);
  const model = usage?.model ?? "Unknown";
  const fetched = usage?.fetchedAt.toLocaleTimeString() ?? "Never";
  const folder = workspaceName();
  const { warn, danger } = getThresholds();
  const nonce = crypto.randomBytes(16).toString("hex");

  function tier(pct: number): string {
    return pct >= danger ? "danger" : pct >= warn ? "warn" : pct >= 40 ? "mid" : "ok";
  }

  function bar(pct: number | null): string {
    if (pct === null) {
      return `<div class="bar-track"><div class="bar-fill unknown"></div></div>`;
    }
    return `<div class="bar-track"><div class="bar-fill ${tier(pct)}" style="width:${pct}%"></div></div>`;
  }

  const opusCard =
    opusPct !== null
      ? `<div class="card">
    <div class="card-label">7-Day Opus</div>
    <div class="card-value ${tier(opusPct)}">${opusPct}%</div>
    <div class="card-sub">Resets in ${opusLeft}</div>
    ${bar(opusPct)}
  </div>`
      : "";

  const monthlyCard =
    monthlyPct !== null
      ? `<div class="card">
    <div class="card-label">Monthly Overage</div>
    <div class="card-value ${tier(monthlyPct)}">${monthlyPct}%</div>
    <div class="card-sub">${monthlySpend || "Extra usage spend"}</div>
    ${bar(monthlyPct)}
  </div>`
      : "";

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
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
  ${opusCard}
  ${monthlyCard}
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
  <button id="refresh-btn">↺ Refresh Now</button>
</div>

<div class="footer">
  Auto-refreshes every minute · Data via <code>api.anthropic.com/api/oauth/usage</code>
</div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  document.getElementById('refresh-btn').addEventListener('click', () => {
    vscode.postMessage({ command: 'refresh' });
  });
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
