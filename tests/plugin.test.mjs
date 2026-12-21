import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CONFIG_VERSION, DEFAULT_CONFIG, loadConfig } from "../src/config.mjs";
import {
  buildSessionKey,
  createEmptySession,
  createEmptyState,
  getOrCreateSession,
  loadState,
  normalizePathKey,
  pruneStaleSessions,
  saveState,
  upsertSessionHistoryEntry,
  withStateLock,
} from "../src/state.mjs";
import {
  extractMarkdownTitle,
  scanArtifacts,
  scopeGlobalPatternForSession,
} from "../src/scanner.mjs";
import { handleHook } from "../src/hook.mjs";
import { buildOpenViewerArgs, openViewerSplit } from "../src/herdr-cli.mjs";
import {
  formatInline,
  renderMarkdown,
  stripAnsi,
  visibleLength,
  wrapAnsiLine,
} from "../src/markdown.mjs";

const tempDirs = [];

function makeTempDir(prefix = "herdr-artifact-pane-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileWithMtime(filePath, content, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  const date = new Date(mtimeMs);
  fs.utimesSync(filePath, date, date);
}

function getEnvArgValues(args) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--env" && i + 1 < args.length) {
      values.push(args[i + 1]);
    }
  }
  return values;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("config", () => {
  it("migrates legacy v1 config.json to v2 by adding new default globalPatterns and excludeDirs while keeping user entries", () => {
    const configDir = makeTempDir("config-migrate-v1-");
    const legacyConfig = {
      relativePatterns: ["plans/**/*.md", "custom-notes/**/*.md"],
      globalPatterns: [
        "~/.gemini/antigravity-cli/brain/**/implementation_plan.md",
        "~/.gemini/antigravity-cli/brain/**/walkthrough.md",
        "~/.claude/plans/**/*.md",
        "~/my-custom-plans/*.md",
      ],
      excludeDirs: ["node_modules", ".git", "custom_skip"],
      maxHistory: 30,
      freshnessWindowMs: 15000,
      pollIntervalMs: 2000,
      maxScanDepth: 6,
    };
    const configPath = path.join(configDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify(legacyConfig, null, 2), "utf8");

    const loaded = loadConfig({ configDir });
    assert.equal(loaded.configVersion, CONFIG_VERSION);
    assert.equal(loaded.globalPatterns.includes("~/.gemini/antigravity-cli/brain/*/*.md"), true);
    assert.equal(loaded.globalPatterns.includes("~/my-custom-plans/*.md"), true);
    assert.equal(loaded.excludeDirs.includes("AppData"), true);
    assert.equal(loaded.excludeDirs.includes(".system_generated"), true);
    assert.equal(loaded.excludeDirs.includes("custom_skip"), true);
    assert.equal(loaded.maxHistory, 30);

    // Persisted on disk with configVersion: 2.
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(persisted.configVersion, CONFIG_VERSION);
    assert.equal(persisted.globalPatterns.includes("~/.gemini/antigravity-cli/brain/*/*.md"), true);
  });

  it("respects intentional user removals on already-migrated v2 config.json", () => {
    const configDir = makeTempDir("config-v2-respect-");
    const v2Config = {
      configVersion: CONFIG_VERSION,
      relativePatterns: ["plans/**/*.md"],
      globalPatterns: ["~/.claude/plans/**/*.md"],
      excludeDirs: ["node_modules", ".git"],
      maxHistory: 50,
      freshnessWindowMs: 15000,
      pollIntervalMs: 2000,
      maxScanDepth: 6,
    };
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(v2Config, null, 2), "utf8");

    const loaded = loadConfig({ configDir });
    assert.equal(loaded.configVersion, CONFIG_VERSION);
    assert.deepEqual(loaded.globalPatterns, ["~/.claude/plans/**/*.md"]);
    assert.deepEqual(loaded.excludeDirs, ["node_modules", ".git"]);
  });
});

