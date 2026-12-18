import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_CONFIG } from "../src/config.mjs";
import {
  createEmptyState,
  loadState,
  normalizePathKey,
  saveState,
  upsertHistoryEntry,
  withStateLock,
} from "../src/state.mjs";
import { extractMarkdownTitle, scanArtifacts } from "../src/scanner.mjs";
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("scanner", () => {
  it("performs a silent baseline of old files on first scan and indexes them", () => {
    const root = makeTempDir("scanner-baseline-");
    const homeDir = makeTempDir("scanner-home-");
    const now = 1_700_000_000_000;
    const oldMtime = now - 60_000; // older than freshnessWindowMs (15_000)

    const oldPlan = path.join(root, "plans", "legacy-plan.md");
    writeFileWithMtime(oldPlan, "# Legacy Plan\n\nDetails here.\n", oldMtime);

    const state = createEmptyState();
    state.watchedRoots.push(root);
    const config = {
      ...DEFAULT_CONFIG,
      globalPatterns: [],
      freshnessWindowMs: 15_000,
    };

    const result = scanArtifacts(state, config, { now, homeDir });

    assert.equal(result.changed, false);
    assert.equal(result.hasFreshArtifact, false);
    assert.equal(result.detected.length, 0);
    assert.equal(state.seededRoots.length, 1);

    const key = normalizePathKey(oldPlan);
    assert.ok(Number.isFinite(state.knownFiles[key]));
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].title, "Legacy Plan");
    assert.equal(state.history[0].path, path.resolve(oldPlan));
  });

  it("detects newly created files within freshnessWindowMs and files modified later", () => {
    const root = makeTempDir("scanner-detect-");
    const homeDir = makeTempDir("scanner-home-");
    const now = 1_700_000_100_000;

    const freshPlan = path.join(root, "plans", "fresh-plan.md");
    writeFileWithMtime(freshPlan, "# Fresh Plan\n", now - 2_000);

    const state = createEmptyState();
    state.watchedRoots.push(root);
    const config = {
      ...DEFAULT_CONFIG,
      globalPatterns: [],
      freshnessWindowMs: 15_000,
    };

    const first = scanArtifacts(state, config, { now, homeDir });
    assert.equal(first.changed, true);
    assert.equal(first.hasFreshArtifact, true);
    assert.equal(first.detected.length, 1);
    assert.equal(first.detected[0].title, "Fresh Plan");

    // Re-scanning without changes should not trigger again.
    const second = scanArtifacts(state, config, { now: now + 5_000, homeDir });
    assert.equal(second.changed, false);
    assert.equal(second.detected.length, 0);

    // Modifying the file with a newer mtime should trigger detection.
    writeFileWithMtime(freshPlan, "# Updated Fresh Plan\n", now + 10_000);
    const third = scanArtifacts(state, config, { now: now + 10_000, homeDir });
    assert.equal(third.changed, true);
    assert.equal(third.detected.length, 1);
    assert.equal(third.detected[0].title, "Updated Fresh Plan");
    assert.equal(state.history[0].title, "Updated Fresh Plan");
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

    const state = createEmptyState();
    state.watchedRoots.push(root);
    const config = {
      ...DEFAULT_CONFIG,
      globalPatterns: [],
      relativePatterns: ["**/plans/**/*.md", "plans/**/*.md"],
      freshnessWindowMs: 15_000,
    };

    const result = scanArtifacts(state, config, { now, homeDir });
    assert.equal(result.changed, true);
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].title, "Valid Plan");
    assert.equal(state.history.length, 1);
  });
});

