import fs from "node:fs";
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
  addSessionRoot,
  buildSessionKey,
  clearViewerPaneByPaneId,
  clearViewerPaneByTabId,
  findViewerPaneIds,
  getOrCreateSession,
  loadState,
  normalizePathKey,
  pruneStaleSessions,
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
  const isCloseEvent = eventName === "pane.closed" || eventName === "tab.closed";
  const context = readPluginContext(env);
  const event = readPluginEvent(env);

  const rawSourcePaneId =
    event?.data?.pane_id ?? event?.pane_id ?? context?.focused_pane_id ?? null;
  const sourcePaneId = rawSourcePaneId != null ? String(rawSourcePaneId) : null;

  // Query external CLI outside the state lock to avoid blocking concurrent hooks.
  const paneInfo = !isCloseEvent && sourcePaneId ? cli.getPane(sourcePaneId, { env }) : null;

  return withStateLock(
    async () => {
      const config = loadConfig({ configDir, env });
      const state = loadState({ stateDir, env });

      if (eventName === "pane.closed") {
        const rawClosedPaneId =
          event?.data?.pane_id ?? event?.pane_id ?? context?.focused_pane_id ?? null;
        const closedPaneId = rawClosedPaneId != null ? String(rawClosedPaneId) : null;
        const removed = clearViewerPaneByPaneId(state, closedPaneId);
        if (removed) {
          saveState(state, { stateDir, env });
        }
        return { action: "pane.closed", removed, paneId: closedPaneId };
      }

      if (eventName === "tab.closed") {
        const rawClosedTabId = event?.data?.tab_id ?? event?.tab_id ?? context?.tab_id ?? null;
        const closedTabId = rawClosedTabId != null ? String(rawClosedTabId) : null;
        const removed = clearViewerPaneByTabId(state, closedTabId);
        if (removed) {
          saveState(state, { stateDir, env });
        }
        return { action: "tab.closed", removed, tabId: closedTabId };
      }

      if (sourcePaneId && findViewerPaneIds(state).includes(sourcePaneId)) {
        if (isManualAction) {
          cli.focusPane(sourcePaneId, { env });
          return { action: "focused_existing", paneId: sourcePaneId };
        }
        return { action: "ignored_viewer_pane", paneId: sourcePaneId };
      }

      const rawAgentSessionId =
        paneInfo?.agent_session?.value ?? event?.data?.agent_session?.value ?? null;
      const agentSessionId = rawAgentSessionId != null ? String(rawAgentSessionId) : null;

      const rawAgent =
        paneInfo?.agent ??
        event?.data?.agent ??
        event?.data?.agent_name ??
        context?.agent ??
        null;
      const agent = rawAgent != null ? String(rawAgent) : null;

      const tabId = String(
        paneInfo?.tab_id ?? event?.data?.tab_id ?? event?.tab_id ?? context?.tab_id ?? "default",
      );

      const sessionKey = buildSessionKey({
        agent,
        agentSessionId,
        sourcePaneId,
        tabId,
      });

      const session = getOrCreateSession(state, sessionKey, {
        agent,
        agentSessionId,
        sourcePaneId,
        tabId,
      });

      const primaryRoots = [paneInfo?.cwd, event?.data?.cwd].filter(isExistingDirectory);
      const focusedPaneId =
        context?.focused_pane_id != null ? String(context.focused_pane_id) : null;
      const isFocusedSource = !sourcePaneId || !focusedPaneId || sourcePaneId === focusedPaneId;
      const contextRoots =
        isFocusedSource || primaryRoots.length === 0
          ? [context?.focused_pane_cwd, context?.worktree?.path, context?.workspace_cwd].filter(
              isExistingDirectory,
            )
          : [];

      for (const root of [...primaryRoots, ...contextRoots]) {
        addSessionRoot(session, root, { platform: options.platform });
      }

      const scanResult = scanArtifacts(session, config, {
        now: options.now,
        homeDir: options.homeDir,
        platform: options.platform,
        sourcePaneId,
        agent,
        state,
      });

      const shouldOpen = isManualAction || scanResult.changed;
      if (shouldOpen) {
        const existingViewerPaneId = session.viewerPaneId;
        if (existingViewerPaneId) {
          const alivePane = cli.getPane(existingViewerPaneId, { env });
          if (alivePane) {
            if (isManualAction) {
              cli.focusPane(existingViewerPaneId, { env });
            }
            pruneStaleSessions(state, undefined, [sessionKey]);
            saveState(state, { stateDir, env });
            return {
              action: isManualAction ? "focused_existing" : "reused_existing",
              paneId: existingViewerPaneId,
              tabId,
              sessionKey,
              scanResult,
            };
          }
          session.viewerPaneId = null;
        }

        const opened = cli.openViewerSplit({
          targetPaneId: sourcePaneId,
          tabId,
          sessionKey,
          focus: isManualAction,
          env,
        });
        session.viewerPaneId = opened.paneId;
        session.tabId = opened.tabId || tabId;
        pruneStaleSessions(state, undefined, [sessionKey]);
        saveState(state, { stateDir, env });

        return {
          action: "opened_viewer",
          paneId: opened.paneId,
          tabId: session.tabId,
          sessionKey,
          scanResult,
        };
      }

      pruneStaleSessions(state, undefined, [sessionKey]);
      saveState(state, { stateDir, env });
      return { action: "scanned", sessionKey, scanResult };
    },
    { stateDir, env },
  );
}

const isMain =
  Boolean(process.argv[1]) &&
  normalizePathKey(process.argv[1]) === normalizePathKey(fileURLToPath(import.meta.url));

if (isMain) {
  const startedAt = Date.now();
  handleHook()
    .then((result) => {
      const elapsedMs = Date.now() - startedAt;
      const action = result?.action ?? "unknown";
      const sessionKey = result?.sessionKey ?? "-";
      const agentSession = result?.scanResult?.session?.agentSessionId ?? "-";
      const changed = Boolean(result?.scanResult?.changed);
      const artifacts = result?.scanResult?.session?.history?.length ?? 0;
      process.stdout.write(
        `[artifact-pane] action=${action} session=${sessionKey} agentSession=${agentSession} changed=${changed} artifacts=${artifacts} elapsedMs=${elapsedMs}\n`,
      );
    })
    .catch((err) => {
      process.stderr.write(`[artifact-pane] hook error: ${err?.message || err}\n`);
      process.exitCode = 1;
    });
}
