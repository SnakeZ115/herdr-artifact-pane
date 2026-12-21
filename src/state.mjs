import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_LOCK_TIMEOUT_MS = 10000;
const DEFAULT_STALE_LOCK_MS = 25000;
const DEFAULT_MAX_SESSIONS = 30;
const DEFAULT_MAX_HISTORY = 50;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, ms);
}

export function normalizePathKey(filePath, platform = process.platform) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    return "";
  }
  const resolved = path.resolve(filePath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function getStateDir(env = process.env) {
  if (env.HERDR_PLUGIN_STATE_DIR && env.HERDR_PLUGIN_STATE_DIR.trim() !== "") {
    return env.HERDR_PLUGIN_STATE_DIR;
  }
  return path.join(os.tmpdir(), "herdr-artifact-pane-state");
}

export function getStatePath(options = {}) {
  const stateDir = options.stateDir ?? getStateDir(options.env);
  return path.join(stateDir, "state.json");
}

export function getLockPath(options = {}) {
  const stateDir = options.stateDir ?? getStateDir(options.env);
  return path.join(stateDir, "state.lock");
}

export function buildSessionKey({ agent, agentSessionId, sourcePaneId, tabId } = {}) {
  if (agentSessionId && String(agentSessionId).trim() !== "") {
    const normalizedAgent =
      agent && String(agent).trim() !== "" ? String(agent).trim().toLowerCase() : "agent";
    return `session:${normalizedAgent}:${String(agentSessionId).trim()}`;
  }
  if (sourcePaneId && String(sourcePaneId).trim() !== "") {
    return `pane:${String(sourcePaneId).trim()}`;
  }
  if (tabId && String(tabId).trim() !== "") {
    return `tab:${String(tabId).trim()}`;
  }
  return "tab:default";
}

export function createEmptySession(sessionKey, meta = {}) {
  const nowIso = meta.updatedAt ?? new Date().toISOString();
  return {
    sessionKey: String(sessionKey),
    agentSessionId: meta.agentSessionId ? String(meta.agentSessionId) : null,
    agent: meta.agent ? String(meta.agent) : null,
    tabId: meta.tabId ? String(meta.tabId) : null,
    sourcePaneId: meta.sourcePaneId ? String(meta.sourcePaneId) : null,
    viewerPaneId: meta.viewerPaneId ? String(meta.viewerPaneId) : null,
    roots: [],
    knownFiles: {},
    seededRoots: [],
    history: [],
    activeIndex: 0,
    createdAt: meta.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
}

export function createEmptyState() {
  return {
    schemaVersion: 2,
    sessions: {},
    globalHistory: [],
  };
}

function sanitizeHistoryList(rawHistory) {
  if (!Array.isArray(rawHistory)) {
    return [];
  }
  return rawHistory.filter(
    (item) => item && typeof item === "object" && typeof item.path === "string" && item.path.length > 0,
  );
}

function sanitizeSession(sessionKey, raw) {
  const base = createEmptySession(sessionKey);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }

  base.agentSessionId =
    typeof raw.agentSessionId === "string" && raw.agentSessionId.trim() !== ""
      ? raw.agentSessionId
      : null;
  base.agent = typeof raw.agent === "string" && raw.agent.trim() !== "" ? raw.agent : null;
  base.tabId = typeof raw.tabId === "string" && raw.tabId.trim() !== "" ? raw.tabId : null;
  base.sourcePaneId =
    typeof raw.sourcePaneId === "string" && raw.sourcePaneId.trim() !== ""
      ? raw.sourcePaneId
      : null;
  base.viewerPaneId =
    typeof raw.viewerPaneId === "string" && raw.viewerPaneId.trim() !== ""
      ? raw.viewerPaneId
      : null;

  if (Array.isArray(raw.roots)) {
    base.roots = [...new Set(raw.roots.filter((r) => typeof r === "string" && r.length > 0))];
  }

  if (raw.knownFiles && typeof raw.knownFiles === "object" && !Array.isArray(raw.knownFiles)) {
    for (const [key, mtime] of Object.entries(raw.knownFiles)) {
      if (typeof key === "string" && Number.isFinite(mtime)) {
        base.knownFiles[key] = mtime;
      }
    }
  }

  if (Array.isArray(raw.seededRoots)) {
    base.seededRoots = [
      ...new Set(raw.seededRoots.filter((r) => typeof r === "string" && r.length > 0)),
    ];
  }

  base.history = sanitizeHistoryList(raw.history);

  if (Number.isInteger(raw.activeIndex) && raw.activeIndex >= 0) {
    base.activeIndex = Math.min(raw.activeIndex, Math.max(0, base.history.length - 1));
  }

  base.updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.trim() !== ""
      ? raw.updatedAt
      : base.updatedAt;

  base.createdAt =
    typeof raw.createdAt === "string" && raw.createdAt.trim() !== ""
      ? raw.createdAt
      : base.updatedAt;

  return base;
}

function sanitizeState(raw) {
  const base = createEmptyState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }

  // Migrate v1 flat state cleanly to v2 without losing prior history.
  if (raw.schemaVersion !== 2 && !raw.sessions) {
    base.globalHistory = sanitizeHistoryList(raw.history).slice(0, DEFAULT_MAX_HISTORY);
    return base;
  }

  if (raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)) {
    for (const [key, session] of Object.entries(raw.sessions)) {
      if (typeof key === "string" && key.trim() !== "") {
        base.sessions[key] = sanitizeSession(key, session);
      }
    }
  }

  base.globalHistory = sanitizeHistoryList(raw.globalHistory).slice(0, DEFAULT_MAX_HISTORY);
  return base;
}

