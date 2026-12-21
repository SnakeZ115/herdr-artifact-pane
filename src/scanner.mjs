import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHomePath } from "./config.mjs";
import {
  normalizePathKey,
  upsertGlobalHistoryEntry,
  upsertSessionHistoryEntry,
} from "./state.mjs";

const TITLE_READ_BYTES = 4096;
const SAFE_SESSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function isValidSessionId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    SAFE_SESSION_ID_REGEX.test(id) &&
    !id.includes("..")
  );
}

function escapeRegExp(str) {
  return str.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

export function globToRegExp(pattern, { caseInsensitive = process.platform === "win32" } = {}) {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\/+/, "");
  let regex = "^";
  let i = 0;

  while (i < normalized.length) {
    if (normalized.slice(i, i + 3) === "**/") {
      regex += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (normalized.slice(i, i + 2) === "**") {
      regex += ".*";
      i += 2;
      continue;
    }
    const ch = normalized[i];
    if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegExp(ch);
    }
    i += 1;
  }

  regex += "$";
  return new RegExp(regex, caseInsensitive ? "i" : "");
}

function splitGlobalPattern(pattern, homeDir) {
  const expanded = expandHomePath(pattern, homeDir);
  const segments = expanded.split(/[\\/]+/);
  const staticSegments = [];
  let wildcardIndex = -1;

  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i].includes("*") || segments[i].includes("?")) {
      wildcardIndex = i;
      break;
    }
    staticSegments.push(segments[i]);
  }

  if (wildcardIndex === -1) {
    const dir = path.dirname(expanded);
    const base = path.basename(expanded);
    return { baseDir: dir, relativePattern: base };
  }

  let baseDir = staticSegments.join(path.sep);
  if (/^[a-zA-Z]:$/.test(baseDir)) {
    baseDir += path.sep;
  } else if (baseDir === "" && expanded.startsWith("/")) {
    baseDir = "/";
  }

  const relativePattern = segments.slice(wildcardIndex).join("/");
  return { baseDir, relativePattern };
}

export function scopeGlobalPatternForSession(pattern, session) {
  const normalized = String(pattern).replace(/\\/g, "/");
  const agent = session?.agent ? String(session.agent).toLowerCase() : null;
  const agentSessionId = session?.agentSessionId ? String(session.agentSessionId).trim() : null;

  if (normalized.includes(".gemini/antigravity-cli/brain/")) {
    if (agent && agent !== "agy" && agent !== "gemini") {
      return null;
    }
    // Never scan the entire multi-session brain directory when no valid session ID is known.
    if (!agentSessionId || !isValidSessionId(agentSessionId)) {
      return null;
    }
    if (normalized.includes("/brain/**/")) {
      return normalized.replace("/brain/**/", `/brain/${agentSessionId}/`);
    }
    if (normalized.includes("/brain/*/")) {
      return normalized.replace("/brain/*/", `/brain/${agentSessionId}/`);
    }
    if (normalized.endsWith("/brain/**")) {
      return `${normalized.slice(0, -2)}${agentSessionId}/**`;
    }
    return normalized;
  }

  if (normalized.includes(".claude/plans/")) {
    if (agent && agent !== "claude") {
      return null;
    }
  }

  return pattern;
}

export function inferAntigravitySessionId(
  session,
  { homeDir = os.homedir(), now = Date.now(), freshnessWindowMs = 15000, state = null } = {},
) {
  const agent = session?.agent ? String(session.agent).toLowerCase() : null;
  if (agent !== "agy" && agent !== "gemini") {
    return null;
  }
  if (session?.agentSessionId) {
    return session.agentSessionId;
  }

  const brainDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain");
  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const claimedIds = new Set();
  if (state?.sessions && typeof state.sessions === "object") {
    for (const [key, other] of Object.entries(state.sessions)) {
      if (key !== session.sessionKey && other?.agentSessionId) {
        claimedIds.add(String(other.agentSessionId));
      }
    }
  }

  const sessionCreatedAtMs = Date.parse(session.createdAt || "");
  let bestSessionId = null;
  let bestMtimeMs = -1;

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      continue;
    }
    const candidateId = entry.name;
    if (!isValidSessionId(candidateId) || claimedIds.has(candidateId)) {
      continue;
    }

    const candidateDir = path.join(brainDir, candidateId);
    let files;
    try {
      files = fs.readdirSync(candidateDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink() || !file.name.toLowerCase().endsWith(".md")) {
        continue;
      }
      let mtimeMs;
      try {
        mtimeMs = fs.statSync(path.join(candidateDir, file.name)).mtimeMs;
      } catch {
        continue;
      }

      if (mtimeMs > now + 5000) {
        continue;
      }
      const withinFreshnessWindow = now - mtimeMs <= freshnessWindowMs;
      const createdAfterSessionStart =
        Number.isFinite(sessionCreatedAtMs) && mtimeMs >= sessionCreatedAtMs - 5000;

      if ((withinFreshnessWindow || createdAfterSessionStart) && mtimeMs > bestMtimeMs) {
        bestMtimeMs = mtimeMs;
        bestSessionId = candidateId;
      }
    }
  }

  return bestSessionId;
}

