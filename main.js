const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, Notification, screen, shell } = require("electron");
const { spawn, spawnSync, execFile, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const STATE_DB = path.join(CODEX_HOME, "state_5.sqlite");
const LOG_DB = path.join(CODEX_HOME, "logs_2.sqlite");
const AUTH_FILE = path.join(CODEX_HOME, "auth.json");
const SMOKE_TEST = process.argv.includes("--smoke-test");
let win;
let tray;
let appServer;
let rpcBuffer = "";
let nextRpcId = 10;
let lastRateLimits = null;
let lastAntigravityUsage = null;
let agyUsageRefreshing = false;
let agyUsageAuthPaused = false;
let agyInstalling = false;
let agyInstallAttempted = false;
let agyInstallFailed = false;
let lastSnapshot = null;
let codexWasOpen = false;
let rpcCallbacks = new Map();
let foregroundWatcher;
let tooltipWin;
let tooltipHideTimer;
let pendingTooltipText = "";
const ANTIGRAVITY_HOME = process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), ".gemini", "antigravity");
const ANTIGRAVITY_DB = path.join(ANTIGRAVITY_HOME, "conversation_summaries.db");
let authSubscriptionCache = { mtimeMs: -1, accountKey: null, planType: null, expiresAt: null };
let appServerAccountKey = null;
let alwaysOnTopAll = false;
let openAtLogin = true;
let activeSource = "codex";
let activeAgGroup = "gemini";
let autoSwitchOnForeground = true;
let codexIsForeground = false;
let antigravityIsForeground = false;
let antigravityWasOpen = false;
let hostClosedTicks = 0;
let hostAutoHidden = false;
let userManuallyHidden = false;

function decodeJwtPayload(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch (_) { return null; }
}

function collectJwtPayloads(value, output = []) {
  if (typeof value === "string") {
    const payload = decodeJwtPayload(value);
    if (payload) output.push(payload);
  } else if (Array.isArray(value)) {
    for (const item of value) collectJwtPayloads(item, output);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectJwtPayloads(item, output);
  }
  return output;
}

function dateToMilliseconds(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    const milliseconds = value < 1e12 ? value * 1000 : value;
    return Number.isFinite(milliseconds) ? milliseconds : null;
  }
  const milliseconds = Date.parse(String(value));
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function readCodexSubscription() {
  try {
    const mtimeMs = fs.statSync(AUTH_FILE).mtimeMs;
    if (authSubscriptionCache.mtimeMs === mtimeMs) return authSubscriptionCache;
    const authFile = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
    const candidates = collectJwtPayloads(authFile)
      .map(payload => ({ payload, claims: payload["https://api.openai.com/auth"] }))
      .filter(item => item.claims)
      .map(({ payload, claims }) => ({
        accountKey: String(claims.chatgpt_account_id || payload.sub || "") || null,
        planType: claims.chatgpt_plan_type ? String(claims.chatgpt_plan_type).toLowerCase() : null,
        expiresAt: dateToMilliseconds(claims.chatgpt_subscription_active_until),
        checkedAt: dateToMilliseconds(claims.chatgpt_subscription_last_checked) || 0,
      }))
      .sort((a, b) => b.checkedAt - a.checkedAt);
    const current = candidates.find(item => item.planType || item.expiresAt) || {};
    authSubscriptionCache = {
      mtimeMs,
      accountKey: current.accountKey || null,
      planType: current.planType || null,
      expiresAt: current.expiresAt || null,
    };
  } catch (_) {
    authSubscriptionCache = { mtimeMs: -1, accountKey: null, planType: null, expiresAt: null };
  }
  return authSubscriptionCache;
}

function subscriptionFile() {
  return path.join(app.getPath("userData"), "subscription.json");
}

function settingsFile() {
  return path.join(app.getPath("userData"), "settings.json");
}

function readSettings() {
  try {
    const settings = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    alwaysOnTopAll = settings.alwaysOnTopAll === true;
    openAtLogin = settings.openAtLogin !== false;
    activeSource = settings.activeSource === "antigravity" ? "antigravity" : "codex";
    activeAgGroup = settings.activeAgGroup === "3p" ? "3p" : "gemini";
    autoSwitchOnForeground = settings.autoSwitchOnForeground !== false;
  } catch (_) {
    alwaysOnTopAll = false;
    openAtLogin = true;
    activeSource = "codex";
    activeAgGroup = "gemini";
    autoSwitchOnForeground = true;
  }
}

function saveSettings() {
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify({
    alwaysOnTopAll,
    openAtLogin,
    activeSource,
    activeAgGroup,
    autoSwitchOnForeground,
  }), "utf8");
}

function readSubscriptionExpiry() {
  try {
    const data = JSON.parse(fs.readFileSync(subscriptionFile(), "utf8"));
    return Number(data.expiresAt) || null;
  } catch (_) { return null; }
}

function saveSubscriptionExpiry(dateText) {
  const match = String(dateText || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const expiresAt = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999).getTime();
  if (!Number.isFinite(expiresAt)) return null;
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  fs.writeFileSync(subscriptionFile(), JSON.stringify({ expiresAt }), "utf8");
  return expiresAt;
}

