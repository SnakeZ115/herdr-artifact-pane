import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const VALID_BUMPS = new Set(['auto', 'patch', 'minor', 'major']);
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const BREAKING_SUBJECT_RE = /^[a-zA-Z0-9_-]+(?:\([^)]+\))?!:/;
const BREAKING_BODY_RE = /BREAKING[ -]CHANGE/;
const FEAT_SUBJECT_RE = /^feat(?:\([^)]+\))?:/;
const MANIFEST_VERSION_RE = /^([ \t]*version[ \t]*=[ \t]*")([^"]*)(")/m;
const PACKAGE_VERSION_RE = /^([ \t]*"version"[ \t]*:[ \t]*")([^"]*)(")/m;

export function isReleaseCommit(subject) {
  if (typeof subject !== 'string') {
    return false;
  }
  return subject.trim().startsWith('chore(release):');
}

export function parseSemver(version) {
  if (typeof version !== 'string') {
    throw new Error(`Invalid SemVer string: ${String(version)}`);
  }
  const match = SEMVER_RE.exec(version.trim());
  if (!match) {
    throw new Error(`Invalid SemVer format: "${version}"`);
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

export function determineBump(commits) {
  let level = 'patch';

  for (const commit of commits ?? []) {
    let subject = '';
    let body = '';

    if (typeof commit === 'string') {
      const [firstLine = '', ...rest] = commit.split(/\r?\n/);
      subject = firstLine.trim();
      body = rest.join('\n');
    } else if (commit && typeof commit === 'object') {
      subject = typeof commit.subject === 'string' ? commit.subject.trim() : '';
      body = typeof commit.body === 'string' ? commit.body : '';
    }

    if (BREAKING_SUBJECT_RE.test(subject) || BREAKING_BODY_RE.test(body)) {
      return 'major';
    }

    if (FEAT_SUBJECT_RE.test(subject)) {
      level = 'minor';
    }
  }

  return level;
}

export function bumpSemver(version, bump) {
  const { major, minor, patch } = parseSemver(version);

  switch (bump) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new Error(`Unsupported bump type: "${bump}"`);
  }
}

export function updateManifestVersion(tomlContent, nextVersion) {
  const { major, minor, patch } = parseSemver(nextVersion);
  const normalized = `${major}.${minor}.${patch}`;

  if (!MANIFEST_VERSION_RE.test(tomlContent)) {
    throw new Error('Could not find version field in herdr-plugin.toml');
  }

  const updated = tomlContent.replace(MANIFEST_VERSION_RE, `$1${normalized}$3`);
  const verifyMatch = MANIFEST_VERSION_RE.exec(updated);
  if (!verifyMatch || verifyMatch[2] !== normalized) {
    throw new Error(`Failed to verify updated version "${normalized}" in herdr-plugin.toml`);
  }

  return updated;
}

export function updatePackageJsonVersion(jsonContent, nextVersion) {
  const { major, minor, patch } = parseSemver(nextVersion);
  const normalized = `${major}.${minor}.${patch}`;

  if (!PACKAGE_VERSION_RE.test(jsonContent)) {
    throw new Error('Could not find "version" field in package.json');
  }

  const updated = jsonContent.replace(PACKAGE_VERSION_RE, `$1${normalized}$3`);
  const parsed = JSON.parse(updated);
  if (parsed.version !== normalized) {
    throw new Error(`Failed to verify updated version "${normalized}" in package.json`);
  }

  return updated;
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function getLatestTag(cwd) {
  try {
    const tag = runGit(['describe', '--tags', '--abbrev=0', '--match', 'v*'], cwd);
    return tag || null;
  } catch {
    return null;
  }
}

function getCommitsSinceTag(tag, cwd) {
  const range = `${tag}..HEAD`;
  const raw = runGit(['log', range, '--format=%s%x1f%b%x1e'], cwd);
  if (!raw) {
    return [];
  }

  return raw
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject = '', body = ''] = entry.split('\x1f');
      return { subject: subject.trim(), body: body.trim() };
    });
}

function extractManifestVersion(tomlContent) {
  const match = MANIFEST_VERSION_RE.exec(tomlContent);
  if (!match) {
    throw new Error('Could not read version field from herdr-plugin.toml');
  }
  const { major, minor, patch } = parseSemver(match[2]);
  return `${major}.${minor}.${patch}`;
}

