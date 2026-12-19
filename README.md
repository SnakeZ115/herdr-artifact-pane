# herdr-artifact-pane

**English** | [Español](README.es.md)

A zero-dependency [Herdr](https://github.com/herdr-dev/herdr) plugin that automatically detects agent-generated Markdown artifacts (plans, walkthroughs, notes) and displays them in a right-hand split pane (`split`) with live reload, ANSI rendering, and per-session history navigation.

- **Plugin ID:** `local.artifact-pane`
- **Requirements:** Node.js `>= 20.0.0`, Herdr CLI `>= 0.7.0`
- **Dependencies:** zero external dependencies (Node.js built-in modules only)
- **Platforms:** `linux`, `macos`, `windows`

## How It Works

The plugin subscribes to `pane.agent_detected`, `pane.agent_status_changed`, `pane.closed`, and `tab.closed` via `src/hook.mjs`. When a new or updated Markdown artifact is detected within the configured freshness window, it opens (or reuses) a right-hand `viewer` split pane (`src/viewer.mjs`) without stealing focus (`--no-focus`), live-reloads edits (`[LIVE]`), and keeps a navigable history (`[HIST]`).

### Independent Per-Session Viewer

Each active agent session — whether across different tabs or in multiple panes inside the same tab — gets its own right-hand viewer split, isolated history, and scoped artifact scanning:

- **Scoped scanning:** Antigravity (`agy`) sessions automatically restrict global scanning to their own `~/.gemini/antigravity-cli/brain/<session_id>/` directory, preventing cross-session interference.
- **Flat global directories:** Agents sharing a flat global directory (such as Claude Code in `~/.claude/plans/`) still maintain independent viewer panes and per-session histories.

## Installation

> **Note:** This plugin requires the **`herdr` CLI (`>= 0.7.0`)** in your `PATH` (not `herdr-core` / `hc`, which does not provide the `plugin` subcommand).

### From GitHub Release

```bash
herdr plugin install SnakeZ115/herdr-artifact-pane --ref v0.1.0
```

### Local Link (Development)

```bash
git clone https://github.com/SnakeZ115/herdr-artifact-pane.git
herdr plugin link /absolute/path/to/herdr-artifact-pane
```

On Windows PowerShell:

```powershell
git clone https://github.com/SnakeZ115/herdr-artifact-pane.git
herdr plugin link C:\path\to\herdr-artifact-pane
```

## Installing with an AI Agent (Automated Setup)

If you are an AI coding agent (Antigravity, Claude Code, Codex, etc.) installing this plugin on behalf of a user, follow these exact steps:

### 1. Verify Prerequisites

Confirm Node.js `>= 20.0.0` and `herdr` CLI `>= 0.7.0` are available:

```bash
node -v
herdr --version
```

- If `herdr` is missing or `herdr --version` reports `hc ...` (`herdr-core`), stop and inform the user that the `herdr` CLI (`>= 0.7.0`) must be installed and added to `PATH`.

### 2. Install or Link the Plugin

**Option A — Install a tagged release (recommended for end users):**

```bash
herdr plugin install SnakeZ115/herdr-artifact-pane --ref v0.1.0
```

**Option B — Clone and link locally (recommended for development or unreleased commits):**

```bash
git clone https://github.com/SnakeZ115/herdr-artifact-pane.git
herdr plugin link /absolute/path/to/herdr-artifact-pane
```

*(Optional sanity check in a cloned repo: run `node --test tests/*.test.mjs` and confirm all tests pass.)*

### 3. Verify Registration

```bash
herdr plugin list
```

Expected output must include `local.artifact-pane (Artifact Pane) enabled` and print the `config:` directory path.

If a Herdr server is currently running, also verify the registered action:

```bash
herdr plugin action list --plugin local.artifact-pane
```

> If `herdr plugin action list` returns `server_not_running`, the plugin is still linked correctly — the user simply needs to start `herdr` first.

### 4. Customize Watched Paths (Optional)

On first run, `config.json` is auto-created in the `config:` directory printed by `herdr plugin list`. To watch additional project-specific Markdown folders, edit `config.json` and append entries to `relativePatterns` or `globalPatterns` without removing the existing defaults.

### Troubleshooting Quick Reference

| Symptom | Cause | Fix |
| --- | --- | --- |
| `unrecognized subcommand 'plugin'` | Invoked `herdr-core` (`hc`) instead of `herdr` CLI | Install and use the `herdr` CLI (`>= 0.7.0`) |
| `server_not_running` on `plugin action list` | No active Herdr session running yet | Start `herdr` in a terminal, then re-run the check |
| Old `.md` files did not auto-open | First scan performs a silent baseline to avoid noise | Create/modify an artifact or invoke `open-latest` |

## Configuration

On first startup, the plugin creates `config.json` inside `HERDR_PLUGIN_CONFIG_DIR` (falling back to `~/.config/herdr-artifact-pane/config.json` if unset). Any missing keys are automatically backfilled with defaults.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `relativePatterns` | `string[]` | `["plans/**/*.md", "artifacts/**/*.md", ".plans/**/*.md", ".artifacts/**/*.md", "docs/plans/**/*.md", "*plan*.md", "walkthrough.md"]` | Glob patterns relative to each watched workspace/worktree. |
| `globalPatterns` | `string[]` | `["~/.gemini/antigravity-cli/brain/**/implementation_plan.md", "~/.gemini/antigravity-cli/brain/**/walkthrough.md", "~/.claude/plans/**/*.md"]` | Global glob patterns (`~` expands to the user's home directory). |
| `excludeDirs` | `string[]` | `["node_modules", ".git", "dist", "target", ".worktrees"]` | Directories skipped during recursive scanning. |
| `maxHistory` | `number` | `50` | Maximum number of artifacts retained in history (integer `> 0`). |
| `freshnessWindowMs` | `number` | `15000` | Window in milliseconds to treat a file as freshly modified during initial baseline (`>= 0`). |
| `pollIntervalMs` | `number` | `2000` | Background polling interval in milliseconds inside the TUI viewer (minimum `250`). |
| `maxScanDepth` | `number` | `6` | Maximum directory depth when scanning relative patterns (integer `> 0`). |

Example `HERDR_PLUGIN_CONFIG_DIR/config.json`:

```json
{
  "relativePatterns": [
    "plans/**/*.md",
    "artifacts/**/*.md",
    ".plans/**/*.md",
    ".artifacts/**/*.md",
    "docs/plans/**/*.md",
    "*plan*.md",
    "walkthrough.md"
  ],
  "globalPatterns": [
    "~/.gemini/antigravity-cli/brain/**/implementation_plan.md",
    "~/.gemini/antigravity-cli/brain/**/walkthrough.md",
    "~/.claude/plans/**/*.md"
  ],
  "excludeDirs": ["node_modules", ".git", "dist", "target", ".worktrees"],
  "maxHistory": 50,
  "freshnessWindowMs": 15000,
  "pollIntervalMs": 2000,
  "maxScanDepth": 6
}
```

## TUI Viewer Controls & Manual Action

### Keybindings

| Keys | Action |
| --- | --- |
| `[` / `←` / `p` | Previous artifact (older in session history). |
| `]` / `→` / `n` | Next artifact (newer in session history). |
| `0` / `g` | Jump to the latest artifact (`[LIVE]`). |
| `h` | Toggle the current session's history list (`↑`/`↓` or `k`/`j` to select, `Enter` to open, `Esc`/`h` to close). |
| `↑` / `↓` / `j` / `k` / `PgUp` / `PgDn` / `Home` / `End` | Scroll the current Markdown document. |
| `r` | Reload state and force an immediate artifact rescan. |
| `q` / `Ctrl+C` | Exit the viewer and cleanly restore the terminal. |

> The top bar displays a compact badge for the active session (e.g., `[agy:db7789e7]`). When viewing an older item (`[HIST]`) and a newer artifact arrives, a banner prompts you to jump to the latest with `0` or `g`.

### Manual Action: `open-latest`

The plugin registers the `open-latest` (*Open latest artifact*) action for `workspace` and `pane` contexts (running `node src/hook.mjs --open-latest`). It rescans watched paths and opens the right-hand viewer split — or focuses the existing viewer pane if one is already open for the current session:

```bash
herdr plugin action invoke open-latest --plugin local.artifact-pane
```

## Testing

The test suite uses Node.js's built-in test runner (`node:test`):

```bash
npm test
```

Or directly:

```bash
node --test tests/*.test.mjs
```

## Automated Versioning & Releases

The [`.github/workflows/release.yml`](.github/workflows/release.yml) workflow automates SemVer bumps and GitHub Releases on every push to `main` (or manually via `workflow_dispatch` with `auto`, `patch`, `minor`, or `major`):

1. Prevents infinite loops by skipping commits whose subject starts with `chore(release):` or contains `[skip ci]`.
2. Runs `node --test tests/*.test.mjs` on Node.js 20.
3. Computes the next version via `scripts/bump-version.mjs` from commits since the latest `v*` tag using **Conventional Commits**:
   - `<type>!:` or `BREAKING CHANGE` in the body → `major`
   - `feat:` / `feat(<scope>):` → `minor`
   - Any other commit (`fix:`, `docs:`, `refactor:`, `chore:`, etc.) → `patch`
   - If no `v*` tag exists yet in `auto` mode, publishes the current version declared in `herdr-plugin.toml`.
4. Synchronizes `herdr-plugin.toml` and `package.json`, commits `chore(release): vX.Y.Z [skip ci]`, pushes the annotated tag `vX.Y.Z`, and creates a GitHub Release with generated notes.

> **Branch Protection Note:** By default the workflow uses `GITHUB_TOKEN`. If you enable Branch Protection or rulesets on `main` that block pushes from `GITHUB_TOKEN`, configure a `RELEASE_TOKEN` repository secret (a Personal Access Token with `contents: write` permission allowed to push to `main`).