function findCodexBinary() {
  if (process.platform === "darwin") {
    let appPath = "";
    try {
      appPath = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); const url=$.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier("com.openai.codex"); url ? ObjC.unwrap(url.path) : ""'], { encoding: "utf8" }).trim();
    } catch (_) {}
    return [
      appPath && path.join(appPath, "Contents", "Resources", "codex"),
      process.arch === "arm64" ? "/opt/homebrew/bin/codex" : "/usr/local/bin/codex",
    ].find(candidate => {
      if (!candidate || !fs.existsSync(candidate)) return false;
      const probe = spawnSync(candidate, ["app-server", "--help"], { stdio: "ignore", timeout: 5000 });
      return !probe.error && probe.status === 0;
    }) || null;
  }
  const root = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin");
  if (!fs.existsSync(root)) return null;
  return fs.readdirSync(root)
    .map(name => path.join(root, name, "codex.exe"))
    .filter(fs.existsSync)
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null;
}

function startAppServer() {
  if (appServer && !appServer.killed) return;
  const exe = findCodexBinary();
  if (!exe) return;
  appServerAccountKey = readCodexSubscription().accountKey;
  rpcBuffer = "";
  const server = spawn(exe, ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  appServer = server;
  server.stdout.setEncoding("utf8");
  server.stdout.on("data", chunk => {
    rpcBuffer += chunk;
    const lines = rpcBuffer.split(/\r?\n/);
    rpcBuffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message.id && rpcCallbacks.has(message.id)) {
          rpcCallbacks.get(message.id)(message);
          rpcCallbacks.delete(message.id);
        }
      } catch (_) {}
    }
  });
  const reconnect = () => {
    if (appServer !== server) return;
    appServer = null;
    for (const resolve of rpcCallbacks.values()) resolve({ error: { message: "Codex 状态服务已断开" } });
    rpcCallbacks.clear();
    setTimeout(startAppServer, 5000);
  };
  server.on("error", reconnect);
  server.stdin.on("error", reconnect);
  server.on("exit", reconnect);
  rpc("initialize", { clientInfo: { name: "codex-status-widget", version: app.getVersion() }, capabilities: {} })
    .then(refreshRateLimits)
    .catch(() => {});
}

function restartAppServerAfterAccountChange() {
  const currentAccountKey = readCodexSubscription().accountKey;
  if (!currentAccountKey || !appServerAccountKey || currentAccountKey === appServerAccountKey) return;
  appServerAccountKey = currentAccountKey;
  lastRateLimits = null;
  const server = appServer;
  appServer = null;
  for (const resolve of rpcCallbacks.values()) resolve({ error: { message: "Codex 账号已切换" } });
  rpcCallbacks.clear();
  if (server && !server.killed) server.kill();
  setTimeout(startAppServer, 300);
  setTimeout(makeSnapshot, 800);
}

function rpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!appServer || appServer.killed) return reject(new Error("Codex 状态服务未启动"));
    const id = nextRpcId++;
    rpcCallbacks.set(id, resolve);
    appServer.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    setTimeout(() => {
      if (rpcCallbacks.delete(id)) reject(new Error("Codex 状态读取超时"));
    }, 5000);
  });
}

async function refreshRateLimits() {
  try {
    const reply = await rpc("account/rateLimits/read", {});
    if (reply.result) lastRateLimits = reply.result.rateLimits;
  } catch (_) {}
}