export function loadState(options = {}) {
  const statePath = getStatePath(options);
  if (!fs.existsSync(statePath)) {
    return createEmptyState();
  }
  try {
    const content = fs.readFileSync(statePath, "utf8");
    return sanitizeState(JSON.parse(content));
  } catch {
    return createEmptyState();
  }
}

export function saveState(state, options = {}) {
  const statePath = getStatePath(options);
  const stateDir = path.dirname(statePath);
  fs.mkdirSync(stateDir, { recursive: true });

  const normalized = sanitizeState(state);
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;
  const nonce = crypto.randomBytes(4).toString("hex");
  const tmpPath = path.join(stateDir, `state.${process.pid}.${Date.now()}.${nonce}.tmp`);

  fs.writeFileSync(tmpPath, payload, "utf8");

  const maxAttempts = options.renameRetries ?? 6;
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.renameSync(tmpPath, statePath);
      return normalized;
    } catch (err) {
      lastError = err;
      if (!err || !RENAME_RETRY_CODES.has(err.code) || attempt === maxAttempts - 1) {
        break;
      }
      // Windows file watchers (fs.watch) can briefly lock the target during atomic replace.
      sleepSync(20 * (attempt + 1));
    }
  }

  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // Ignore cleanup errors.
  }
  throw lastError;
}

