import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
  relativePatterns: [
    "plans/**/*.md",
    "artifacts/**/*.md",
    ".plans/**/*.md",
    ".artifacts/**/*.md",
    "docs/plans/**/*.md",
    "*plan*.md",
    "walkthrough.md",
  ],
  globalPatterns: [
    "~/.gemini/antigravity-cli/brain/**/implementation_plan.md",
    "~/.gemini/antigravity-cli/brain/**/walkthrough.md",
    "~/.gemini/antigravity-cli/brain/*/*.md",
    "~/.claude/plans/**/*.md",
  ],
  excludeDirs: [
    "node_modules",
    ".git",
    "dist",
    "target",
    ".worktrees",
    ".system_generated",
    "scratch",
    ".cache",
    ".venv",
    "venv",
    "build",
    "coverage",
    "AppData",
  ],
  maxHistory: 50,
  freshnessWindowMs: 15000,
  pollIntervalMs: 2000,
  maxScanDepth: 6,
});

export function expandHomePath(inputPath, homeDir = os.homedir()) {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    return inputPath;
  }
  if (inputPath === "~") {
    return homeDir;
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

export function getConfigDir(env = process.env) {
  if (env.HERDR_PLUGIN_CONFIG_DIR && env.HERDR_PLUGIN_CONFIG_DIR.trim() !== "") {
    return env.HERDR_PLUGIN_CONFIG_DIR;
  }
  return path.join(os.homedir(), ".config", "herdr-artifact-pane");
}

export function getConfigPath(options = {}) {
  const configDir = options.configDir ?? getConfigDir(options.env);
  return path.join(configDir, "config.json");
}

function mergeConfig(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  let hasMissingKeys = false;

  const merged = {
    relativePatterns: Array.isArray(source.relativePatterns)
      ? source.relativePatterns.filter((item) => typeof item === "string" && item.trim() !== "")
      : ((hasMissingKeys = true), [...DEFAULT_CONFIG.relativePatterns]),
    globalPatterns: Array.isArray(source.globalPatterns)
      ? source.globalPatterns.filter((item) => typeof item === "string" && item.trim() !== "")
      : ((hasMissingKeys = true), [...DEFAULT_CONFIG.globalPatterns]),
    excludeDirs: Array.isArray(source.excludeDirs)
      ? source.excludeDirs.filter((item) => typeof item === "string" && item.trim() !== "")
      : ((hasMissingKeys = true), [...DEFAULT_CONFIG.excludeDirs]),
    maxHistory:
      Number.isInteger(source.maxHistory) && source.maxHistory > 0
        ? source.maxHistory
        : ((hasMissingKeys = true), DEFAULT_CONFIG.maxHistory),
    freshnessWindowMs:
      Number.isFinite(source.freshnessWindowMs) && source.freshnessWindowMs >= 0
        ? source.freshnessWindowMs
        : ((hasMissingKeys = true), DEFAULT_CONFIG.freshnessWindowMs),
    pollIntervalMs:
      Number.isFinite(source.pollIntervalMs) && source.pollIntervalMs >= 250
        ? source.pollIntervalMs
        : ((hasMissingKeys = true), DEFAULT_CONFIG.pollIntervalMs),
    maxScanDepth:
      Number.isInteger(source.maxScanDepth) && source.maxScanDepth > 0
        ? source.maxScanDepth
        : ((hasMissingKeys = true), DEFAULT_CONFIG.maxScanDepth),
  };

  return { merged, hasMissingKeys };
}

export function loadConfig(options = {}) {
  const configPath = getConfigPath(options);
  const configDir = path.dirname(configPath);

  if (!fs.existsSync(configPath)) {
    const defaults = {
      relativePatterns: [...DEFAULT_CONFIG.relativePatterns],
      globalPatterns: [...DEFAULT_CONFIG.globalPatterns],
      excludeDirs: [...DEFAULT_CONFIG.excludeDirs],
      maxHistory: DEFAULT_CONFIG.maxHistory,
      freshnessWindowMs: DEFAULT_CONFIG.freshnessWindowMs,
      pollIntervalMs: DEFAULT_CONFIG.pollIntervalMs,
      maxScanDepth: DEFAULT_CONFIG.maxScanDepth,
    };
    try {
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(configPath, `${JSON.stringify(defaults, null, 2)}\n`, "utf8");
    } catch {
      // Non-fatal: continue with in-memory defaults if config directory is read-only.
    }
    return defaults;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return {
      relativePatterns: [...DEFAULT_CONFIG.relativePatterns],
      globalPatterns: [...DEFAULT_CONFIG.globalPatterns],
      excludeDirs: [...DEFAULT_CONFIG.excludeDirs],
      maxHistory: DEFAULT_CONFIG.maxHistory,
      freshnessWindowMs: DEFAULT_CONFIG.freshnessWindowMs,
      pollIntervalMs: DEFAULT_CONFIG.pollIntervalMs,
      maxScanDepth: DEFAULT_CONFIG.maxScanDepth,
    };
  }

  const { merged, hasMissingKeys } = mergeConfig(parsed);
  if (hasMissingKeys) {
    try {
      fs.writeFileSync(configPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    } catch {
      // Ignore write failures when persisting merged defaults.
    }
  }
  return merged;
}