function queryActivity(weeklyStartSeconds = 0) {
  const now = Math.floor(Date.now() / 1000);
  let threads = [];
  try {
    const db = new DatabaseSync(STATE_DB, { readOnly: true });
    threads = db.prepare(`
      SELECT id, title, updated_at, updated_at_ms, created_at, created_at_ms, tokens_used, model
      FROM threads
      WHERE archived=0 AND title NOT LIKE '%approval request%' AND title NOT LIKE 'The following is the Codex agent history%'
      ORDER BY COALESCE(updated_at_ms, updated_at*1000) DESC
      LIMIT 12
    `).all();
    db.close();
  } catch (_) {}

  let activeTurn = null;
  let dailyTokens = 0;
  let weeklyTokens = 0;
  let weeklyModelUsage = [];
  try {
    const db = new DatabaseSync(LOG_DB, { readOnly: true });
    for (const thread of threads) {
      const latestEvent = db.prepare(`
        SELECT ts, feedback_log_body AS body FROM logs
        WHERE thread_id=? AND feedback_log_body LIKE '%turn.id=%'
        ORDER BY id DESC LIMIT 1
      `).get(thread.id);
      if (!latestEvent) continue;
      const latestBody = String(latestEvent.body || "");
      const turnMatch = latestBody.match(/turn\.id=([0-9a-f-]{20,})/i);
      if (!turnMatch || now - Number(latestEvent.ts) > 21600) continue;
      const turnId = turnMatch[1];
      const lifecycle = db.prepare(`
        SELECT feedback_log_body AS body FROM logs
        WHERE thread_id=? AND target='codex_core::session::turn' AND feedback_log_body LIKE ?
        ORDER BY id DESC LIMIT 1
      `).get(thread.id, `%${turnId}%`);
      const lifecycleBody = lifecycle ? String(lifecycle.body || "") : "";
      if (/model_needs_follow_up=false|needs_follow_up=false/.test(lifecycleBody)) continue;
      const start = db.prepare(`SELECT MIN(ts) AS ts FROM logs WHERE thread_id=? AND feedback_log_body LIKE ?`).get(thread.id, `%${turnId}%`);
      const candidate = { thread, lastTs: Number(latestEvent.ts), startedAt: start && start.ts ? Number(start.ts) * 1000 : Number(latestEvent.ts) * 1000 };
      if (!activeTurn || candidate.lastTs > activeTurn.lastTs) activeTurn = candidate;
    }
    const usageSince = since => {
      const rows = db.prepare(`
        SELECT feedback_log_body AS body FROM logs
        WHERE ts >= ? AND target='codex_core::session::turn'
          AND (feedback_log_body LIKE '%codex.turn.token_usage.total_tokens=%'
            OR feedback_log_body LIKE '%total_usage_tokens=%')
      `).all(since);
      const perTurn = new Map();
      for (const row of rows) {
        const body = String(row.body || "");
        const turn = body.match(/turn(?:\.id|_id)=([0-9a-f-]{20,})/i);
        const total = body.match(/(?:codex\.turn\.token_usage\.total_tokens|total_usage_tokens)=(\d+)/);
        const model = body.match(/\bmodel=\"?([^\"\s}:]+)\"?/i);
        if (!turn || !total) continue;
        const modelName = model ? model[1] : "未知模型";
        if (modelName === "codex-auto-review") continue;
        const previous = perTurn.get(turn[1]);
        if (!previous || Number(total[1]) > previous.tokens) {
          perTurn.set(turn[1], { tokens: Number(total[1]), model: modelName });
        }
      }
      const byModel = new Map();
      let total = 0;
      for (const item of perTurn.values()) {
        total += item.tokens;
        byModel.set(item.model, (byModel.get(item.model) || 0) + item.tokens);
      }
      return {
        total,
        byModel: Array.from(byModel, ([model, tokens]) => ({ model, tokens }))
          .sort((a, b) => b.tokens - a.tokens),
      };
    };
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const dailyUsage = usageSince(Math.floor(midnight.getTime() / 1000));
    const weeklyUsage = usageSince(weeklyStartSeconds || Math.floor(midnight.getTime() / 1000));
    dailyTokens = dailyUsage.total;
    weeklyTokens = weeklyUsage.total;
    weeklyModelUsage = weeklyUsage.byModel;
    db.close();
  } catch (_) {}

  const current = activeTurn ? activeTurn.thread : threads[0] || null;
  return {
    running: !!activeTurn,
    current: current && {
      id: current.id,
      title: current.title || "未命名任务",
      updatedAt: Number(current.updated_at_ms || current.updated_at * 1000),
      startedAt: activeTurn ? activeTurn.startedAt : Number(current.updated_at_ms || current.updated_at * 1000),
      tokensUsed: Number(current.tokens_used || 0),
      model: current.model || "",
    },
    dailyTokens,
    weeklyTokens,
    weeklyModelUsage,
    recent: threads.slice(0, 3).map(t => ({
      id: t.id,
      title: t.title || "未命名任务",
      updatedAt: Number(t.updated_at_ms || t.updated_at * 1000),
    })),
  };
}
function attachToCodexWindow() {
  if (!win || win.isDestroyed()) return;
  const handle = process.arch === "x64"
    ? Number(win.getNativeWindowHandle().readBigUInt64LE(0))
    : win.getNativeWindowHandle().readUInt32LE(0);
  execFile(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "set-codex-owner.ps1"), "-WidgetHandle", String(handle)],
    { windowsHide: true },
    () => {},
  );
}

function readCodexDesktopState() {
  if (process.platform === "darwin") {
    return new Promise(resolve => {
      execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); const apps=$.NSWorkspace.sharedWorkspace.runningApplications.js.filter(app => app.bundleIdentifier.js === "com.openai.codex"); JSON.stringify({open:apps.length>0,frontmost:apps.some(app => app.active)})'], (err, stdout) => {
        if (err) return resolve({ open: false, frontmost: false });
        try {
          resolve(JSON.parse(stdout));
        } catch (_) { resolve({ open: false, frontmost: false }); }
      });
    });
  }
  if (process.platform !== "win32") return Promise.resolve({ open: false, frontmost: false });
  return new Promise(resolve => {
    execFile("tasklist.exe", ["/FI", "IMAGENAME eq ChatGPT.exe", "/FO", "CSV", "/NH"], { windowsHide: true }, (err, stdout) => {
      resolve({ open: !err && /ChatGPT\.exe/i.test(stdout || ""), frontmost: false });
    });
  });
}

