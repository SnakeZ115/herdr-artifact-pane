import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { renderMarkdown, visibleLength } from "./markdown.mjs";
import { scanArtifacts } from "./scanner.mjs";
import {
  getStateDir,
  getStatePath,
  loadState,
  normalizePathKey,
  saveState,
  withStateLock,
} from "./state.mjs";

const ENTER_ALT_SCREEN = "\x1b[?1049h";
const LEAVE_ALT_SCREEN = "\x1b[?1049l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CLEAR_SCREEN = "\x1b[2J\x1b[H";
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const INVERSE = "\x1b[7m";
const FG_CYAN = "\x1b[36m";
const FG_GREEN = "\x1b[32m";
const FG_MAGENTA = "\x1b[35m";
const FG_YELLOW = "\x1b[33m";
const FG_RED = "\x1b[31m";
const BG_BAR = "\x1b[48;5;235m";

function shortenPath(filePath) {
  if (!filePath) return "";
  const home = os.homedir();
  let display = filePath;
  if (home) {
    const normalizedHome = home.replace(/[\\/]+$/, "");
    const lowerDisplay = display.toLowerCase();
    const lowerHome = normalizedHome.toLowerCase();
    if (
      lowerDisplay === lowerHome ||
      lowerDisplay.startsWith(`${lowerHome}/`) ||
      lowerDisplay.startsWith(`${lowerHome}\\`)
    ) {
      display = `~${display.slice(normalizedHome.length)}`;
    }
  }
  const parts = display.split(/[\\/]/);
  if (parts.length > 4) {
    return `${parts[0]}/${parts[1]}/…/${parts.slice(-2).join("/")}`;
  }
  return display;
}

function truncateLine(text, width) {
  if (text.length <= width) {
    return text;
  }
  return width > 1 ? `${text.slice(0, width - 1)}…` : text.slice(0, width);
}

function padBar(text, width) {
  const vis = visibleLength(text);
  if (vis >= width) {
    return text;
  }
  return text + " ".repeat(width - vis);
}

function formatSessionBadge(session, sessionKey) {
  if (session?.agentSessionId) {
    const prefix = session.agent ? `${session.agent}:` : "";
    return `${prefix}${session.agentSessionId.slice(0, 8)}`;
  }
  if (session?.sourcePaneId) {
    const prefix = session.agent ? `${session.agent}:` : "";
    return `${prefix}${session.sourcePaneId}`;
  }
  if (sessionKey) {
    return sessionKey.slice(0, 16);
  }
  return "";
}

function createViewer() {
  const config = loadConfig();
  const stateDir = getStateDir();
  const statePath = getStatePath();
  const sessionKey = process.env.HERDR_ARTIFACT_SESSION_KEY || null;

  let state = loadState();

  function getActiveSession(currentState = state) {
    if (!sessionKey) {
      return null;
    }
    return currentState.sessions?.[sessionKey] ?? null;
  }

  function getActiveHistory(currentState = state) {
    if (sessionKey) {
      return currentState.sessions?.[sessionKey]?.history ?? [];
    }
    return currentState.globalHistory ?? [];
  }

  const initialSession = getActiveSession(state);
  const initialHistory = getActiveHistory(state);
  let currentIndex = Math.min(
    initialSession?.activeIndex ?? 0,
    Math.max(0, initialHistory.length - 1),
  );
  let scrollOffset = 0;
  let showHistoryOverlay = false;
  let historyCursor = currentIndex;
  let hasNewerNotice = false;
  let renderedLines = [];
  let cachedFilePath = null;
  let cachedFileContent = null;
  let cachedWidth = 0;
  let fileError = null;

  let stateWatcher = null;
  let fileWatcher = null;
  let watchedFilePath = null;
  let pollTimer = null;
  let stateDebounceTimer = null;
  let fileDebounceTimer = null;
  let isPolling = false;
  let cleanedUp = false;

  function getDimensions() {
    const columns = Math.max(30, process.stdout.columns || 80);
    const rows = Math.max(10, process.stdout.rows || 24);
    return { columns, rows };
  }

  function getCurrentArtifact() {
    const history = getActiveHistory();
    if (!history || history.length === 0) {
      return null;
    }
    const clamped = Math.max(0, Math.min(currentIndex, history.length - 1));
    currentIndex = clamped;
    return history[clamped];
  }

  function closeFileWatcher() {
    if (fileDebounceTimer) {
      clearTimeout(fileDebounceTimer);
      fileDebounceTimer = null;
    }
    if (fileWatcher) {
      try {
        fileWatcher.close();
      } catch {
        // Ignore close errors.
      }
      fileWatcher = null;
    }
    watchedFilePath = null;
  }

  function watchActiveFile(filePath) {
    if (!filePath) {
      closeFileWatcher();
      return;
    }
    if (watchedFilePath === filePath && fileWatcher) {
      return;
    }
    closeFileWatcher();
    if (!fs.existsSync(filePath)) {
      return;
    }

    watchedFilePath = filePath;
    try {
      fileWatcher = fs.watch(filePath, (eventType) => {
        if (cleanedUp) return;
        if (fileDebounceTimer) clearTimeout(fileDebounceTimer);
        fileDebounceTimer = setTimeout(() => {
          fileDebounceTimer = null;
          if (cleanedUp || watchedFilePath !== filePath) return;
          if (eventType === "rename") {
            // Re-attach watcher when editors/agents replace the file atomically.
            closeFileWatcher();
            watchActiveFile(filePath);
          }
          loadActiveFileContent({ preserveScroll: true });
          render();
        }, 120);
      });
      fileWatcher.on("error", () => {
        closeFileWatcher();
      });
    } catch {
      closeFileWatcher();
    }
  }

  function loadActiveFileContent({ preserveScroll = false } = {}) {
    const artifact = getCurrentArtifact();
    if (!artifact) {
      cachedFilePath = null;
      cachedFileContent = null;
      fileError = null;
      renderedLines = [];
      scrollOffset = 0;
      closeFileWatcher();
      return;
    }

    const isSameFile = cachedFilePath === artifact.path;
    cachedFilePath = artifact.path;
    watchActiveFile(artifact.path);

    try {
      cachedFileContent = fs.readFileSync(artifact.path, "utf8");
      fileError = null;
    } catch (err) {
      cachedFileContent = null;
      fileError = err?.message || "Unable to read artifact file";
    }

    cachedWidth = 0;
    if (!preserveScroll || !isSameFile) {
      scrollOffset = 0;
    }
  }

  function ensureRendered(width) {
    if (cachedWidth === width) {
      return;
    }
    cachedWidth = width;

    const artifact = getCurrentArtifact();
    if (!artifact) {
      renderedLines = [
        "",
        `  ${DIM}No artifacts detected for this session yet.${RESET}`,
        "",
        `  ${DIM}Waiting for agent-generated .md files in watched paths...${RESET}`,
        `  ${DIM}Press 'r' to rescan or 'q' to close.${RESET}`,
      ];
      return;
    }

    if (fileError !== null) {
      renderedLines = [
        "",
        `  ${FG_RED}${BOLD}Artifact unavailable${RESET}`,
        `  ${DIM}${artifact.path}${RESET}`,
        "",
        `  ${FG_YELLOW}${fileError}${RESET}`,
        "",
        `  ${DIM}You can still navigate other artifacts with [ / ] or press h for history.${RESET}`,
      ];
      return;
    }

    renderedLines = renderMarkdown(cachedFileContent ?? "", { width: Math.max(20, width - 2) });
  }

  function render() {
    if (cleanedUp) return;
    const { columns, rows } = getDimensions();
    const headerRows = hasNewerNotice && currentIndex > 0 ? 2 : 1;
    const footerRows = 1;
    const bodyHeight = Math.max(1, rows - headerRows - footerRows);

    const session = getActiveSession();
    const history = getActiveHistory();
    const artifact = getCurrentArtifact();
    const total = history.length;
    const positionTag = total > 0 ? `[${currentIndex + 1}/${total}]` : "[0/0]";
    const liveTag =
      currentIndex === 0 && total > 0 ? `${FG_GREEN}[LIVE]${RESET}` : `${FG_YELLOW}[HIST]${RESET}`;
    const sessionBadge = formatSessionBadge(session, sessionKey);
    const badgeChunk = sessionBadge ? ` ${FG_MAGENTA}[${sessionBadge}]${RESET}` : "";
    const title = artifact ? artifact.title : "Artifact Viewer";
    const shortPath = artifact ? shortenPath(artifact.path) : "";
    const topRaw = ` ${BOLD}${FG_CYAN}${positionTag}${RESET}${badgeChunk} ${BOLD}${truncateLine(title, Math.max(10, Math.floor(columns * 0.4)))}${RESET}${shortPath ? ` ${DIM}· ${truncateLine(shortPath, Math.max(10, Math.floor(columns * 0.25)))}${RESET}` : ""} · ${liveTag}`;
    const topBar = `${BG_BAR}${padBar(topRaw, columns)}${RESET}`;

    const lines = [topBar];

    if (hasNewerNotice && currentIndex > 0) {
      const notice = ` ${FG_YELLOW}${BOLD}[Nuevo artifact disponible — pulsa 0 o g para ir al último]${RESET}`;
      lines.push(`${BG_BAR}${padBar(notice, columns)}${RESET}`);
    }

    if (showHistoryOverlay) {
      lines.push(
        ` ${BOLD}${FG_CYAN}Historial de sesión (${total})${RESET} ${DIM}(↑/↓ elegir · Enter abrir · Esc/h cerrar)${RESET}`,
      );
      const listHeight = Math.max(1, bodyHeight - 1);
      const start = Math.max(
        0,
        Math.min(historyCursor - Math.floor(listHeight / 2), Math.max(0, total - listHeight)),
      );

      for (let i = 0; i < listHeight; i += 1) {
        const idx = start + i;
        if (idx >= total) {
          lines.push("");
          continue;
        }
        const item = history[idx];
        const prefix = idx === currentIndex ? "*" : " ";
        const label = `${prefix} ${idx + 1}. ${item.title} · ${shortenPath(item.path)}`;
        const truncated = truncateLine(label, columns - 2);
        if (idx === historyCursor) {
          lines.push(`${INVERSE} ${truncated.padEnd(Math.max(0, columns - 2))} ${RESET}`);
        } else {
          lines.push(` ${truncated}`);
        }
      }
    } else {
      ensureRendered(columns);
      const maxScroll = Math.max(0, renderedLines.length - bodyHeight);
      scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));

      for (let i = 0; i < bodyHeight; i += 1) {
        const docLine = renderedLines[scrollOffset + i];
        lines.push(docLine !== undefined ? ` ${docLine}` : "");
      }
    }

    const scrollPct =
      renderedLines.length <= bodyHeight
        ? "100%"
        : `${Math.round(((scrollOffset + bodyHeight) / renderedLines.length) * 100)}%`;
    const footerText = ` ${DIM}[←/→ hist · ↑/↓ scroll · h lista · r recargar · q salir]${RESET} ${DIM}${scrollPct}${RESET}`;
    lines.push(`${BG_BAR}${padBar(footerText, columns)}${RESET}`);

    process.stdout.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join("\n")}`);
  }

  function reloadFromState() {
    const prevArtifact = getCurrentArtifact();
    const prevKey = prevArtifact ? normalizePathKey(prevArtifact.path) : null;
    const prevHistory = getActiveHistory(state);
    const prevTopKey = prevHistory[0] ? normalizePathKey(prevHistory[0].path) : null;

    state = loadState();
    const nextHistory = getActiveHistory(state);
    const newTopKey = nextHistory[0] ? normalizePathKey(nextHistory[0].path) : null;
    const topChanged = Boolean(newTopKey && newTopKey !== prevTopKey);

    if (nextHistory.length === 0) {
      currentIndex = 0;
      hasNewerNotice = false;
    } else if (currentIndex === 0) {
      hasNewerNotice = false;
    } else if (prevKey) {
      const relocated = nextHistory.findIndex(
        (item) => normalizePathKey(item.path) === prevKey,
      );
      if (relocated !== -1) {
        currentIndex = relocated;
      } else {
        currentIndex = Math.min(currentIndex, nextHistory.length - 1);
      }
      if (topChanged && currentIndex > 0) {
        hasNewerNotice = true;
      }
    }

    historyCursor = Math.min(historyCursor, Math.max(0, nextHistory.length - 1));
    loadActiveFileContent({ preserveScroll: !topChanged || currentIndex > 0 });
    render();
  }

  async function pollForNewArtifacts() {
    if (cleanedUp || isPolling || !sessionKey) {
      return;
    }
    isPolling = true;
    try {
      const scanChanged = await withStateLock(async () => {
        const latestState = loadState();
        const latestSession = latestState.sessions?.[sessionKey];
        if (!latestSession) {
          return false;
        }
        const seededBefore = latestSession.seededRoots.length;
        const result = scanArtifacts(latestSession, config, {
          sourcePaneId: latestSession.sourcePaneId,
          agent: latestSession.agent,
          state: latestState,
        });
        if (result.changed || latestSession.seededRoots.length !== seededBefore) {
          saveState(latestState);
          return true;
        }
        return false;
      });
      if (scanChanged && !cleanedUp) {
        reloadFromState();
      }
    } catch {
      // Transient lock contention or IO error during background poll is non-fatal.
    } finally {
      isPolling = false;
    }
  }

  function watchStateDir() {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const stateBase = path.basename(statePath).toLowerCase();
      stateWatcher = fs.watch(stateDir, (_eventType, filename) => {
        if (cleanedUp) return;
        if (filename && String(filename).toLowerCase() !== stateBase) {
          return;
        }
        if (stateDebounceTimer) clearTimeout(stateDebounceTimer);
        stateDebounceTimer = setTimeout(() => {
          stateDebounceTimer = null;
          if (!cleanedUp) {
            reloadFromState();
          }
        }, 120);
      });
      stateWatcher.on("error", () => {
        if (stateWatcher) {
          try {
            stateWatcher.close();
          } catch {
            // Ignore close errors.
          }
          stateWatcher = null;
        }
      });
    } catch {
      // Fallback to pollTimer if fs.watch fails on stateDir.
    }
  }

  function selectArtifact(nextIndex) {
    const history = getActiveHistory();
    if (history.length === 0) return;
    currentIndex = Math.max(0, Math.min(nextIndex, history.length - 1));
    if (currentIndex === 0) {
      hasNewerNotice = false;
    }
    historyCursor = currentIndex;
    loadActiveFileContent({ preserveScroll: false });
    render();
  }

  function handleKey(chunk) {
    const key = chunk.toString("utf8");

    if (key === "\x03" || key === "q" || key === "Q") {
      cleanup();
      process.exit(0);
    }

    const history = getActiveHistory();

    if (showHistoryOverlay) {
      if (key === "h" || key === "H" || key === "\x1b") {
        showHistoryOverlay = false;
        render();
        return;
      }
      if (key === "\x1b[A" || key === "k") {
        historyCursor = Math.max(0, historyCursor - 1);
        render();
        return;
      }
      if (key === "\x1b[B" || key === "j") {
        historyCursor = Math.min(Math.max(0, history.length - 1), historyCursor + 1);
        render();
        return;
      }
      if (key === "\r" || key === "\n") {
        showHistoryOverlay = false;
        selectArtifact(historyCursor);
        return;
      }
      return;
    }

    const { rows } = getDimensions();
    const pageStep = Math.max(1, rows - 4);

    if (key === "h" || key === "H") {
      showHistoryOverlay = true;
      historyCursor = currentIndex;
      render();
      return;
    }

    if (key === "[" || key === "\x1b[D" || key === "p") {
      selectArtifact(currentIndex + 1);
      return;
    }

    if (key === "]" || key === "\x1b[C" || key === "n") {
      selectArtifact(currentIndex - 1);
      return;
    }

    if (key === "0" || key === "g") {
      selectArtifact(0);
      return;
    }

    if (key === "r" || key === "R") {
      reloadFromState();
      void pollForNewArtifacts();
      return;
    }

    if (key === "\x1b[A" || key === "k") {
      scrollOffset = Math.max(0, scrollOffset - 1);
      render();
      return;
    }

    if (key === "\x1b[B" || key === "j") {
      scrollOffset += 1;
      render();
      return;
    }

    if (key === "\x1b[5~") {
      scrollOffset = Math.max(0, scrollOffset - pageStep);
      render();
      return;
    }

    if (key === "\x1b[6~") {
      scrollOffset += pageStep;
      render();
      return;
    }

    if (key === "\x1b[H" || key === "\x1b[1~") {
      scrollOffset = 0;
      render();
      return;
    }

    if (key === "\x1b[F" || key === "\x1b[4~") {
      scrollOffset = Number.MAX_SAFE_INTEGER;
      render();
    }
  }

  function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;

    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (stateDebounceTimer) {
      clearTimeout(stateDebounceTimer);
      stateDebounceTimer = null;
    }
    if (fileDebounceTimer) {
      clearTimeout(fileDebounceTimer);
      fileDebounceTimer = null;
    }
    if (stateWatcher) {
      try {
        stateWatcher.close();
      } catch {
        // Ignore close errors.
      }
      stateWatcher = null;
    }
    closeFileWatcher();

    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore raw mode restore errors.
      }
    }
    process.stdin.pause();
    try {
      process.stdout.write(`${SHOW_CURSOR}${LEAVE_ALT_SCREEN}`);
    } catch {
      // Ignore EPIPE or closed stdout stream during shutdown.
    }
  }

  function start() {
    process.stdout.write(`${ENTER_ALT_SCREEN}${HIDE_CURSOR}${CLEAR_SCREEN}`);

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    process.stdin.on("data", handleKey);

    process.stdout.on("resize", () => {
      cachedWidth = 0;
      render();
    });

    process.on("SIGINT", () => {
      cleanup();
      process.exit(0);
    });
    process.on("SIGTERM", () => {
      cleanup();
      process.exit(0);
    });
    process.on("SIGHUP", () => {
      cleanup();
      process.exit(0);
    });
    process.on("exit", cleanup);
    process.on("uncaughtException", (err) => {
      cleanup();
      process.stderr.write(`[artifact-pane] viewer fatal error: ${err?.stack || err}\n`);
      process.exit(1);
    });

    loadActiveFileContent({ preserveScroll: false });
    render();
    watchStateDir();
    pollTimer = setInterval(() => {
      void pollForNewArtifacts();
    }, config.pollIntervalMs);
  }

  return { start, cleanup };
}

const isMain =
  Boolean(process.argv[1]) &&
  normalizePathKey(process.argv[1]) === normalizePathKey(fileURLToPath(import.meta.url));

if (isMain) {
  createViewer().start();
}
