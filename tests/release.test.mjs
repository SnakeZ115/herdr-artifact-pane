import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  bumpSemver,
  determineBump,
  isReleaseCommit,
  runBumpVersion,
  updateManifestVersion,
  updatePackageJsonVersion,
} from "../scripts/bump-version.mjs";

const tempDirs = [];

function makeTempDir(prefix = "herdr-release-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTempRepo(initialVersion = "0.1.0") {
  const dir = makeTempDir("release-repo-");
  git(dir, ["init"]);
  git(dir, ["config", "user.name", "Test Bot"]);
  git(dir, ["config", "user.email", "test@example.com"]);

  const toml = [
    "# Herdr plugin manifest",
    'id = "local.artifact-pane"',
    'name = "Artifact Pane"',
    `version = "${initialVersion}"`,
    "",
    "[entrypoints.viewer]",
    'command = ["node", "src/viewer.mjs"]',
    "",
  ].join("\n");

  const pkg = `${JSON.stringify(
    {
      name: "herdr-artifact-pane",
      version: initialVersion,
      type: "module",
      scripts: { test: "node --test tests/*.test.mjs" },
    },
    null,
    2,
  )}\n`;

  fs.writeFileSync(path.join(dir, "herdr-plugin.toml"), toml, "utf8");
  fs.writeFileSync(path.join(dir, "package.json"), pkg, "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "chore: initial commit"]);

  return { dir, toml, pkg };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("release SemVer bump calculation", () => {
  it("computes patch (fix:), minor (feat:), and major (feat!: and BREAKING CHANGE)", () => {
    assert.equal(determineBump(["fix(scanner): ignore symlinks"]), "patch");
    assert.equal(bumpSemver("0.1.0", "patch"), "0.1.1");

    assert.equal(
      determineBump(["fix(hook): handle missing tab_id", "feat(viewer): add search mode"]),
      "minor",
    );
    assert.equal(bumpSemver("0.1.0", "minor"), "0.2.0");

    assert.equal(determineBump(["feat!: change split flag format"]), "major");
    assert.equal(determineBump(["feat(cli)!: change split flag format"]), "major");
    assert.equal(
      determineBump([
        {
          subject: "feat(state): new schema",
          body: "BREAKING CHANGE: state.json v1 is no longer supported.",
        },
      ]),
      "major",
    );
    assert.equal(bumpSemver("0.1.0", "major"), "1.0.0");
  });

  it("keeps 0.1.0 for the first release when no previous tags exist", () => {
    const { dir } = initTempRepo("0.1.0");
    const outputFile = path.join(dir, "github_output.txt");

    const result = runBumpVersion({
      cwd: dir,
      bump: "auto",
      githubOutputPath: outputFile,
    });

    assert.equal(result.skipped, false);
    assert.equal(result.latestTag, null);
    assert.equal(result.bump, "none");
    assert.equal(result.version, "0.1.0");
    assert.equal(result.tag, "v0.1.0");
    assert.equal(result.changed, false);

    const ghOut = fs.readFileSync(outputFile, "utf8");
    assert.match(ghOut, /version=0\.1\.0/);
    assert.match(ghOut, /tag=v0\.1\.0/);
    assert.match(ghOut, /skipped=false/);
  });
});

describe("release manifest and package.json synchronization", () => {
  it("simultaneously updates herdr-plugin.toml and package.json without corrupting surrounding content", () => {
    const { dir } = initTempRepo("0.1.0");
    git(dir, ["tag", "v0.1.0"]);

    fs.writeFileSync(path.join(dir, "README.md"), "# Updated\n", "utf8");
    git(dir, ["add", "README.md"]);
    git(dir, ["commit", "-m", "feat(viewer): add live reload indicator"]);

    const result = runBumpVersion({ cwd: dir, bump: "auto", githubOutputPath: "" });
    assert.equal(result.skipped, false);
    assert.equal(result.previousVersion, "0.1.0");
    assert.equal(result.bump, "minor");
    assert.equal(result.version, "0.2.0");
    assert.equal(result.tag, "v0.2.0");
    assert.equal(result.changed, true);

    const updatedToml = fs.readFileSync(path.join(dir, "herdr-plugin.toml"), "utf8");
    assert.match(updatedToml, /^# Herdr plugin manifest/m);
    assert.match(updatedToml, /^id = "local\.artifact-pane"$/m);
    assert.match(updatedToml, /^version = "0\.2\.0"$/m);
    assert.match(updatedToml, /^\[entrypoints\.viewer\]$/m);
    assert.match(updatedToml, /^command = \["node", "src\/viewer\.mjs"\]$/m);

    const updatedPkgRaw = fs.readFileSync(path.join(dir, "package.json"), "utf8");
    const updatedPkg = JSON.parse(updatedPkgRaw);
    assert.equal(updatedPkg.name, "herdr-artifact-pane");
    assert.equal(updatedPkg.version, "0.2.0");
    assert.equal(updatedPkg.type, "module");
    assert.deepEqual(updatedPkg.scripts, { test: "node --test tests/*.test.mjs" });
  });

  it("updateManifestVersion and updatePackageJsonVersion preserve unrelated content directly", () => {
    const toml = '# comment\nname = "x"\nversion = "1.2.3"\nother = "1.2.3"\n';
    const nextToml = updateManifestVersion(toml, "1.3.0");
    assert.equal(nextToml, '# comment\nname = "x"\nversion = "1.3.0"\nother = "1.2.3"\n');

    const pkg = '{\n  "name": "x",\n  "version": "1.2.3",\n  "dependencies": { "a": "1.2.3" }\n}\n';
    const nextPkg = updatePackageJsonVersion(pkg, "1.3.0");
    assert.equal(
      nextPkg,
      '{\n  "name": "x",\n  "version": "1.3.0",\n  "dependencies": { "a": "1.2.3" }\n}\n',
    );
  });
});

describe("release loop guard (isReleaseCommit)", () => {
  it("identifies chore(release): commits and skips bumping when HEAD is a release commit", () => {
    assert.equal(isReleaseCommit("chore(release): v0.2.0"), true);
    assert.equal(isReleaseCommit("  chore(release): bump to 1.0.0"), true);
    assert.equal(isReleaseCommit("feat(release): add release notes"), false);
    assert.equal(isReleaseCommit("chore: update deps"), false);
    assert.equal(isReleaseCommit(null), false);

    const { dir } = initTempRepo("0.2.0");
    git(dir, ["commit", "--allow-empty", "-m", "chore(release): v0.2.0"]);

    const outputFile = path.join(dir, "github_output.txt");
    const result = runBumpVersion({
      cwd: dir,
      bump: "auto",
      githubOutputPath: outputFile,
    });

    assert.equal(result.skipped, true);
    assert.equal(result.reason, "release-commit");
    assert.equal(result.headSubject, "chore(release): v0.2.0");
    assert.match(fs.readFileSync(outputFile, "utf8"), /skipped=true/);
  });
});