async function makeSnapshot() {
  const primaryRate = lastRateLimits && lastRateLimits.primary;
  const secondaryRate = lastRateLimits && lastRateLimits.secondary;
  const rates = [primaryRate, secondaryRate].filter(Boolean);
  const fiveHourRate = rates.find(rate => Number(rate.windowDurationMins) === 300) || null;
  const weeklyRate = rates.find(rate => Number(rate.windowDurationMins) === 10080) || null;
  const weeklyStartSeconds = weeklyRate && weeklyRate.resetsAt
    ? Number(weeklyRate.resetsAt) - Number(weeklyRate.windowDurationMins) * 60
    : 0;
  const activity = queryActivity(weeklyStartSeconds);
  const antigravityActivity = queryAntigravityActivity();
  const authSubscription = readCodexSubscription();
  const manualSubscriptionExpiresAt = readSubscriptionExpiry();
  const [codexState, antigravityState] = await Promise.all([
    readCodexDesktopState(),
    readAntigravityDesktopState(),
  ]);
  const codexOpen = codexState.open;
  const antigravityOpen = antigravityState.open;
  if (process.platform === "darwin") {
    codexIsForeground = codexState.frontmost;
    antigravityIsForeground = antigravityState.frontmost;
    applyWindowLevel();
  }
  const quota = rate => rate ? {
    usedPercent: Number(rate.usedPercent),
    remainingPercent: Math.max(0, 100 - Number(rate.usedPercent)),
    resetsAt: Number(rate.resetsAt) * 1000,
    windowMinutes: Number(rate.windowDurationMins),
  } : null;
  const snapshot = {
    codexOpen,
    running: activity.running,
    current: activity.current,
    recent: activity.recent,
    dailyTokens: activity.dailyTokens,
    weeklyTokens: activity.weeklyTokens,
    weeklyModelUsage: activity.weeklyModelUsage,
    planType: authSubscription.planType || (lastRateLimits && lastRateLimits.planType),
    subscriptionExpiresAt: authSubscription.expiresAt || manualSubscriptionExpiresAt,
    subscriptionExpirySource: authSubscription.expiresAt ? "codex-auth" : (manualSubscriptionExpiresAt ? "manual" : null),
    activeSource,
    activeAgGroup,
    autoSwitchOnForeground,
    antigravity: {
      open: antigravityOpen,
      running: antigravityActivity.running,
      runningCount: antigravityActivity.runningCount,
      current: antigravityActivity.current,
      recent: antigravityActivity.recent,
      todayCount: antigravityActivity.todayCount,
      todaySteps: antigravityActivity.todaySteps,
      totalCount: antigravityActivity.totalCount,
      groups: lastAntigravityUsage ? lastAntigravityUsage.groups : [],
      activeGroup: pickAntigravityGroup(lastAntigravityUsage, activeAgGroup),
      usageUpdatedAt: lastAntigravityUsage ? lastAntigravityUsage.updatedAt : null,
      cliAvailable: !!findAgyBinary(),
      cliInstalling: agyInstalling,
      cliInstallFailed: agyInstallFailed,
    },
    fiveHour: quota(fiveHourRate),
    weekly: quota(weeklyRate),
    rateLimitReached: !!(lastRateLimits && lastRateLimits.rateLimitReachedType),
    checkedAt: Date.now(),
  };
  if (process.platform === "win32" && lastSnapshot && lastSnapshot.running && !snapshot.running && lastSnapshot.current) {
    new Notification({
      title: "Codex 任务已完成",
      body: lastSnapshot.current.title,
      silent: false,
    }).show();
  }
  if (codexOpen && !codexWasOpen && win) {
    win.showInactive();
  }
  if (process.platform === "win32" && lastSnapshot && lastSnapshot.antigravity && lastSnapshot.antigravity.running && !snapshot.antigravity.running && lastSnapshot.antigravity.current) {
    new Notification({
      title: "Antigravity 任务已完成",
      body: lastSnapshot.antigravity.current.title,
      silent: false,
    }).show();
  }
  if (antigravityOpen && !antigravityWasOpen) {
    agyUsageAuthPaused = false;
    if (!SMOKE_TEST) {
      if (findAgyBinary()) refreshAntigravityUsage(true);
      else ensureAgyInstalled(false);
    }
  }
  if ((codexOpen && !codexWasOpen) || (antigravityOpen && !antigravityWasOpen)) {
    userManuallyHidden = false;
  }
  if ((codexOpen || antigravityOpen) && !userManuallyHidden && win && !win.isDestroyed()) {
    hostAutoHidden = false;
    if (!win.isVisible()) {
      win.showInactive();
      applyWindowLevel();
    }
  }
  if (codexOpen || antigravityOpen) {
    hostClosedTicks = 0;
  } else if (!SMOKE_TEST && (codexWasOpen || antigravityWasOpen || hostClosedTicks > 0 || (win && !win.isDestroyed() && win.isVisible()))) {
    hostClosedTicks += 1;
    if (hostClosedTicks >= 2 && win && !win.isDestroyed()) {
      if (win.isVisible()) win.hide();
      hostAutoHidden = true;
      hostClosedTicks = 0;
    }
  }
  codexWasOpen = codexOpen;
  antigravityWasOpen = antigravityOpen;
  lastSnapshot = snapshot;
  if (win && !win.isDestroyed()) win.webContents.send("codex-status", snapshot);
  return snapshot;
}