export async function withStateLock(fn, options = {}) {
  const lockPath = getLockPath(options);
  const stateDir = path.dirname(lockPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;

  fs.mkdirSync(stateDir, { recursive: true });

  const deadline = Date.now() + timeoutMs;
  const lockToken = crypto.randomBytes(8).toString("hex");
  let delayMs = 15;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token: lockToken, createdAt: Date.now() }),
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (!err || err.code !== "EEXIST") {
        throw err;
      }

      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleLockMs) {
          try {
            fs.unlinkSync(lockPath);
          } catch (unlinkErr) {
            if (!unlinkErr || unlinkErr.code !== "ENOENT") {
              // Another process may hold or replace it; continue retry loop.
            }
          }
          continue;
        }
      } catch (statErr) {
        if (statErr && statErr.code === "ENOENT") {
          continue;
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for state lock at ${lockPath}`);
      }

      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, 150);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (current?.token === lockToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Lock file already removed or owned by another process.
    }
  }
}

export function getOrCreateSession(state, sessionKey, meta = {}) {
  const key = String(sessionKey);
  if (!state.sessions || typeof state.sessions !== "object") {
    state.sessions = {};
  }
  let session = state.sessions[key];
  if (!session) {
    session = createEmptySession(key, meta);
    state.sessions[key] = session;
  } else {
    if (meta.agentSessionId) session.agentSessionId = String(meta.agentSessionId);
    if (meta.agent) session.agent = String(meta.agent);
    if (meta.tabId) session.tabId = String(meta.tabId);
    if (meta.sourcePaneId) session.sourcePaneId = String(meta.sourcePaneId);
    session.updatedAt = meta.updatedAt ?? new Date().toISOString();
  }
  return session;
}

function upsertIntoHistoryArray(history, entry, options = {}) {
  const maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
  const platform = options.platform ?? process.platform;
  const targetKey = normalizePathKey(entry.path, platform);
  if (!targetKey) {
    return history;
  }

  const filtered = history.filter(
    (item) => normalizePathKey(item.path, platform) !== targetKey,
  );

  const normalizedEntry = {
    path: path.resolve(entry.path),
    title: entry.title || path.basename(entry.path),
    detectedAt: entry.detectedAt ?? new Date().toISOString(),
    mtimeMs: Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : Date.now(),
    sourcePaneId: entry.sourcePaneId ?? null,
    agent: entry.agent ?? null,
    sessionKey: entry.sessionKey ?? null,
  };

  return [normalizedEntry, ...filtered].slice(0, maxHistory);
}

export function upsertSessionHistoryEntry(session, entry, options = {}) {
  session.history = upsertIntoHistoryArray(
    session.history ?? [],
    { ...entry, sessionKey: entry.sessionKey ?? session.sessionKey ?? null },
    options,
  );
  return session;
}

export function upsertGlobalHistoryEntry(state, entry, options = {}) {
  state.globalHistory = upsertIntoHistoryArray(state.globalHistory ?? [], entry, options);
  return state;
}

export function addSessionRoot(session, rootPath, options = {}) {
  const platform = options.platform ?? process.platform;
  if (typeof rootPath !== "string" || rootPath.trim() === "") {
    return false;
  }
  const resolved = path.resolve(rootPath);
  const key = normalizePathKey(resolved, platform);
  const exists = (session.roots ?? []).some(
    (existing) => normalizePathKey(existing, platform) === key,
  );
  if (exists) {
    return false;
  }
  if (!Array.isArray(session.roots)) {
    session.roots = [];
  }
  session.roots.push(resolved);
  return true;
}

export function findViewerPaneIds(state) {
  const ids = new Set();
  for (const session of Object.values(state.sessions ?? {})) {
    if (session?.viewerPaneId) {
      ids.add(session.viewerPaneId);
    }
  }
  return [...ids];
}

export function clearViewerPaneByPaneId(state, paneId) {
  if (!paneId || typeof paneId !== "string") {
    return false;
  }
  let cleared = false;
  for (const session of Object.values(state.sessions ?? {})) {
    if (session?.viewerPaneId === paneId) {
      session.viewerPaneId = null;
      cleared = true;
    }
  }
  return cleared;
}

export function clearViewerPaneByTabId(state, tabId) {
  if (!tabId || typeof tabId !== "string") {
    return false;
  }
  let cleared = false;
  for (const session of Object.values(state.sessions ?? {})) {
    if (session?.tabId === tabId && session.viewerPaneId) {
      session.viewerPaneId = null;
      cleared = true;
    }
  }
  return cleared;
}

export function pruneStaleSessions(
  state,
  maxSessions = DEFAULT_MAX_SESSIONS,
  protectedKeys = [],
) {
  const entries = Object.entries(state.sessions ?? {});
  if (entries.length <= maxSessions) {
    return false;
  }

  const protectedSet = new Set(protectedKeys.filter(Boolean).map(String));
  const active = entries.filter(([k, s]) => Boolean(s?.viewerPaneId) || protectedSet.has(k));
  const inactive = entries
    .filter(([k, s]) => !s?.viewerPaneId && !protectedSet.has(k))
    .sort(([, a], [, b]) => {
      const aTime = Date.parse(a?.updatedAt || "") || 0;
      const bTime = Date.parse(b?.updatedAt || "") || 0;
      return bTime - aTime;
    });

  const keepBudget = Math.max(0, maxSessions - active.length);
  const kept = new Map([...active, ...inactive.slice(0, keepBudget)]);

  let pruned = false;
  for (const key of Object.keys(state.sessions)) {
    if (!kept.has(key)) {
      delete state.sessions[key];
      pruned = true;
    }
  }
  return pruned;
}