describe("state", () => {
  it("buildSessionKey prioritizes session:<agent>:<id>, falls back to pane:<id>, tab:<id>, and tab:default", () => {
    assert.equal(
      buildSessionKey({
        agent: "AGY",
        agentSessionId: "43ef282f-uuid",
        sourcePaneId: "w1:p1",
        tabId: "w1:t1",
      }),
      "session:agy:43ef282f-uuid",
    );

    assert.equal(
      buildSessionKey({
        agentSessionId: "sess-99",
        sourcePaneId: "w1:p1",
        tabId: "w1:t1",
      }),
      "session:agent:sess-99",
    );

    assert.equal(
      buildSessionKey({
        agent: "claude",
        agentSessionId: "   ",
        sourcePaneId: "w1:p2",
        tabId: "w1:t1",
      }),
      "pane:w1:p2",
    );

    assert.equal(
      buildSessionKey({
        sourcePaneId: "",
        tabId: "w1:t3",
      }),
      "tab:w1:t3",
    );

    assert.equal(buildSessionKey({}), "tab:default");
  });

  it("migrates v1 flat state.json to v2 schema while preserving globalHistory", () => {
    const stateDir = makeTempDir("state-migrate-v1-");
    const v1State = {
      viewerPanes: { "w1:t1": "w1:p9" },
      watchedRoots: ["/workspace/alpha"],
      seededRoots: ["/workspace/alpha"],
      knownFiles: { "/workspace/alpha/plans/a.md": 1_700_000_000_000 },
      history: [
        {
          path: "/workspace/alpha/plans/a.md",
          title: "Legacy Plan A",
          detectedAt: "2026-01-01T00:00:00.000Z",
          mtimeMs: 1_700_000_000_000,
        },
        { invalid: true },
      ],
    };

    fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify(v1State, null, 2), "utf8");

    const loaded = loadState({ stateDir });
    assert.equal(loaded.schemaVersion, 2);
    assert.deepEqual(loaded.sessions, {});
    assert.equal(loaded.globalHistory.length, 1);
    assert.equal(loaded.globalHistory[0].title, "Legacy Plan A");
    assert.equal(loaded.globalHistory[0].path, "/workspace/alpha/plans/a.md");
    assert.equal("viewerPanes" in loaded, false);
    assert.equal("knownFiles" in loaded, false);
  });

  it("deduplicates per-session history (including win32 case-insensitive), keeps newest first, and enforces maxHistory", () => {
    const session = createEmptySession("session:agy:uuid-1");
    const baseDir = makeTempDir("state-history-");

    const fileA = path.join(baseDir, "PlanA.md");
    const fileALower = path.join(baseDir, "plana.md");
    const fileB = path.join(baseDir, "PlanB.md");
    const fileC = path.join(baseDir, "PlanC.md");
    const fileD = path.join(baseDir, "PlanD.md");

    upsertSessionHistoryEntry(
      session,
      { path: fileA, title: "A v1", mtimeMs: 100 },
      { maxHistory: 3, platform: "win32" },
    );
    upsertSessionHistoryEntry(
      session,
      { path: fileB, title: "B", mtimeMs: 200 },
      { maxHistory: 3, platform: "win32" },
    );
    upsertSessionHistoryEntry(
      session,
      { path: fileALower, title: "A v2", mtimeMs: 300 },
      { maxHistory: 3, platform: "win32" },
    );

    assert.equal(session.history.length, 2);
    assert.equal(session.history[0].title, "A v2");
    assert.equal(session.history[0].sessionKey, "session:agy:uuid-1");
    assert.equal(session.history[1].title, "B");

    upsertSessionHistoryEntry(
      session,
      { path: fileC, title: "C", mtimeMs: 400 },
      { maxHistory: 3, platform: "win32" },
    );
    upsertSessionHistoryEntry(
      session,
      { path: fileD, title: "D", mtimeMs: 500 },
      { maxHistory: 3, platform: "win32" },
    );

    assert.equal(session.history.length, 3);
    assert.deepEqual(
      session.history.map((e) => e.title),
      ["D", "C", "A v2"],
    );
  });

  it("serializes concurrent writes via withStateLock without lost updates", async () => {
    const stateDir = makeTempDir("state-lock-");
    const totalTasks = 12;
    const sessionKey = "session:agy:concurrent-test";

    await Promise.all(
      Array.from({ length: totalTasks }, (_, i) =>
        withStateLock(
          async () => {
            const state = loadState({ stateDir });
            const session = getOrCreateSession(state, sessionKey, {
              agent: "agy",
              agentSessionId: "concurrent-test",
            });
            const current = session.knownFiles.counter ?? 0;
            // Yield briefly inside the critical section to surface any race condition.
            await new Promise((resolve) => setTimeout(resolve, 5));
            session.knownFiles.counter = current + 1;
            session.knownFiles[`worker-${i}`] = i;
            saveState(state, { stateDir });
          },
          { stateDir, timeoutMs: 5000 },
        ),
      ),
    );

    const finalState = loadState({ stateDir });
    const finalSession = finalState.sessions[sessionKey];
    assert.ok(finalSession);
    assert.equal(finalSession.knownFiles.counter, totalTasks);
    for (let i = 0; i < totalTasks; i += 1) {
      assert.equal(finalSession.knownFiles[`worker-${i}`], i);
    }
  });

  it("pruneStaleSessions keeps all active viewer sessions and prunes oldest inactive sessions", () => {
    const state = createEmptyState();

    state.sessions["active-old"] = createEmptySession("active-old", {
      viewerPaneId: "w1:p10",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    state.sessions["active-mid"] = createEmptySession("active-mid", {
      viewerPaneId: "w1:p11",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    state.sessions["inactive-oldest"] = createEmptySession("inactive-oldest", {
      updatedAt: "2026-01-03T00:00:00.000Z",
    });
    state.sessions["inactive-middle"] = createEmptySession("inactive-middle", {
      updatedAt: "2026-01-04T00:00:00.000Z",
    });
    state.sessions["inactive-newest"] = createEmptySession("inactive-newest", {
      updatedAt: "2026-01-05T00:00:00.000Z",
    });

    const pruned = pruneStaleSessions(state, 3);
    assert.equal(pruned, true);
    assert.deepEqual(Object.keys(state.sessions).sort(), [
      "active-mid",
      "active-old",
      "inactive-newest",
    ]);

    // When active sessions alone exceed maxSessions, none of the active viewers are evicted.
    const prunedAgain = pruneStaleSessions(state, 1);
    assert.equal(prunedAgain, true);
    assert.deepEqual(Object.keys(state.sessions).sort(), ["active-mid", "active-old"]);
  });
});

describe("scanner", () => {
  it("performs a silent baseline of old files on first scan and indexes them", () => {
    const root = makeTempDir("scanner-baseline-");
    const homeDir = makeTempDir("scanner-home-");
    const now = 1_700_000_000_000;
    const oldMtime = now - 60_000; // older than freshnessWindowMs (15_000)

    const oldPlan = path.join(root, "plans", "legacy-plan.md");
    writeFileWithMtime(oldPlan, "# Legacy Plan\n\nDetails here.\n", oldMtime);

    const session = createEmptySession("pane:w1:p1");
    session.roots.push(root);
    const config = {
      ...DEFAULT_CONFIG,
      globalPatterns: [],
      freshnessWindowMs: 15_000,
    };

    const result = scanArtifacts(session, config, { now, homeDir });

    assert.equal(result.changed, false);
    assert.equal(result.hasFreshArtifact, false);
    assert.equal(result.detected.length, 0);
    assert.equal(session.seededRoots.length, 1);

    const key = normalizePathKey(oldPlan);
    assert.ok(Number.isFinite(session.knownFiles[key]));
    assert.equal(session.history.length, 1);
    assert.equal(session.history[0].title, "Legacy Plan");
    assert.equal(session.history[0].path, path.resolve(oldPlan));
  });

  it("detects newly created files within freshnessWindowMs and files modified later", () => {
    const root = makeTempDir("scanner-detect-");
    const homeDir = makeTempDir("scanner-home-");
    const now = 1_700_000_100_000;

    const freshPlan = path.join(root, "plans", "fresh-plan.md");
    writeFileWithMtime(freshPlan, "# Fresh Plan\n", now - 2_000);

    const session = createEmptySession("pane:w1:p1");
    session.roots.push(root);
    const config = {
      ...DEFAULT_CONFIG,
      globalPatterns: [],
      freshnessWindowMs: 15_000,
    };

    const first = scanArtifacts(session, config, { now, homeDir });
    assert.equal(first.changed, true);
    assert.equal(first.hasFreshArtifact, true);
    assert.equal(first.detected.length, 1);
    assert.equal(first.detected[0].title, "Fresh Plan");

    // Re-scanning without changes should not trigger again.
    const second = scanArtifacts(session, config, { now: now + 5_000, homeDir });
    assert.equal(second.changed, false);
    assert.equal(second.detected.length, 0);

    // Modifying the file with a newer mtime should trigger detection.
    writeFileWithMtime(freshPlan, "# Updated Fresh Plan\n", now + 10_000);
    const third = scanArtifacts(session, config, { now: now + 10_000, homeDir });
    assert.equal(third.changed, true);
    assert.equal(third.detected.length, 1);
    assert.equal(third.detected[0].title, "Updated Fresh Plan");
    assert.equal(session.history[0].title, "Updated Fresh Plan");
  });

  it("extracts # Heading titles (including with YAML frontmatter) and falls back to basename", () => {
    const dir = makeTempDir("scanner-titles-");

    const plainFile = path.join(dir, "plain.md");
    fs.writeFileSync(plainFile, "Intro\n# Architecture Overview ##\nBody\n", "utf8");
    assert.equal(extractMarkdownTitle(plainFile), "Architecture Overview");

    const frontmatterFile = path.join(dir, "frontmatter.md");
    fs.writeFileSync(
      frontmatterFile,
      "---\ntitle: Ignored Frontmatter\n# Not a heading\n---\n\n# Real Heading\n",
      "utf8",
    );
    assert.equal(extractMarkdownTitle(frontmatterFile), "Real Heading");

    const noHeadingFile = path.join(dir, "walkthrough.md");
    fs.writeFileSync(noHeadingFile, "## Only H2\nParagraph text.\n", "utf8");
    assert.equal(extractMarkdownTitle(noHeadingFile), "walkthrough.md");
  });

  it("ignores node_modules/, .git/, and .worktrees/", () => {
    const root = makeTempDir("scanner-ignore-");
    const homeDir = makeTempDir("scanner-home-");
    const now = 1_700_000_200_000;

    writeFileWithMtime(path.join(root, "node_modules", "plans", "pkg-plan.md"), "# Ignored NM\n", now);
    writeFileWithMtime(path.join(root, ".git", "plans", "git-plan.md"), "# Ignored Git\n", now);
    writeFileWithMtime(path.join(root, ".worktrees", "plans", "wt-plan.md"), "# Ignored WT\n", now);
    writeFileWithMtime(path.join(root, "plans", "valid-plan.md"), "# Valid Plan\n", now);

    const session = createEmptySession("pane:w1:p1");
    session.roots.push(root);
    const config = {
      ...DEFAULT_CONFIG,
      globalPatterns: [],
      relativePatterns: ["**/plans/**/*.md", "plans/**/*.md"],
      freshnessWindowMs: 15_000,
    };

    const result = scanArtifacts(session, config, { now, homeDir });
    assert.equal(result.changed, true);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].title, "Valid Plan");
    assert.equal(session.history.length, 1);
  });

  it("scopeGlobalPatternForSession narrows agy brain globs to agentSessionId and excludes foreign agent patterns", () => {
    const agySession = createEmptySession("session:agy:uuid-1", {
      agent: "agy",
      agentSessionId: "uuid-1",
    });

    assert.equal(
      scopeGlobalPatternForSession(
        "~/.gemini/antigravity-cli/brain/**/implementation_plan.md",
        agySession,
      ),
      "~/.gemini/antigravity-cli/brain/uuid-1/implementation_plan.md",
    );
    assert.equal(scopeGlobalPatternForSession("~/.claude/plans/**/*.md", agySession), null);

    const claudeSession = createEmptySession("session:claude:c-1", {
      agent: "claude",
      agentSessionId: "c-1",
    });
    assert.equal(
      scopeGlobalPatternForSession(
        "~/.gemini/antigravity-cli/brain/**/implementation_plan.md",
        claudeSession,
      ),
      null,
    );
    assert.equal(
      scopeGlobalPatternForSession("~/.claude/plans/**/*.md", claudeSession),
      "~/.claude/plans/**/*.md",
    );

    // End-to-end scan verification: agy uuid-1 ONLY picks up brain/uuid-1/implementation_plan.md.
    const homeDir = makeTempDir("scanner-scoped-home-");
    const now = 1_700_000_250_000;

    const ownPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "uuid-1",
      "implementation_plan.md",
    );
    const otherSessionPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "uuid-2",
      "implementation_plan.md",
    );
    const claudePlan = path.join(homeDir, ".claude", "plans", "claude-plan.md");

    writeFileWithMtime(ownPlan, "# Own UUID-1 Plan\n", now);
    writeFileWithMtime(otherSessionPlan, "# Foreign UUID-2 Plan\n", now);
    writeFileWithMtime(claudePlan, "# Foreign Claude Plan\n", now);

    const result = scanArtifacts(agySession, DEFAULT_CONFIG, { now, homeDir });
    assert.equal(result.changed, true);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].title, "Own UUID-1 Plan");
    assert.equal(result.detected[0].path, path.resolve(ownPlan));
    assert.deepEqual(
      agySession.history.map((e) => e.path),
      [path.resolve(ownPlan)],
    );
  });

  it("scopeGlobalPatternForSession skips unscoped antigravity brain patterns when agentSessionId is missing or invalid", () => {
    const agyWithoutSession = createEmptySession("pane:w19:p1", {
      agent: "agy",
      agentSessionId: null,
      sourcePaneId: "w19:p1",
      createdAt: new Date(1_700_000_260_000).toISOString(),
      updatedAt: new Date(1_700_000_260_000).toISOString(),
    });
    assert.equal(
      scopeGlobalPatternForSession(
        "~/.gemini/antigravity-cli/brain/**/implementation_plan.md",
        agyWithoutSession,
      ),
      null,
    );

    const agyInvalidSession = createEmptySession("session:agy:../escape", {
      agent: "agy",
      agentSessionId: "../escape",
    });
    assert.equal(
      scopeGlobalPatternForSession(
        "~/.gemini/antigravity-cli/brain/**/implementation_plan.md",
        agyInvalidSession,
      ),
      null,
    );

    // End-to-end scan verification: pane fallback without agentSessionId must not pull old brain sessions.
    const homeDir = makeTempDir("scanner-no-session-home-");
    const workspaceDir = makeTempDir("scanner-no-session-ws-");
    const now = 1_700_000_260_000;

    const foreignBrainPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "old-uuid-1",
      "implementation_plan.md",
    );
    const localPlan = path.join(workspaceDir, "plans", "local-plan.md");

    writeFileWithMtime(foreignBrainPlan, "# Foreign Brain Plan\n", now - 60_000);
    writeFileWithMtime(localPlan, "# Local Workspace Plan\n", now);

    agyWithoutSession.roots.push(workspaceDir);
    const result = scanArtifacts(agyWithoutSession, DEFAULT_CONFIG, { now, homeDir });

    assert.equal(result.changed, true);
    assert.deepEqual(
      agyWithoutSession.history.map((e) => e.path),
      [path.resolve(localPlan)],
    );
    assert.equal(Object.keys(agyWithoutSession.knownFiles).length, 1);
  });

  it("prunes unrelated directories during relative scanning while preserving **/ deep globs", (t) => {
    const root = makeTempDir("scanner-prune-");
    const homeDir = makeTempDir("scanner-prune-home-");
    const now = 1_700_000_270_000;

    const plansFile = path.join(root, "Plans", "nested", "deep", "feature.md");
    const docsPlansFile = path.join(root, "docs", "plans", "roadmap.md");
    const rootPlanFile = path.join(root, "my-plan.md");
    const unrelatedFile = path.join(root, "unrelated", "sub", "my-plan.md");
    const docsOtherFile = path.join(root, "docs", "api", "my-plan.md");

    writeFileWithMtime(plansFile, "# Feature Plan\n", now);
    writeFileWithMtime(docsPlansFile, "# Docs Roadmap\n", now);
    writeFileWithMtime(rootPlanFile, "# Root Plan\n", now);
    writeFileWithMtime(unrelatedFile, "# Unrelated Deep Plan\n", now);
    writeFileWithMtime(docsOtherFile, "# Docs API Plan\n", now);

    const visitedDirs = [];
    const origReaddirSync = fs.readdirSync;
    t.mock.method(fs, "readdirSync", (dirPath, ...rest) => {
      visitedDirs.push(path.resolve(String(dirPath)));
      return origReaddirSync.call(fs, dirPath, ...rest);
    });

    const session = createEmptySession("pane:w2:p1");
    session.roots.push(root);
    const config = {
      ...DEFAULT_CONFIG,
      globalPatterns: [],
      freshnessWindowMs: 15_000,
    };

    const result = scanArtifacts(session, config, { now, homeDir, platform: "win32" });
    const detectedPaths = result.detected.map((d) => d.path).sort();
    assert.deepEqual(
      detectedPaths,
      [path.resolve(docsPlansFile), path.resolve(rootPlanFile), path.resolve(plansFile)].sort(),
    );

    // Prove unrelated/ and docs/api/ were genuinely pruned (never passed to readdirSync).
    assert.equal(visitedDirs.includes(path.resolve(path.join(root, "unrelated"))), false);
    assert.equal(visitedDirs.includes(path.resolve(path.join(root, "docs", "api"))), false);
    assert.equal(visitedDirs.includes(path.resolve(path.join(root, "Plans", "nested", "deep"))), true);
  });

  it("scopes brain/*/*.md to the active session and ignores .system_generated and scratch", () => {
    const agySession = createEmptySession("session:agy:uuid-custom", {
      agent: "agy",
      agentSessionId: "uuid-custom",
    });

    assert.equal(
      scopeGlobalPatternForSession("~/.gemini/antigravity-cli/brain/*/*.md", agySession),
      "~/.gemini/antigravity-cli/brain/uuid-custom/*.md",
    );

    const homeDir = makeTempDir("scanner-brain-wildcard-");
    const now = 1_700_000_280_000;

    const customPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "uuid-custom",
      "auth_plan.md",
    );
    const scratchDoc = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "uuid-custom",
      "scratch",
      "notes.md",
    );
    const sysDoc = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "uuid-custom",
      ".system_generated",
      "internal.md",
    );
    const otherSessionDoc = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "uuid-other",
      "auth_plan.md",
    );

    writeFileWithMtime(customPlan, "# Auth Plan\n", now);
    writeFileWithMtime(scratchDoc, "# Scratch\n", now);
    writeFileWithMtime(sysDoc, "# Internal\n", now);
    writeFileWithMtime(otherSessionDoc, "# Other Session\n", now);

    const result = scanArtifacts(agySession, DEFAULT_CONFIG, { now, homeDir });
    assert.equal(result.changed, true);
    assert.deepEqual(
      agySession.history.map((e) => e.path),
      [path.resolve(customPlan)],
    );
  });

  it("treats session-scoped brain artifacts created after session.createdAt as fresh even past freshnessWindowMs", () => {
    const homeDir = makeTempDir("scanner-session-fresh-");
    const sessionStartMs = 1_700_000_300_000;
    const planMtimeMs = sessionStartMs + 5_000;
    const delayedScanNow = sessionStartMs + 30_000; // 25s after plan creation (> 15s freshnessWindowMs)

    const session = createEmptySession("session:agy:uuid-delayed", {
      agent: "agy",
      agentSessionId: "uuid-delayed",
      createdAt: new Date(sessionStartMs).toISOString(),
      updatedAt: new Date(sessionStartMs).toISOString(),
    });

    const newPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "uuid-delayed",
      "implementation_plan.md",
    );
    writeFileWithMtime(newPlan, "# Delayed Session Plan\n", planMtimeMs);

    const result = scanArtifacts(session, DEFAULT_CONFIG, { now: delayedScanNow, homeDir });
    assert.equal(result.changed, true);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].title, "Delayed Session Plan");

    // Pre-existing artifact from long before session.createdAt remains silent baseline.
    const oldSession = createEmptySession("session:agy:uuid-old", {
      agent: "agy",
      agentSessionId: "uuid-old",
      createdAt: new Date(sessionStartMs).toISOString(),
      updatedAt: new Date(sessionStartMs).toISOString(),
    });
    const legacyPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "uuid-old",
      "implementation_plan.md",
    );
    writeFileWithMtime(legacyPlan, "# Old Plan\n", sessionStartMs - 120_000);

    const oldResult = scanArtifacts(oldSession, DEFAULT_CONFIG, { now: delayedScanNow, homeDir });
    assert.equal(oldResult.changed, false);
    assert.equal(oldSession.history.length, 1);

    // Non-session-scoped workspace root past freshnessWindowMs stays silent baseline even if mtime > createdAt.
    const workspaceRoot = makeTempDir("scanner-ws-baseline-");
    const wsSession = createEmptySession("pane:w3:p1", {
      createdAt: new Date(sessionStartMs).toISOString(),
      updatedAt: new Date(sessionStartMs).toISOString(),
    });
    wsSession.roots.push(workspaceRoot);
    writeFileWithMtime(path.join(workspaceRoot, "plans", "ws-plan.md"), "# WS Plan\n", planMtimeMs);

    const wsResult = scanArtifacts(
      wsSession,
      { ...DEFAULT_CONFIG, globalPatterns: [] },
      { now: delayedScanNow, homeDir },
    );
    assert.equal(wsResult.changed, false);
    assert.equal(wsSession.history.length, 1);
  });

  it("infers and binds agentSessionId from a fresh brain artifact when Herdr omits agent_session", () => {
    const homeDir = makeTempDir("scanner-infer-home-");
    const sessionStartMs = 1_700_000_400_000;
    const now = sessionStartMs + 10_000;

    const oldPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "old-uuid-1",
      "implementation_plan.md",
    );
    const claimedPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "claimed-uuid-2",
      "implementation_plan.md",
    );
    const ownPlan = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      "fresh-uuid-3",
      "implementation_plan.md",
    );

    writeFileWithMtime(oldPlan, "# Old Conversation\n", sessionStartMs - 120_000);
    writeFileWithMtime(claimedPlan, "# Claimed By Another Pane\n", now);
    writeFileWithMtime(ownPlan, "# My New Plan\n", sessionStartMs + 4_000);

    const state = createEmptyState();
    state.sessions["pane:w1:p2"] = createEmptySession("pane:w1:p2", {
      agent: "agy",
      agentSessionId: "claimed-uuid-2",
      createdAt: new Date(sessionStartMs).toISOString(),
    });
    const session = createEmptySession("pane:w1:p4", {
      agent: "agy",
      agentSessionId: null,
      sourcePaneId: "w1:p4",
      createdAt: new Date(sessionStartMs).toISOString(),
      updatedAt: new Date(sessionStartMs).toISOString(),
    });
    state.sessions["pane:w1:p4"] = session;

    const result = scanArtifacts(session, DEFAULT_CONFIG, { now, homeDir, state });

    assert.equal(session.agentSessionId, "fresh-uuid-3");
    assert.equal(result.changed, true);
    assert.deepEqual(
      session.history.map((e) => e.path),
      [path.resolve(ownPlan)],
    );
    assert.equal(Object.keys(session.knownFiles).length, 1);
  });
});

