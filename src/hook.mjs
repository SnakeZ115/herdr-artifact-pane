import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import {
  focusPane,
  getPane,
  openViewerSplit,
  readPluginContext,
  readPluginEvent,
} from "./herdr-cli.mjs";
import { scanArtifacts } from "./scanner.mjs";
import {
  addWatchedRoot,
  loadState,
  normalizePathKey,
  removeViewerPaneByPaneId,
  removeViewerPaneByTabId,
  saveState,
  withStateLock,
} from "./state.mjs";

function isExistingDirectory(dirPath) {
  if (typeof dirPath !== "string" || dirPath.trim() === "") {
    return false;
  }
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export async function handleHook(options = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const stateDir = options.stateDir;
  const configDir = options.configDir;
  const cli = {
    getPane: options.cli?.getPane ?? getPane,
    focusPane: options.cli?.focusPane ?? focusPane,
    openViewerSplit: options.cli?.openViewerSplit ?? openViewerSplit,
  };

  const eventName = env.HERDR_PLUGIN_EVENT || "";
  const isManualAction = argv.includes("--open-latest");
  const context = readPluginContext(env);
  const event = readPluginEvent(env);

  return withStateLock(
    async () => {
      const config = loadConfig({ configDir, env });
      const state = loadState({ stateDir, env });

      if (eventName === "pane.closed") {
        const rawClosedPaneId =
          event?.data?.pane_id ?? event?.pane_id ?? context?.focused_pane_id ?? null;
        const closedPaneId = rawClosedPaneId != null ? String(rawClosedPaneId) : null;
        const removed = removeViewerPaneByPaneId(state, closedPaneId);
        if (removed) {
          saveState(state, { stateDir, env });
        }
        return { action: "pane.closed", removed, paneId: closedPaneId };
      }

      if (eventName === "tab.closed") {
        const rawClosedTabId = event?.data?.tab_id ?? event?.tab_id ?? context?.tab_id ?? null;
        const closedTabId = rawClosedTabId != null ? String(rawClosedTabId) : null;
        const removed = removeViewerPaneByTabId(state, closedTabId);
        if (removed) {
          saveState(state, { stateDir, env });
        }
        return { action: "tab.closed", removed, tabId: closedTabId };
      }

      const rawSourcePaneId =
        event?.data?.pane_id ?? event?.pane_id ?? context?.focused_pane_id ?? null;
      const sourcePaneId = rawSourcePaneId != null ? String(rawSourcePaneId) : null;
      const tabId = String(
        event?.data?.tab_id ?? event?.tab_id ?? context?.tab_id ?? "default",
      );
      const agent =
        event?.data?.agent ?? event?.data?.agent_name ?? context?.agent ?? null;

      if (!isManualAction && sourcePaneId && Object.values(state.viewerPanes).includes(sourcePaneId)) {
        return { action: "ignored_viewer_pane", paneId: sourcePaneId };
      }

      const candidateRoots = [
        context?.focused_pane_cwd,
        context?.worktree?.path,
        context?.workspace_cwd,
        event?.data?.cwd,
      ];
      for (const root of candidateRoots) {
        if (isExistingDirectory(root)) {
          addWatchedRoot(state, root, { platform: options.platform });
        }
      }

      const scanResult = scanArtifacts(state, config, {
        now: options.now,
        homeDir: options.homeDir,
        platform: options.platform,
        sourcePaneId,
        agent,
      });

      const shouldOpen = isManualAction || scanResult.changed;
      if (shouldOpen) {
        const existingViewerPaneId = state.viewerPanes[tabId];
        if (existingViewerPaneId) {
          const alivePane = cli.getPane(existingViewerPaneId, { env });
          if (alivePane) {
            if (isManualAction) {
              cli.focusPane(existingViewerPaneId, { env });
            }
            saveState(state, { stateDir, env });
            return {
              action: isManualAction ? "focused_existing" : "reused_existing",
              paneId: existingViewerPaneId,
              tabId,
              scanResult,
            };
          }
          delete state.viewerPanes[tabId];
        }

        const opened = cli.openViewerSplit({
          targetPaneId: sourcePaneId,
          tabId,
          focus: isManualAction,
          env,
        });
        const resolvedTabId = opened.tabId || tabId;
        state.viewerPanes[resolvedTabId] = opened.paneId;
        saveState(state, { stateDir, env });

        return {
          action: "opened_viewer",
          paneId: opened.paneId,
          tabId: resolvedTabId,
          scanResult,
        };
      }

      saveState(state, { stateDir, env });
      return { action: "scanned", scanResult };
    },
    { stateDir, env },
  );
}

const isMain =
  Boolean(process.argv[1]) &&
  normalizePathKey(process.argv[1]) === normalizePathKey(fileURLToPath(import.meta.url));

if (isMain) {
  handleHook().catch((err) => {
    process.stderr.write(`[artifact-pane] hook error: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