export function extractMarkdownTitle(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(TITLE_READ_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, TITLE_READ_BYTES, 0);
    const snippet = buffer.subarray(0, bytesRead).toString("utf8");
    const lines = snippet.split(/\r?\n/);

    let startIndex = 0;
    if (lines[0]?.trim() === "---") {
      for (let i = 1; i < lines.length; i += 1) {
        if (lines[i].trim() === "---") {
          startIndex = i + 1;
          break;
        }
      }
    }

    for (let i = startIndex; i < lines.length; i += 1) {
      const match = lines[i].match(/^#\s+(.+?)\s*#*$/);
      if (match && match[1].trim()) {
        return match[1].trim();
      }
    }
  } catch {
    // Fallback to basename below.
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
  return path.basename(filePath);
}

function compilePattern(pattern, { caseInsensitive = process.platform === "win32" } = {}) {
  const normalized = String(pattern).replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter((seg) => seg.length > 0);
  const segmentRegexes = segments.map((seg) =>
    seg === "**" ? null : globToRegExp(seg, { caseInsensitive }),
  );
  return {
    regex: globToRegExp(normalized, { caseInsensitive }),
    segments,
    segmentRegexes,
  };
}

function canDirectoryMatchPattern(dirSegments, compiled) {
  const { segments, segmentRegexes } = compiled;
  for (let i = 0; i < dirSegments.length; i += 1) {
    if (i >= segments.length) {
      return false;
    }
    if (segments[i] === "**") {
      return true;
    }
    if (i >= segments.length - 1) {
      return false;
    }
    if (!segmentRegexes[i].test(dirSegments[i])) {
      return false;
    }
  }
  return true;
}

function walkMatchingFiles(rootDir, compiledPatterns, { excludeSet, maxScanDepth, platform }) {
  const results = [];

  function walk(currentDir, relativePrefix, dirSegments, depth) {
    if (depth > maxScanDepth) {
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const nameKey = platform === "win32" ? entry.name.toLowerCase() : entry.name;
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (excludeSet.has(nameKey)) {
          continue;
        }
        const nextSegments = [...dirSegments, entry.name];
        if (!compiledPatterns.some((cp) => canDirectoryMatchPattern(nextSegments, cp))) {
          continue;
        }
        walk(fullPath, relPath, nextSegments, depth + 1);
      } else if (entry.isFile()) {
        if (!entry.name.toLowerCase().endsWith(".md")) {
          continue;
        }
        if (compiledPatterns.some((cp) => cp.regex.test(relPath))) {
          try {
            const stat = fs.statSync(fullPath);
            results.push({
              path: fullPath,
              mtimeMs: stat.mtimeMs,
            });
          } catch {
            // Skip vanished or unreadable files.
          }
        }
      }
    }
  }

  walk(rootDir, "", [], 0);
  return results;
}

function buildScanTargets(session, config, { homeDir, platform }) {
  const targetsByKey = new Map();

  function addTarget(dirPath, patterns, { isSessionScoped = false } = {}) {
    if (!dirPath || !fs.existsSync(dirPath)) {
      return;
    }
    try {
      if (!fs.statSync(dirPath).isDirectory()) {
        return;
      }
    } catch {
      return;
    }

    const resolved = path.resolve(dirPath);
    const key = normalizePathKey(resolved, platform);
    if (!targetsByKey.has(key)) {
      targetsByKey.set(key, {
        rootDir: resolved,
        rootKey: key,
        patterns: new Set(),
        isSessionScoped: false,
      });
    }
    const target = targetsByKey.get(key);
    if (isSessionScoped) {
      target.isSessionScoped = true;
    }
    for (const pattern of patterns) {
      target.patterns.add(pattern);
    }
  }

  for (const root of session.roots ?? []) {
    addTarget(root, config.relativePatterns ?? []);
  }

  for (const globalPattern of config.globalPatterns ?? []) {
    const scoped = scopeGlobalPatternForSession(globalPattern, session);
    if (!scoped) {
      continue;
    }
    const isSessionScoped =
      String(globalPattern).replace(/\\/g, "/").includes(".gemini/antigravity-cli/brain/") &&
      Boolean(session?.agentSessionId);
    const { baseDir, relativePattern } = splitGlobalPattern(scoped, homeDir);
    if (baseDir && relativePattern) {
      addTarget(baseDir, [relativePattern], { isSessionScoped });
    }
  }

  return [...targetsByKey.values()];
}