describe("hook", () => {
  function setupHookSandbox(configOverrides = { globalPatterns: [] }) {
    const sandbox = makeTempDir("hook-sandbox-");
    const stateDir = path.join(sandbox, "state");
    const configDir = path.join(sandbox, "config");
    const workspaceDir = path.join(sandbox, "workspace");
    const homeDir = path.join(sandbox, "home");

    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    fs.writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({ ...DEFAULT_CONFIG, ...configOverrides }, null, 2),
      "utf8",
    );

    return { stateDir, configDir, workspaceDir, homeDir };
  }

  it("isolates two distinct agy sessions across tabs with independent viewers and brain artifacts", async () => {
    const { stateDir, configDir, workspaceDir, homeDir } = setupHookSandbox({
      globalPatterns: [...DEFAULT_CONFIG.globalPatterns],
    });
    const now = 1_700_000_500_000;

    const sessionId1 = "43ef282f-1111-4444-8888-aaaaaaaaaaaa";
    const sessionId2 = "db7789e7-2222-4444-8888-bbbbbbbbbbbb";
    const key1 = `session:agy:${sessionId1}`;
    const key2 = `session:agy:${sessionId2}`;

    const plan1 = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      sessionId1,
      "implementation_plan.md",
    );
    const plan2 = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      sessionId2,
      "implementation_plan.md",
    );

    writeFileWithMtime(plan1, "# Session 1 Plan\n", now);
    writeFileWithMtime(plan2, "# Session 2 Plan\n", now);

    const panes = {
      "w1:p1": {
        pane_id: "w1:p1",
        tab_id: "w1:t1",
        cwd: workspaceDir,
        agent: "agy",
        agent_session: { value: sessionId1 },
      },
      "w1:p4": {
        pane_id: "w1:p4",
        tab_id: "w1:t2",
        cwd: workspaceDir,
        agent: "agy",
        agent_session: { value: sessionId2 },
      },
    };

    const openPayloads = [];
    let viewerSeq = 10;
    const cli = {
      getPane: (id) => panes[id] ?? null,
      focusPane: () => true,
      openViewerSplit: (payload) => {
        openPayloads.push(payload);
        viewerSeq += 1;
        const paneId = `w1:p${viewerSeq}`;
        panes[paneId] = { pane_id: paneId, tab_id: payload.tabId };
        return { paneId, tabId: payload.tabId };
      },
    };

    const res1 = await handleHook({
      argv: [],
      now,
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "agent.turn.completed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({
          tab_id: "w1:t1",
          focused_pane_id: "w1:p1",
          focused_pane_cwd: workspaceDir,
        }),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "w1:p1", tab_id: "w1:t1" } }),
      },
      cli,
    });

    const res2 = await handleHook({
      argv: [],
      now,
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "agent.turn.completed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({
          tab_id: "w1:t2",
          focused_pane_id: "w1:p4",
          focused_pane_cwd: workspaceDir,
        }),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "w1:p4", tab_id: "w1:t2" } }),
      },
      cli,
    });

    assert.equal(res1.action, "opened_viewer");
    assert.equal(res2.action, "opened_viewer");
    assert.equal(res1.sessionKey, key1);
    assert.equal(res2.sessionKey, key2);
    assert.notEqual(res1.paneId, res2.paneId);

    assert.equal(openPayloads.length, 2);
    assert.equal(openPayloads[0].sessionKey, key1);
    assert.equal(openPayloads[0].targetPaneId, "w1:p1");
    assert.ok(
      getEnvArgValues(buildOpenViewerArgs(openPayloads[0])).includes(
        `HERDR_ARTIFACT_SESSION_KEY=${key1}`,
      ),
    );
    assert.equal(openPayloads[1].sessionKey, key2);
    assert.equal(openPayloads[1].targetPaneId, "w1:p4");
    assert.ok(
      getEnvArgValues(buildOpenViewerArgs(openPayloads[1])).includes(
        `HERDR_ARTIFACT_SESSION_KEY=${key2}`,
      ),
    );

    const saved = loadState({ stateDir });
    assert.equal(saved.sessions[key1].viewerPaneId, res1.paneId);
    assert.equal(saved.sessions[key2].viewerPaneId, res2.paneId);
    assert.deepEqual(
      saved.sessions[key1].history.map((e) => e.path),
      [path.resolve(plan1)],
    );
    assert.deepEqual(
      saved.sessions[key2].history.map((e) => e.path),
      [path.resolve(plan2)],
    );
  });

  it("gives two distinct agent sessions inside the same tab their own viewerPaneId and --target-pane", async () => {
    const { stateDir, configDir, homeDir } = setupHookSandbox();
    const rootA = makeTempDir("same-tab-a-");
    const rootB = makeTempDir("same-tab-b-");
    const now = 1_700_000_550_000;

    writeFileWithMtime(path.join(rootA, "plans", "a.md"), "# Plan A\n", now);
    writeFileWithMtime(path.join(rootB, "plans", "b.md"), "# Plan B\n", now);

    const panes = {
      "w1:p1": {
        pane_id: "w1:p1",
        tab_id: "w1:t1",
        cwd: rootA,
        agent: "agy",
        agent_session: { value: "sess-a" },
      },
      "w1:p2": {
        pane_id: "w1:p2",
        tab_id: "w1:t1",
        cwd: rootB,
        agent: "claude",
        agent_session: { value: "sess-b" },
      },
    };

    const openPayloads = [];
    const cli = {
      getPane: (id) => panes[id] ?? null,
      focusPane: () => true,
      openViewerSplit: (payload) => {
        openPayloads.push(payload);
        const paneId = `w1:viewer-${openPayloads.length}`;
        panes[paneId] = { pane_id: paneId, tab_id: payload.tabId };
        return { paneId, tabId: payload.tabId };
      },
    };

    const resA = await handleHook({
      argv: [],
      now,
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "agent.turn.completed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ tab_id: "w1:t1", focused_pane_id: "w1:p1" }),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "w1:p1", tab_id: "w1:t1" } }),
      },
      cli,
    });

    const resB = await handleHook({
      argv: [],
      now,
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "agent.turn.completed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ tab_id: "w1:t1", focused_pane_id: "w1:p2" }),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "w1:p2", tab_id: "w1:t1" } }),
      },
      cli,
    });

    assert.equal(resA.action, "opened_viewer");
    assert.equal(resB.action, "opened_viewer");
    assert.notEqual(resA.paneId, resB.paneId);
    assert.equal(openPayloads[0].targetPaneId, "w1:p1");
    assert.equal(openPayloads[1].targetPaneId, "w1:p2");

    const argsA = buildOpenViewerArgs(openPayloads[0]);
    const argsB = buildOpenViewerArgs(openPayloads[1]);
    assert.equal(argsA[argsA.indexOf("--target-pane") + 1], "w1:p1");
    assert.equal(argsB[argsB.indexOf("--target-pane") + 1], "w1:p2");

    const saved = loadState({ stateDir });
    assert.equal(saved.sessions["session:agy:sess-a"].viewerPaneId, resA.paneId);
    assert.equal(saved.sessions["session:claude:sess-b"].viewerPaneId, resB.paneId);
  });

  it("clears ONLY the closed viewer session viewerPaneId on pane.closed without disturbing other active sessions", async () => {
    const { stateDir, configDir, homeDir } = setupHookSandbox();
    const initial = createEmptyState();
    initial.sessions["session:agy:s1"] = createEmptySession("session:agy:s1", {
      tabId: "w1:t1",
      sourcePaneId: "w1:p1",
      viewerPaneId: "w1:viewer-1",
    });
    initial.sessions["session:agy:s2"] = createEmptySession("session:agy:s2", {
      tabId: "w1:t1",
      sourcePaneId: "w1:p2",
      viewerPaneId: "w1:viewer-2",
    });
    saveState(initial, { stateDir });

    const res = await handleHook({
      argv: [],
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "pane.closed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({}),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "w1:viewer-1" } }),
      },
    });

    assert.equal(res.action, "pane.closed");
    assert.equal(res.removed, true);
    const updated = loadState({ stateDir });
    assert.equal(updated.sessions["session:agy:s1"].viewerPaneId, null);
    assert.equal(updated.sessions["session:agy:s2"].viewerPaneId, "w1:viewer-2");
  });

  it("clears viewerPaneId for all sessions belonging to the closed tab on tab.closed without affecting other tabs", async () => {
    const { stateDir, configDir, homeDir } = setupHookSandbox();
    const initial = createEmptyState();
    initial.sessions["session:agy:t1-a"] = createEmptySession("session:agy:t1-a", {
      tabId: "w1:t1",
      viewerPaneId: "w1:viewer-1",
    });
    initial.sessions["session:agy:t1-b"] = createEmptySession("session:agy:t1-b", {
      tabId: "w1:t1",
      viewerPaneId: "w1:viewer-2",
    });
    initial.sessions["session:agy:t2-a"] = createEmptySession("session:agy:t2-a", {
      tabId: "w1:t2",
      viewerPaneId: "w1:viewer-3",
    });
    saveState(initial, { stateDir });

    const res = await handleHook({
      argv: [],
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "tab.closed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({}),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { tab_id: "w1:t1" } }),
      },
    });

    assert.equal(res.action, "tab.closed");
    assert.equal(res.removed, true);
    const updated = loadState({ stateDir });
    assert.equal(updated.sessions["session:agy:t1-a"].viewerPaneId, null);
    assert.equal(updated.sessions["session:agy:t1-b"].viewerPaneId, null);
    assert.equal(updated.sessions["session:agy:t2-a"].viewerPaneId, "w1:viewer-3");
  });

  it("ignores events originating from any registered viewerPaneId", async () => {
    const { stateDir, configDir, workspaceDir, homeDir } = setupHookSandbox();
    const initial = createEmptyState();
    initial.sessions["session:agy:s1"] = createEmptySession("session:agy:s1", {
      tabId: "w1:t1",
      viewerPaneId: "pane-viewer-1",
    });
    saveState(initial, { stateDir });

    let openCalled = false;
    const res = await handleHook({
      argv: [],
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "agent.turn.completed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({
          tab_id: "w1:t1",
          focused_pane_id: "pane-viewer-1",
          focused_pane_cwd: workspaceDir,
        }),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "pane-viewer-1" } }),
      },
      cli: {
        getPane: () => ({ pane_id: "pane-viewer-1" }),
        focusPane: () => true,
        openViewerSplit: () => {
          openCalled = true;
          return { paneId: "pane-dup", tabId: "w1:t1" };
        },
      },
    });

    assert.equal(res.action, "ignored_viewer_pane");
    assert.equal(openCalled, false);
  });

  it("reuses a live viewerPaneId without opening duplicate splits", async () => {
    const { stateDir, configDir, workspaceDir, homeDir } = setupHookSandbox();
    const now = 1_700_000_300_000;
    writeFileWithMtime(path.join(workspaceDir, "plans", "new.md"), "# New Plan\n", now);

    const initial = createEmptyState();
    initial.sessions["pane:pane-agent-1"] = createEmptySession("pane:pane-agent-1", {
      tabId: "tab-1",
      sourcePaneId: "pane-agent-1",
      viewerPaneId: "pane-viewer-live",
    });
    saveState(initial, { stateDir });

    let openCalls = 0;
    let focusCalls = 0;

    const res = await handleHook({
      argv: [],
      now,
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "agent.turn.completed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({
          tab_id: "tab-1",
          focused_pane_id: "pane-agent-1",
          focused_pane_cwd: workspaceDir,
        }),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "pane-agent-1" } }),
      },
      cli: {
        getPane: (id) => (id === "pane-viewer-live" ? { pane_id: id } : null),
        focusPane: () => {
          focusCalls += 1;
          return true;
        },
        openViewerSplit: () => {
          openCalls += 1;
          return { paneId: "pane-dup", tabId: "tab-1" };
        },
      },
    });

    assert.equal(res.action, "reused_existing");
    assert.equal(res.paneId, "pane-viewer-live");
    assert.equal(openCalls, 0);
    assert.equal(focusCalls, 0);
  });

  it("passes focus: false on automatic detection and focus: true ONLY on --open-latest", async () => {
    const { stateDir, configDir, workspaceDir, homeDir } = setupHookSandbox();
    const now = 1_700_000_400_000;
    writeFileWithMtime(path.join(workspaceDir, "plans", "auto.md"), "# Auto Plan\n", now);

    const openPayloads = [];
    const autoRes = await handleHook({
      argv: [],
      now,
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "agent.turn.completed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({
          tab_id: "tab-auto",
          focused_pane_id: "pane-agent-1",
          focused_pane_cwd: workspaceDir,
        }),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "pane-agent-1" } }),
      },
      cli: {
        getPane: () => null,
        focusPane: () => true,
        openViewerSplit: (payload) => {
          openPayloads.push(payload);
          return { paneId: "pane-viewer-auto", tabId: payload.tabId };
        },
      },
    });

    assert.equal(autoRes.action, "opened_viewer");
    assert.equal(openPayloads.length, 1);
    assert.equal(openPayloads[0].focus, false);

    // Manual action on a different session without an existing viewer must pass focus: true.
    const manualRes = await handleHook({
      argv: ["--open-latest"],
      now: now + 1_000,
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({
          tab_id: "tab-manual",
          focused_pane_id: "pane-agent-2",
          focused_pane_cwd: workspaceDir,
        }),
      },
      cli: {
        getPane: () => null,
        focusPane: () => true,
        openViewerSplit: (payload) => {
          openPayloads.push(payload);
          return { paneId: "pane-viewer-manual", tabId: payload.tabId };
        },
      },
    });

    assert.equal(manualRes.action, "opened_viewer");
    assert.equal(openPayloads.length, 2);
    assert.equal(openPayloads[1].focus, true);
  });

  it("invokes cli.getPane before acquiring state.lock to minimize lock contention", async () => {
    const { stateDir, configDir, workspaceDir, homeDir } = setupHookSandbox();
    const lockPath = path.join(stateDir, "state.lock");
    let lockExistedDuringGetPane = null;

    await handleHook({
      argv: [],
      now: 1_700_000_600_000,
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "pane.agent_status_changed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ tab_id: "w1:t1", focused_pane_id: "w1:p1" }),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "w1:p1", tab_id: "w1:t1" } }),
      },
      cli: {
        getPane: () => {
          lockExistedDuringGetPane = fs.existsSync(lockPath);
          return {
            pane_id: "w1:p1",
            tab_id: "w1:t1",
            cwd: workspaceDir,
            agent: "agy",
            agent_session: { value: "sess-lock-test" },
          };
        },
        focusPane: () => true,
        openViewerSplit: () => ({ paneId: "w1:v1", tabId: "w1:t1" }),
      },
    });

    assert.equal(lockExistedDuringGetPane, false);
    assert.equal(fs.existsSync(lockPath), false);
  });
});