function startForegroundWatcher() {
  if (process.platform !== "win32") return;
  if (foregroundWatcher && !foregroundWatcher.killed) return;
  foregroundWatcher = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "watch-foreground.ps1")], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  foregroundWatcher.stdout.setEncoding("utf8");
  let buffer = "";
  foregroundWatcher.stdout.on("data", chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    const processName = (lines.pop() || "").trim().toLowerCase();
    if (!win || win.isDestroyed()) return;
    codexIsForeground = processName === "chatgpt" || processName === "codex";
    antigravityIsForeground = processName === "antigravity";
    applyWindowLevel();
    if (autoSwitchOnForeground) {
      if (codexIsForeground && activeSource !== "codex") {
        setActiveSource("codex", false);
      } else if (antigravityIsForeground && activeSource !== "antigravity") {
        setActiveSource("antigravity", false);
      }
    }
  });
  foregroundWatcher.on("exit", () => {
    foregroundWatcher = null;
    setTimeout(startForegroundWatcher, 3000);
  });
}

function applyWindowLevel() {
  if (!win || win.isDestroyed()) return;
  const shouldFloat = alwaysOnTopAll || codexIsForeground || antigravityIsForeground;
  win.setAlwaysOnTop(shouldFloat, shouldFloat ? "floating" : "normal");
  if (shouldFloat && win.isVisible()) win.moveTop();
}

function setActiveSource(source, persist = true) {
  const next = source === "antigravity" ? "antigravity" : "codex";
  const changed = activeSource !== next;
  activeSource = next;
  if (persist) saveSettings();
  if (next === "antigravity" && !SMOKE_TEST && !findAgyBinary()) {
    ensureAgyInstalled(false);
  }
  if (changed) {
    updateTrayMenu();
    if (lastSnapshot) {
      lastSnapshot = { ...lastSnapshot, activeSource, activeAgGroup, autoSwitchOnForeground };
      if (win && !win.isDestroyed()) win.webContents.send("codex-status", lastSnapshot);
    }
  }
}

function setActiveAgGroup(group) {
  activeAgGroup = group === "3p" ? "3p" : "gemini";
  saveSettings();
  if (lastSnapshot) {
    const nextAg = {
      ...(lastSnapshot.antigravity || {}),
      activeGroup: pickAntigravityGroup(lastAntigravityUsage, activeAgGroup),
    };
    lastSnapshot = { ...lastSnapshot, activeAgGroup, antigravity: nextAg };
    if (win && !win.isDestroyed()) win.webContents.send("codex-status", lastSnapshot);
  }
}