function writeGithubOutput(outputPath, entries) {
  if (!outputPath) {
    return;
  }
  const lines = Object.entries(entries)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  appendFileSync(outputPath, `${lines}\n`, 'utf8');
}

export function runBumpVersion(options = {}) {
  const {
    cwd = process.cwd(),
    bump = 'auto',
    dryRun = false,
    githubOutputPath = process.env.GITHUB_OUTPUT,
  } = options;

  if (!VALID_BUMPS.has(bump)) {
    throw new Error(`Invalid --bump value "${bump}". Expected one of: auto, patch, minor, major.`);
  }

  const headSubject = runGit(['log', '-1', '--format=%s'], cwd);
  if (isReleaseCommit(headSubject)) {
    writeGithubOutput(githubOutputPath, { skipped: 'true' });
    return {
      skipped: true,
      reason: 'release-commit',
      headSubject,
    };
  }

  const manifestPath = join(cwd, 'herdr-plugin.toml');
  const packageJsonPath = join(cwd, 'package.json');
  const manifestContent = readFileSync(manifestPath, 'utf8');
  const packageJsonContent = readFileSync(packageJsonPath, 'utf8');
  const currentManifestVersion = extractManifestVersion(manifestContent);

  const latestTag = getLatestTag(cwd);
  let previousVersion = currentManifestVersion;
  let resolvedBump = bump;
  let nextVersion;

  if (latestTag) {
    const parsedTag = parseSemver(latestTag);
    previousVersion = `${parsedTag.major}.${parsedTag.minor}.${parsedTag.patch}`;

    if (bump === 'auto') {
      const commits = getCommitsSinceTag(latestTag, cwd);
      resolvedBump = determineBump(commits);
    }
    nextVersion = bumpSemver(previousVersion, resolvedBump);
  } else if (bump === 'auto') {
    resolvedBump = 'none';
    nextVersion = currentManifestVersion;
  } else {
    nextVersion = bumpSemver(currentManifestVersion, bump);
  }

  const nextManifestContent = updateManifestVersion(manifestContent, nextVersion);
  const nextPackageJsonContent = updatePackageJsonVersion(packageJsonContent, nextVersion);
  const changed =
    nextManifestContent !== manifestContent || nextPackageJsonContent !== packageJsonContent;

  if (!dryRun) {
    if (nextManifestContent !== manifestContent) {
      writeFileSync(manifestPath, nextManifestContent, 'utf8');
    }
    if (nextPackageJsonContent !== packageJsonContent) {
      writeFileSync(packageJsonPath, nextPackageJsonContent, 'utf8');
    }

    const writtenManifestVersion = extractManifestVersion(readFileSync(manifestPath, 'utf8'));
    const writtenPackageVersion = JSON.parse(readFileSync(packageJsonPath, 'utf8')).version;
    if (writtenManifestVersion !== nextVersion || writtenPackageVersion !== nextVersion) {
      throw new Error(
        `Version mismatch after write: manifest=${writtenManifestVersion}, package.json=${writtenPackageVersion}, expected=${nextVersion}`,
      );
    }
  }

  const tag = `v${nextVersion}`;
  writeGithubOutput(githubOutputPath, {
    version: nextVersion,
    tag,
    skipped: 'false',
  });

  return {
    skipped: false,
    previousVersion,
    latestTag,
    bump: resolvedBump,
    version: nextVersion,
    tag,
    dryRun,
    changed,
  };
}

function parseCliArgs(argv) {
  let bump = 'auto';
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--bump') {
      const value = argv[i + 1];
      if (!value) {
        throw new Error('Missing value for --bump');
      }
      bump = value;
      i += 1;
    } else if (arg.startsWith('--bump=')) {
      bump = arg.slice('--bump='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { bump, dryRun };
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? import.meta.url.toLowerCase() === pathToFileURL(resolve(process.argv[1])).href.toLowerCase()
    : import.meta.url === pathToFileURL(resolve(process.argv[1])).href);

if (isDirectRun) {
  try {
    const { bump, dryRun } = parseCliArgs(process.argv.slice(2));
    const result = runBumpVersion({ bump, dryRun });
    if (result.skipped) {
      console.log(`Skipped version bump (${result.reason}): ${result.headSubject}`);
    } else {
      const mode = dryRun ? '[dry-run] ' : '';
      console.log(
        `${mode}version=${result.version} tag=${result.tag} bump=${result.bump} previous=${result.previousVersion} latestTag=${result.latestTag ?? 'none'} changed=${result.changed}`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
