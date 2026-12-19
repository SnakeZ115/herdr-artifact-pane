import { execFileSync } from "node:child_process";

const DEFAULT_PLUGIN_ID = "local.artifact-pane";
const DEFAULT_ENTRYPOINT = "viewer";

export function getHerdrBin(env = process.env) {
  if (env.HERDR_BIN_PATH && env.HERDR_BIN_PATH.trim() !== "") {
    return env.HERDR_BIN_PATH;
  }
  return "herdr";
}

export function parseJsonSafe(raw, fallback = null) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return fallback;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function readPluginContext(env = process.env) {
  return parseJsonSafe(env.HERDR_PLUGIN_CONTEXT_JSON, {}) ?? {};
}

export function readPluginEvent(env = process.env) {
  return parseJsonSafe(env.HERDR_PLUGIN_EVENT_JSON, null);
}

function runHerdr(args, options = {}) {
  const bin = options.bin ?? getHerdrBin(options.env);
  const execFn = options.execFileSync ?? execFileSync;
  const stdout = execFn(bin, args, {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeout ?? 10000,
  });
  return parseJsonSafe(stdout, null);
}

export function buildOpenViewerArgs({
  targetPaneId,
  tabId,
  sessionKey,
  focus = false,
  pluginId = DEFAULT_PLUGIN_ID,
  entrypoint = DEFAULT_ENTRYPOINT,
} = {}) {
  // Intentionally omit --cwd so Herdr executes `node src/viewer.mjs` from HERDR_PLUGIN_ROOT.
  const args = [
    "plugin",
    "pane",
    "open",
    "--plugin",
    pluginId,
    "--entrypoint",
    entrypoint,
    "--placement",
    "split",
    "--direction",
    "right",
  ];

  if (targetPaneId) {
    args.push("--target-pane", String(targetPaneId));
  }

  args.push(focus ? "--focus" : "--no-focus");

  if (sessionKey) {
    args.push("--env", `HERDR_ARTIFACT_SESSION_KEY=${sessionKey}`);
  }

  if (tabId) {
    args.push("--env", `HERDR_ARTIFACT_TAB_ID=${tabId}`);
  }

  return args;
}

export function getPane(paneId, options = {}) {
  if (!paneId) {
    return null;
  }
  try {
    const parsed = runHerdr(["pane", "get", String(paneId)], options);
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    if (parsed.error || parsed.code === "pane_not_found") {
      return null;
    }
    return parsed.result?.pane ?? parsed.pane ?? parsed.result ?? parsed;
  } catch {
    return null;
  }
}

export function focusPane(paneId, options = {}) {
  if (!paneId) {
    return false;
  }
  try {
    runHerdr(["plugin", "pane", "focus", String(paneId)], options);
    return true;
  } catch {
    return false;
  }
}

export function openViewerSplit({
  targetPaneId,
  tabId,
  sessionKey,
  focus = false,
  pluginId = DEFAULT_PLUGIN_ID,
  entrypoint = DEFAULT_ENTRYPOINT,
  ...options
} = {}) {
  const args = buildOpenViewerArgs({
    targetPaneId,
    tabId,
    sessionKey,
    focus,
    pluginId,
    entrypoint,
  });

  const parsed = runHerdr(args, options);
  const pane =
    parsed?.result?.plugin_pane?.pane ??
    parsed?.plugin_pane?.pane ??
    parsed?.result?.pane ??
    parsed?.pane ??
    null;

  if (!pane || !pane.pane_id) {
    throw new Error("Unexpected response from `herdr plugin pane open`: missing pane_id");
  }

  return {
    paneId: String(pane.pane_id),
    tabId: pane.tab_id ? String(pane.tab_id) : tabId ? String(tabId) : null,
  };
}