function findAgyBinary() {
  const candidates = process.platform === "win32"
    ? [
        path.join(process.env.LOCALAPPDATA || "", "agy", "bin", "agy.exe"),
        path.join(os.homedir(), "AppData", "Local", "agy", "bin", "agy.exe"),
        path.join(os.homedir(), ".local", "bin", "agy.exe"),
      ]
    : [
        path.join(os.homedir(), ".local", "bin", "agy"),
        "/opt/homebrew/bin/agy",
        "/usr/local/bin/agy",
      ];
  const direct = candidates.find(candidate => candidate && fs.existsSync(candidate));
  if (direct) return direct;
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exeName = process.platform === "win32" ? "agy.exe" : "agy";
  for (const dir of pathDirs) {
    const full = path.join(dir, exeName);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function ensureAgyInstalled(force = false) {
  if (SMOKE_TEST || agyInstalling || findAgyBinary()) return Promise.resolve(!!findAgyBinary());
  if (!force && agyInstallAttempted) return Promise.resolve(false);
  agyInstalling = true;
  agyInstallAttempted = true;
  agyInstallFailed = false;
  if (lastSnapshot && win && !win.isDestroyed()) makeSnapshot();
  const cmd = process.platform === "win32"
    ? {
        file: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"],
      }
    : {
        file: "/bin/sh",
        args: ["-c", "curl -fsSL https://antigravity.google/cli/install.sh | sh"],
      };
  return new Promise(resolve => {
    execFile(
      cmd.file,
      cmd.args,
      { windowsHide: true, timeout: 120000, maxBuffer: 2 * 1024 * 1024 },
      async err => {
        agyInstalling = false;
        const ok = !err && !!findAgyBinary();
        agyInstallFailed = !ok;
        if (ok) {
          await refreshAntigravityUsage(true);
        }
        await makeSnapshot();
        resolve(ok);
      },
    );
  });
}

function pickAntigravityGroup(usage, preferredKey) {
  const groups = usage && Array.isArray(usage.groups) ? usage.groups : [];
  if (!groups.length) return null;
  return groups.find(g => g.key === preferredKey) || groups[0];
}

function normalizeAgyQuotaBucket(bucket) {
  if (!bucket || typeof bucket.remaining_fraction !== "number") return null;
  const remainingPercent = Math.max(0, Math.min(100, bucket.remaining_fraction * 100));
  const resetsAt = bucket.reset_time ? Date.parse(bucket.reset_time) : 0;
  return {
    usedPercent: Math.max(0, 100 - remainingPercent),
    remainingPercent,
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : 0,
    windowMinutes: bucket.window === "5h" ? 300 : 10080,
  };
}

function refreshAntigravityUsage(force = false) {
  if (agyUsageRefreshing) return Promise.resolve();
  if (!force && (!antigravityWasOpen || agyUsageAuthPaused)) return Promise.resolve();
  const exe = findAgyBinary();
  if (!exe) return Promise.resolve();
  agyUsageRefreshing = true;
  if (force) agyUsageAuthPaused = false;
  const env = {
    ...process.env,
    AGY_CLI_NONINTERACTIVE_HEADLESS: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  return new Promise(resolve => {
    execFile(
      exe,
      ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s"],
      { windowsHide: true, timeout: 20000, maxBuffer: 512 * 1024, env },
      (err, stdout, stderr) => {
        agyUsageRefreshing = false;
        const combined = `${stdout || ""}\n${stderr || ""}`.toLowerCase();
        if (/validation_required|verify your account|authentication required|not authenticated|invalid_grant/.test(combined)) {
          agyUsageAuthPaused = true;
          return resolve();
        }
        if (err || !stdout) return resolve();
        try {
          const parsed = JSON.parse(String(stdout).trim());
          const rawGroups = parsed && parsed.status === "SUCCESS" && parsed.command && parsed.command.data && Array.isArray(parsed.command.data.groups)
            ? parsed.command.data.groups
            : [];
          const groups = rawGroups.map(group => {
            const buckets = Array.isArray(group.buckets) ? group.buckets : [];
            const weeklyBucket = buckets.find(b => b.window === "weekly" || /weekly/i.test(String(b.id || "")));
            const fiveHourBucket = buckets.find(b => b.window === "5h" || /5h/i.test(String(b.id || "")));
            const isThirdParty = /claude|gpt|3p/i.test(String(group.name || "") + " " + buckets.map(b => b.id).join(" "));
            return {
              key: isThirdParty ? "3p" : "gemini",
              label: isThirdParty ? "Claude / GPT" : "Gemini",
              name: group.name || (isThirdParty ? "Claude & GPT" : "Gemini"),
              weekly: normalizeAgyQuotaBucket(weeklyBucket),
              fiveHour: normalizeAgyQuotaBucket(fiveHourBucket),
            };
          }).filter(g => g.weekly || g.fiveHour);
          if (groups.length) {
            agyUsageAuthPaused = false;
            lastAntigravityUsage = { groups, updatedAt: Date.now() };
            if (lastSnapshot && win && !win.isDestroyed()) {
              makeSnapshot();
            }
          }
        } catch (_) {}
        resolve();
      },
    );
  });
}

function setAutoSwitchOnForeground(enabled) {
  autoSwitchOnForeground = !!enabled;
  saveSettings();
  updateTrayMenu();
  if (lastSnapshot) {
    lastSnapshot = { ...lastSnapshot, activeSource, autoSwitchOnForeground };
    if (win && !win.isDestroyed()) win.webContents.send("codex-status", lastSnapshot);
  }
}

function parseSqliteTimestamp(value) {
  if (!value) return 0;
  const normalized = String(value).trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function queryAntigravityActivity() {
  const empty = { running: false, runningCount: 0, current: null, recent: [], todayCount: 0, todaySteps: 0, totalCount: 0 };
  if (!fs.existsSync(ANTIGRAVITY_DB)) return empty;
  let db;
  try {
    db = new DatabaseSync(ANTIGRAVITY_DB, { readOnly: true });
    const rows = db.prepare(`
      SELECT conversation_id, title, step_count, status, not_fully_idle, last_modified_time, last_user_input_time
      FROM conversation_summaries
      WHERE parent_conversation_id = '' AND killed = 0
      ORDER BY last_modified_time DESC
      LIMIT 50
    `).all();
    const totalRow = db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM conversation_summaries
      WHERE parent_conversation_id = '' AND killed = 0
    `).get();
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const midnightMs = midnight.getTime();
    let todayCount = 0;
    let todaySteps = 0;
    const mapped = rows.map(row => {
      const updatedAt = parseSqliteTimestamp(row.last_modified_time);
      const startedAt = parseSqliteTimestamp(row.last_user_input_time) || updatedAt;
      const running = row.status === "CASCADE_RUN_STATUS_RUNNING" || Number(row.not_fully_idle) === 1;
      const stepCount = Number(row.step_count || 0);
      if (updatedAt >= midnightMs) {
        todayCount += 1;
        todaySteps += stepCount;
      }
      return {
        id: row.conversation_id,
        title: (row.title || "").trim() || "未命名会话",
        stepCount,
        status: row.status || "",
        running,
        updatedAt,
        startedAt,
      };
    });
    const runningItems = mapped.filter(item => item.running);
    const current = runningItems[0] || mapped[0] || null;
    return {
      running: runningItems.length > 0,
      runningCount: runningItems.length,
      current,
      recent: mapped.slice(0, 5),
      todayCount,
      todaySteps,
      totalCount: Number(totalRow && totalRow.cnt || mapped.length),
    };
  } catch (_) {
    return empty;
  } finally {
    if (db) {
      try { db.close(); } catch (_) {}
    }
  }
}

function readAntigravityDesktopState() {
  if (process.platform === "darwin") {
    return new Promise(resolve => {
      execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); const apps=$.NSWorkspace.sharedWorkspace.runningApplications.js.filter(app => /antigravity/i.test(String(app.bundleIdentifier ? app.bundleIdentifier.js : "") || String(app.localizedName ? app.localizedName.js : ""))); JSON.stringify({open:apps.length>0,frontmost:apps.some(app => app.active)})'], (err, stdout) => {
        if (err) return resolve({ open: false, frontmost: false });
        try { resolve(JSON.parse(stdout)); } catch (_) { resolve({ open: false, frontmost: false }); }
      });
    });
  }
  if (process.platform !== "win32") return Promise.resolve({ open: false, frontmost: false });
  return new Promise(resolve => {
    execFile("tasklist.exe", ["/FI", "IMAGENAME eq Antigravity.exe", "/FO", "CSV", "/NH"], { windowsHide: true }, (err, stdout) => {
      resolve({ open: !err && /Antigravity\.exe/i.test(stdout || ""), frontmost: false });
    });
  });
}

function focusAntigravityWindow() {
  if (process.platform !== "win32") return;
  execFile(
    "powershell.exe",
    ["-NoProfile", "-Command", "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class WinFocus { [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr h, int n); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); }'; $p = Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if ($p) { [WinFocus]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null; [WinFocus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null }"],
    { windowsHide: true },
    () => {},
  );
}

function setAlwaysOnTopAll(enabled) {
  alwaysOnTopAll = !!enabled;
  saveSettings();
  applyWindowLevel();
  updateTrayMenu();
}

function setOpenAtLogin(enabled) {
  openAtLogin = !!enabled;
  saveSettings();
  if (!SMOKE_TEST && app.isPackaged && (process.platform === "win32" || process.platform === "darwin")) {
    try { app.setLoginItemSettings({ openAtLogin }); } catch (_) {}
  }
  updateTrayMenu();
}

function createTooltipWindow() {
  tooltipWin = new BrowserWindow({
    width: 145,
    height: 84,
    frame: false,
    transparent: true,
    resizable: true,
    show: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    parent: win,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  tooltipWin.loadFile("tooltip.html");
  tooltipWin.webContents.on("did-finish-load", () => {
    if (pendingTooltipText) tooltipWin.webContents.send("quota-tooltip", pendingTooltipText);
  });
}

function showQuotaTooltip(detail) {
  if (!tooltipWin || tooltipWin.isDestroyed() || !win || win.isDestroyed()) return;
  if (tooltipHideTimer) {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = null;
  }
  const payload = typeof detail === "string" ? { title: "后续预测窗口", text: detail } : detail || {};
  pendingTooltipText = payload;
  const lines = String(payload.text || "").split(/\r?\n/).filter(Boolean);
  const modelCount = Array.isArray(payload.models) ? payload.models.length : 0;
  const recentCount = Array.isArray(payload.recent) ? payload.recent.length : 0;
  const groupCount = Array.isArray(payload.groups) ? payload.groups.length : 0;
  const tooltipHeight = payload.kind === "weekly" ? 92 + Math.max(1, modelCount) * 18 : payload.kind === "ag-usage" ? 96 + Math.max(1, groupCount) * 20 : payload.kind === "ag-recent" ? 92 + Math.max(1, recentCount) * 20 : (payload.kind === "task" || payload.kind === "ag-task") ? 104 : Math.max(52, 31 + lines.length * 17);
  const tooltipWidth = payload.kind === "weekly" ? 205 : payload.kind === "ag-usage" ? 236 : payload.kind === "ag-recent" ? 248 : (payload.kind === "task" || payload.kind === "ag-task") ? 220 : 145;

  tooltipWin.setSize(tooltipWidth, tooltipHeight, false);
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor).workArea;
  const size = tooltipWin.getBounds();
  const x = Math.max(display.x + 6, Math.min(cursor.x - Math.round(size.width / 2), display.x + display.width - size.width - 6));
  const y = Math.max(display.y + 6, Math.min(cursor.y + 16, display.y + display.height - size.height - 6));
  tooltipWin.setPosition(x, y, false);
  tooltipWin.showInactive();
  tooltipWin.webContents.send("quota-tooltip", payload);
}
function hideQuotaTooltip() {
  if (!tooltipWin || tooltipWin.isDestroyed()) return;
  if (tooltipHideTimer) clearTimeout(tooltipHideTimer);
  tooltipHideTimer = setTimeout(() => {
    if (!tooltipWin || tooltipWin.isDestroyed()) return;
    tooltipWin.webContents.send("quota-tooltip-hide");
    tooltipHideTimer = setTimeout(() => {
      if (tooltipWin && !tooltipWin.isDestroyed()) tooltipWin.hide();
      tooltipHideTimer = null;
    }, 110);
  }, 55);
}
function setWidgetCompact(compact) {
  if (!win || win.isDestroyed()) return;
  const display = screen.getDisplayMatching(win.getBounds());
  const area = display.workArea;
  const width = Math.min(compact ? 337 : 492, area.width - 24);
  const bounds = win.getBounds();
  if (bounds.width === width) return;
  win.setResizable(true);
  win.setBounds({ x: area.x + Math.round((area.width - width) / 2), y: bounds.y, width, height: 78 }, false);
  win.setResizable(false);
}

function createWindow() {
  const area = screen.getPrimaryDisplay().workArea;
  const widgetWidth = Math.min(492, area.width - 24);
  win = new BrowserWindow({
    width: widgetWidth,
    height: 78,
    icon: path.join(__dirname, "icon.png"),
    x: area.x + Math.round((area.width - widgetWidth) / 2),
    y: area.y + 8,
    frame: false,
    transparent: true,
    resizable: false,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: alwaysOnTopAll,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile("index.html");
  win.on("closed", () => { win = null; });
  win.webContents.on("did-finish-load", async () => {
    await makeSnapshot();
    if (SMOKE_TEST) {
      console.log("CodexMonitor smoke test passed");
      app.quit();
    }
  });
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const sourceLabel = activeSource === "antigravity" ? "Antigravity" : "Codex";
  tray.setToolTip(alwaysOnTopAll ? `${sourceLabel} 状态 · 已始终置顶` : `${sourceLabel} 状态`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "显示 / 隐藏", click: () => {
      if (!win || win.isDestroyed()) return;
      if (win.isVisible()) { userManuallyHidden = true; win.hide(); }
      else { userManuallyHidden = false; hostAutoHidden = false; win.show(); applyWindowLevel(); }
    } },
    { label: "立即刷新", click: async () => { await Promise.all([refreshRateLimits(), refreshAntigravityUsage(true)]); await makeSnapshot(); } },
    { type: "separator" },
    {
      label: "切换到 Codex",
      type: "radio",
      checked: activeSource === "codex",
      click: () => setActiveSource("codex"),
    },
    {
      label: "切换到 Antigravity",
      type: "radio",
      checked: activeSource === "antigravity",
      click: () => setActiveSource("antigravity"),
    },
    {
      label: "跟随前台自动切换",
      type: "checkbox",
      checked: autoSwitchOnForeground,
      click: item => setAutoSwitchOnForeground(item.checked),
    },
    { type: "separator" },
    {
      label: "始终置顶所有窗口",
      type: "checkbox",
      checked: alwaysOnTopAll,
      click: item => setAlwaysOnTopAll(item.checked),
    },
    {
      label: "开机静默驻留托盘",
      type: "checkbox",
      checked: openAtLogin,
      click: item => setOpenAtLogin(item.checked),
    },
    { type: "separator" },
    { label: "退出小组件", click: () => app.quit() },
  ]));
}

function createTray() {
  const isMac = process.platform === "darwin";
  const icon = nativeImage.createFromPath(path.join(__dirname, isMac ? "iconTemplate.png" : "icon.png"));
  if (isMac) icon.setTemplateImage(true);
  tray = new Tray(isMac ? icon : icon.resize({ width: 16, height: 16 }));
  updateTrayMenu();
  if (!isMac) tray.on("click", () => {
    if (!win || win.isDestroyed()) return;
    if (win.isVisible()) { userManuallyHidden = true; win.hide(); }
    else { userManuallyHidden = false; hostAutoHidden = false; win.show(); applyWindowLevel(); }
  });
}

app.whenReady().then(() => {
  readSettings();
  if (process.platform === "win32") {
    app.setAppUserModelId("com.openai.codex.status-widget");
    if (!SMOKE_TEST) app.setLoginItemSettings({ openAtLogin: app.isPackaged ? openAtLogin : false });
  } else if (process.platform === "darwin") {
    app.dock.hide();
    if (!SMOKE_TEST) app.setLoginItemSettings({ openAtLogin: app.isPackaged ? openAtLogin : false });
  }
  createWindow();
  createTray();
  createTooltipWindow();
  startForegroundWatcher();
  startAppServer();
  setInterval(restartAppServerAfterAccountChange, 2000);
  setInterval(refreshRateLimits, 30000);
  if (!SMOKE_TEST) setInterval(() => refreshAntigravityUsage(false), 60000);
  setInterval(makeSnapshot, 3000);
});

ipcMain.handle("get-status", makeSnapshot);
ipcMain.handle("set-subscription-expiry", async (_event, dateText) => {
  const expiresAt = saveSubscriptionExpiry(dateText);
  await makeSnapshot();
  return expiresAt;
});
ipcMain.on("set-widget-compact", (_event, compact) => setWidgetCompact(!!compact));
ipcMain.on("hide-widget", () => { if (win && !win.isDestroyed()) { userManuallyHidden = true; win.hide(); } });
ipcMain.on("open-codex", () => shell.openExternal("codex://"));
ipcMain.on("open-antigravity", () => focusAntigravityWindow());
ipcMain.on("set-active-source", (_event, source) => setActiveSource(source));
ipcMain.on("set-ag-group", (_event, group) => setActiveAgGroup(group));
ipcMain.on("install-agy-cli", () => ensureAgyInstalled(true));
ipcMain.on("open-task", (_event, threadId) => shell.openExternal(`codex://thread/${encodeURIComponent(threadId)}`));
ipcMain.on("refresh-status", async () => { if (!findAgyBinary() && activeSource === "antigravity") await ensureAgyInstalled(true); await Promise.all([refreshRateLimits(), refreshAntigravityUsage(true)]); await makeSnapshot(); });
ipcMain.on("show-quota-tooltip", (_event, text) => showQuotaTooltip(text));
ipcMain.on("hide-quota-tooltip", hideQuotaTooltip);

app.on("before-quit", () => {
  if (tooltipHideTimer) clearTimeout(tooltipHideTimer);
  if (appServer && !appServer.killed) appServer.kill();
  if (foregroundWatcher && !foregroundWatcher.killed) foregroundWatcher.kill();
});
app.on("window-all-closed", event => event.preventDefault());