describe("state", () => {
  it("deduplicates paths (including win32 case-insensitive), keeps newest first, and enforces maxHistory", () => {
    const state = createEmptyState();
    const baseDir = makeTempDir("state-history-");

    const fileA = path.join(baseDir, "PlanA.md");
    const fileALower = path.join(baseDir, "plana.md");
    const fileB = path.join(baseDir, "PlanB.md");
    const fileC = path.join(baseDir, "PlanC.md");
    const fileD = path.join(baseDir, "PlanD.md");

    upsertHistoryEntry(state, { path: fileA, title: "A v1", mtimeMs: 100 }, { maxHistory: 3, platform: "win32" });
    upsertHistoryEntry(state, { path: fileB, title: "B", mtimeMs: 200 }, { maxHistory: 3, platform: "win32" });
    upsertHistoryEntry(state, { path: fileALower, title: "A v2", mtimeMs: 300 }, { maxHistory: 3, platform: "win32" });

    assert.equal(state.history.length, 2);
    assert.equal(state.history[0].title, "A v2");
    assert.equal(state.history[1].title, "B");

    upsertHistoryEntry(state, { path: fileC, title: "C", mtimeMs: 400 }, { maxHistory: 3, platform: "win32" });
    upsertHistoryEntry(state, { path: fileD, title: "D", mtimeMs: 500 }, { maxHistory: 3, platform: "win32" });

    assert.equal(state.history.length, 3);
    assert.deepEqual(
      state.history.map((e) => e.title),
      ["D", "C", "A v2"],
    );
  });

  it("serializes concurrent writes via withStateLock without lost updates", async () => {
    const stateDir = makeTempDir("state-lock-");
    const totalTasks = 12;

    await Promise.all(
      Array.from({ length: totalTasks }, (_, i) =>
        withStateLock(
          async () => {
            const state = loadState({ stateDir });
            const current = state.knownFiles.counter ?? 0;
            // Yield briefly inside the critical section to surface any race condition.
            await new Promise((resolve) => setTimeout(resolve, 5));
            state.knownFiles.counter = current + 1;
            state.knownFiles[`worker-${i}`] = i;
            saveState(state, { stateDir });
          },
          { stateDir, timeoutMs: 5000 },
        ),
      ),
    );

    const finalState = loadState({ stateDir });
    assert.equal(finalState.knownFiles.counter, totalTasks);
    for (let i = 0; i < totalTasks; i += 1) {
      assert.equal(finalState.knownFiles[`worker-${i}`], i);
    }
  });
});

describe("hook", () => {
  function setupHookSandbox() {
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
      JSON.stringify({ ...DEFAULT_CONFIG, globalPatterns: [] }, null, 2),
      "utf8",
    );

    return { stateDir, configDir, workspaceDir, homeDir };
  }

  it("cleans viewerPanes by value on pane.closed even when tab_id is absent", async () => {
    const { stateDir, configDir, homeDir } = setupHookSandbox();
    const initial = createEmptyState();
    initial.viewerPanes = { "tab-1": "pane-viewer-1", "tab-2": "pane-viewer-2" };
    saveState(initial, { stateDir });

    const res = await handleHook({
      argv: [],
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "pane.closed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({}),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { pane_id: "pane-viewer-1" } }),
      },
    });

    assert.equal(res.action, "pane.closed");
    assert.equal(res.removed, true);
    const updated = loadState({ stateDir });
    assert.deepEqual(updated.viewerPanes, { "tab-2": "pane-viewer-2" });
  });

  it("cleans viewerPanes by key on tab.closed", async () => {
    const { stateDir, configDir, homeDir } = setupHookSandbox();
    const initial = createEmptyState();
    initial.viewerPanes = { "tab-1": "pane-viewer-1", "tab-2": "pane-viewer-2" };
    saveState(initial, { stateDir });

    const res = await handleHook({
      argv: [],
      stateDir,
      configDir,
      homeDir,
      env: {
        HERDR_PLUGIN_EVENT: "tab.closed",
        HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({}),
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ data: { tab_id: "tab-2" } }),
      },
    });

    assert.equal(res.action, "tab.closed");
    assert.equal(res.removed, true);
    const updated = loadState({ stateDir });
    assert.deepEqual(updated.viewerPanes, { "tab-1": "pane-viewer-1" });
  });

  it("ignores events originating from its own viewer pane", async () => {
    const { stateDir, configDir, workspaceDir, homeDir } = setupHookSandbox();
    const initial = createEmptyState();
    initial.viewerPanes = { "tab-1": "pane-viewer-1" };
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
          tab_id: "tab-1",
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
          return { paneId: "pane-dup", tabId: "tab-1" };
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
    initial.viewerPanes = { "tab-1": "pane-viewer-live" };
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

    // Manual action on a different tab without an existing viewer must pass focus: true.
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
});

describe("herdr-cli", () => {
  it("buildOpenViewerArgs omits --cwd and includes split, direction, focus flag, and tab env", () => {
    const autoArgs = buildOpenViewerArgs({
      targetPaneId: "pane-10",
      tabId: "tab-99",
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
    assert.equal(autoArgs.includes("--env"), true);
    assert.equal(autoArgs[autoArgs.indexOf("--env") + 1], "HERDR_ARTIFACT_TAB_ID=tab-99");

    const manualArgs = buildOpenViewerArgs({
      targetPaneId: "pane-10",
      tabId: "tab-99",
      focus: true,
    });
    assert.equal(manualArgs.includes("--focus"), true);
    assert.equal(manualArgs.includes("--no-focus"), false);
    assert.equal(manualArgs.includes("--cwd"), false);
  });

  it("openViewerSplit parses result.plugin_pane.pane.pane_id properly", () => {
    let capturedBin = null;
    let capturedArgs = null;

    const result = openViewerSplit({
      targetPaneId: "pane-src",
      tabId: "tab-7",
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
