import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_LOCK_TIMEOUT_MS = 3000;
const DEFAULT_STALE_LOCK_MS = 25000;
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

export function createEmptyState() {
  return {
    viewerPanes: {},
    knownFiles: {},
    seededRoots: [],
    history: [],
    activeIndex: 0,
    watchedRoots: [],
  };
}

function sanitizeState(raw) {
  const base = createEmptyState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return base;
  }

  if (raw.viewerPanes && typeof raw.viewerPanes === "object" && !Array.isArray(raw.viewerPanes)) {
    for (const [tabId, paneId] of Object.entries(raw.viewerPanes)) {
      if (typeof tabId === "string" && typeof paneId === "string" && tabId && paneId) {
        base.viewerPanes[tabId] = paneId;
      }
    }
  }

  if (raw.knownFiles && typeof raw.knownFiles === "object" && !Array.isArray(raw.knownFiles)) {
    for (const [key, mtime] of Object.entries(raw.knownFiles)) {
      if (typeof key === "string" && Number.isFinite(mtime)) {
        base.knownFiles[key] = mtime;
      }
    }
  }

  if (Array.isArray(raw.seededRoots)) {
    base.seededRoots = [...new Set(raw.seededRoots.filter((r) => typeof r === "string" && r.length > 0))];
  }

  if (Array.isArray(raw.watchedRoots)) {
    base.watchedRoots = [...new Set(raw.watchedRoots.filter((r) => typeof r === "string" && r.length > 0))];
  }

  if (Array.isArray(raw.history)) {
    base.history = raw.history.filter(
      (item) => item && typeof item === "object" && typeof item.path === "string" && item.path.length > 0,
    );
  }

  if (Number.isInteger(raw.activeIndex) && raw.activeIndex >= 0) {
    base.activeIndex = Math.min(raw.activeIndex, Math.max(0, base.history.length - 1));
  }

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

export function upsertHistoryEntry(state, entry, options = {}) {
  const maxHistory = options.maxHistory ?? 50;
  const platform = options.platform ?? process.platform;
  const targetKey = normalizePathKey(entry.path, platform);
  if (!targetKey) {
    return state;
  }

  const filtered = state.history.filter(
    (item) => normalizePathKey(item.path, platform) !== targetKey,
  );

  const normalizedEntry = {
    path: path.resolve(entry.path),
    title: entry.title || path.basename(entry.path),
    detectedAt: entry.detectedAt ?? new Date().toISOString(),
    mtimeMs: Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : Date.now(),
    sourcePaneId: entry.sourcePaneId ?? null,
    agent: entry.agent ?? null,
  };

  state.history = [normalizedEntry, ...filtered].slice(0, maxHistory);
  return state;
}

export function addWatchedRoot(state, rootPath, options = {}) {
  const platform = options.platform ?? process.platform;
  if (typeof rootPath !== "string" || rootPath.trim() === "") {
    return false;
  }
  const resolved = path.resolve(rootPath);
  const key = normalizePathKey(resolved, platform);
  const exists = state.watchedRoots.some(
    (existing) => normalizePathKey(existing, platform) === key,
  );
  if (exists) {
    return false;
  }
  state.watchedRoots.push(resolved);
  return true;
}

export function removeViewerPaneByPaneId(state, paneId) {
  if (!paneId || typeof paneId !== "string") {
    return false;
  }
  let removed = false;
  for (const [tabId, currentPaneId] of Object.entries(state.viewerPanes)) {
    if (currentPaneId === paneId) {
      delete state.viewerPanes[tabId];
      removed = true;
    }
  }
  return removed;
}

export function removeViewerPaneByTabId(state, tabId) {
  if (!tabId || typeof tabId !== "string") {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(state.viewerPanes, tabId)) {
    delete state.viewerPanes[tabId];
    return true;
  }
  return false;
}