export function scanArtifacts(session, config, options = {}) {
  const now = options.now ?? Date.now();
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const sourcePaneId = options.sourcePaneId ?? session.sourcePaneId ?? null;
  const agent = options.agent ?? session.agent ?? null;
  const rootState = options.state ?? null;

  const caseInsensitive = platform === "win32";
  const excludeSet = new Set(
    (config.excludeDirs ?? []).map((dir) => (caseInsensitive ? dir.toLowerCase() : dir)),
  );
  const maxScanDepth = config.maxScanDepth ?? 6;
  const maxHistory = config.maxHistory ?? 50;
  const freshnessWindowMs = config.freshnessWindowMs ?? 15000;

  if (!session.agentSessionId) {
    const inferredSessionId = inferAntigravitySessionId(session, {
      homeDir,
      now,
      freshnessWindowMs,
      state: rootState,
    });
    if (inferredSessionId) {
      session.agentSessionId = inferredSessionId;
    }
  }

  const seededSet = new Set(session.seededRoots ?? []);
  const targets = buildScanTargets(session, config, { homeDir, platform });

  let changed = false;
  let hasFreshArtifact = false;
  const detected = [];

  for (const target of targets) {
    const compiledPatterns = [...target.patterns].map((p) =>
      compilePattern(p, { caseInsensitive }),
    );
    const matched = walkMatchingFiles(target.rootDir, compiledPatterns, {
      excludeSet,
      maxScanDepth,
      platform,
    });

    // Process oldest to newest so the most recent artifact lands at index 0.
    matched.sort((a, b) => a.mtimeMs - b.mtimeMs);

    const isSeeded = seededSet.has(target.rootKey);
    const sessionCreatedAtMs = Date.parse(session.createdAt || "");

    if (!isSeeded) {
      seededSet.add(target.rootKey);
      session.seededRoots = [...seededSet];

      for (const file of matched) {
        const fileKey = normalizePathKey(file.path, platform);
        const prevMtime = session.knownFiles[fileKey];
        session.knownFiles[fileKey] = file.mtimeMs;

        const entry = {
          path: file.path,
          title: extractMarkdownTitle(file.path),
          detectedAt: new Date(file.mtimeMs).toISOString(),
          mtimeMs: file.mtimeMs,
          sourcePaneId,
          agent,
          sessionKey: session.sessionKey ?? null,
        };
        upsertSessionHistoryEntry(session, entry, { maxHistory, platform });
        if (rootState) {
          upsertGlobalHistoryEntry(rootState, entry, { maxHistory, platform });
        }

        const withinFreshnessWindow =
          now - file.mtimeMs <= freshnessWindowMs && file.mtimeMs <= now + 5000;
        const createdAfterSessionStart =
          target.isSessionScoped &&
          Number.isFinite(sessionCreatedAtMs) &&
          file.mtimeMs >= sessionCreatedAtMs - 5000 &&
          file.mtimeMs <= now + 5000;
        const isFresh = withinFreshnessWindow || createdAfterSessionStart;
        if (isFresh && (prevMtime === undefined || file.mtimeMs > prevMtime)) {
          changed = true;
          hasFreshArtifact = true;
          detected.push(entry);
        }
      }
      continue;
    }

    for (const file of matched) {
      const fileKey = normalizePathKey(file.path, platform);
      const prevMtime = session.knownFiles[fileKey];

      if (prevMtime === undefined || file.mtimeMs > prevMtime) {
        session.knownFiles[fileKey] = file.mtimeMs;
        const entry = {
          path: file.path,
          title: extractMarkdownTitle(file.path),
          detectedAt: new Date(now).toISOString(),
          mtimeMs: file.mtimeMs,
          sourcePaneId,
          agent,
          sessionKey: session.sessionKey ?? null,
        };
        upsertSessionHistoryEntry(session, entry, { maxHistory, platform });
        if (rootState) {
          upsertGlobalHistoryEntry(rootState, entry, { maxHistory, platform });
        }
        changed = true;
        hasFreshArtifact = true;
        detected.push(entry);
      }
    }
  }

  return {
    changed,
    hasFreshArtifact,
    detected,
    session,
  };
}