describe("herdr-cli", () => {
  it("buildOpenViewerArgs omits --cwd and includes split, direction, focus flag, sessionKey env, and tab env", () => {
    const autoArgs = buildOpenViewerArgs({
      targetPaneId: "pane-10",
      tabId: "tab-99",
      sessionKey: "session:agy:uuid-99",
      focus: false,
    });

    assert.equal(autoArgs.includes("--cwd"), false);
    assert.equal(autoArgs.includes("--placement"), true);
    assert.equal(autoArgs[autoArgs.indexOf("--placement") + 1], "split");
    assert.equal(autoArgs.includes("--direction"), true);
    assert.equal(autoArgs[autoArgs.indexOf("--direction") + 1], "right");
    assert.equal(autoArgs.includes("--no-focus"), true);
    assert.equal(autoArgs.includes("--focus"), false);
    assert.equal(autoArgs.includes("--target-pane"), true);
    assert.equal(autoArgs[autoArgs.indexOf("--target-pane") + 1], "pane-10");
    assert.deepEqual(getEnvArgValues(autoArgs), [
      "HERDR_ARTIFACT_SESSION_KEY=session:agy:uuid-99",
      "HERDR_ARTIFACT_TAB_ID=tab-99",
    ]);

    const manualArgs = buildOpenViewerArgs({
      targetPaneId: "pane-10",
      tabId: "tab-99",
      sessionKey: "session:agy:uuid-99",
      focus: true,
    });
    assert.equal(manualArgs.includes("--focus"), true);
    assert.equal(manualArgs.includes("--no-focus"), false);
    assert.equal(manualArgs.includes("--cwd"), false);
  });

  it("openViewerSplit parses result.plugin_pane.pane.pane_id and forwards sessionKey env properly", () => {
    let capturedBin = null;
    let capturedArgs = null;

    const result = openViewerSplit({
      targetPaneId: "pane-src",
      tabId: "tab-7",
      sessionKey: "session:agy:uuid-7",
      focus: false,
      bin: "herdr-mock",
      execFileSync: (bin, args) => {
        capturedBin = bin;
        capturedArgs = args;
        return JSON.stringify({
          result: {
            plugin_pane: {
              pane: {
                pane_id: "pane-viewer-42",
                tab_id: "tab-7",
              },
            },
          },
        });
      },
    });

    assert.equal(capturedBin, "herdr-mock");
    assert.equal(capturedArgs.includes("--no-focus"), true);
    assert.equal(capturedArgs.includes("--cwd"), false);
    assert.deepEqual(getEnvArgValues(capturedArgs), [
      "HERDR_ARTIFACT_SESSION_KEY=session:agy:uuid-7",
      "HERDR_ARTIFACT_TAB_ID=tab-7",
    ]);
    assert.deepEqual(result, {
      paneId: "pane-viewer-42",
      tabId: "tab-7",
    });
  });
});

describe("markdown", () => {
  it("renders headings, fenced code blocks, GFM tables, checklists, GitHub alerts, and inline formatting", () => {
    const doc = [
      "# Main Title",
      "",
      "## Section Two",
      "",
      "Paragraph with **bold**, *italic*, `code`, ~~old~~, and [Docs](https://example.com).",
      "",
      "> [!NOTE]",
      "> Helpful note body.",
      "",
      "> [!WARNING]",
      "> Watch out for dragons.",
      "",
      "- [x] Completed task",
      "- [ ] Pending task",
      "",
      "| Name | Status |",
      "| ---- | ------ |",
      "| Core | Ready  |",
      "",
      "```js",
      "const answer = 42;",
      "```",
    ].join("\n");

    const lines = renderMarkdown(doc, { width: 80 });
    const plain = lines.map(stripAnsi).join("\n");

    // Headings and underlines
    assert.match(plain, /Main Title/);
    assert.match(plain, /═{8,}/);
    assert.match(plain, /Section Two/);
    assert.match(plain, /─{8,}/);

    // Inline formatting preserved in ANSI output
    const inlineSample = formatInline("**bold** *italic* `code` ~~old~~ [Docs](https://example.com)");
    assert.match(inlineSample, /\x1b\[1mbold\x1b\[0m/);
    assert.match(inlineSample, /\x1b\[3mitalic\x1b\[0m/);
    assert.match(inlineSample, /\x1b\[48;5;236m\x1b\[36m code \x1b\[0m/);
    assert.match(inlineSample, /\x1b\[9m\x1b\[2mold\x1b\[0m/);
    assert.match(inlineSample, /Docs.*\(https:\/\/example\.com\)/);

    // GitHub alerts
    assert.match(plain, /┃ \[NOTE\]/);
    assert.match(plain, /┃ Helpful note body\./);
    assert.match(plain, /┃ \[WARNING\]/);
    assert.match(plain, /┃ Watch out for dragons\./);

    // Checklists
    assert.match(plain, /☑ Completed task/);
    assert.match(plain, /☐ Pending task/);

    // GFM table box drawing
    assert.match(plain, /┌.*┬.*┐/);
    assert.match(plain, /│ Name\s*│ Status\s*│/);
    assert.match(plain, /│ Core\s*│ Ready\s*│/);
    assert.match(plain, /└.*┴.*┘/);

    // Fenced code block
    assert.match(plain, /╭─ js ─+/);
    assert.match(plain, /│ const answer = 42;/);
    assert.match(plain, /╰─+/);
  });

  it("wraps lines respecting visible width without breaking ANSI escape codes", () => {
    const styled = formatInline(
      "This is a **very important bold sentence** with `inline_code_token` and *italicized words* that must wrap cleanly.",
    );
    const maxWidth = 28;
    const wrapped = wrapAnsiLine(styled, maxWidth, "  ");

    assert.ok(wrapped.length > 1);
    for (const line of wrapped) {
      assert.ok(
        visibleLength(line) <= maxWidth,
        `Expected visibleLength <= ${maxWidth}, got ${visibleLength(line)} for "${stripAnsi(line)}"`,
      );
      // After stripping valid ANSI SGR sequences, no raw ESC character or broken fragment may remain.
      assert.equal(stripAnsi(line).includes("\x1b"), false);
    }

    const rejoined = wrapped
      .map((l) => stripAnsi(l).trim())
      .join(" ")
      .replace(/\s+/g, " ");
    assert.equal(
      rejoined,
      "This is a very important bold sentence with inline_code_token and italicized words that must wrap cleanly.",
    );
  });
});
