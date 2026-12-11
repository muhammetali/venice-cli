/**
 * The fork's own version, worked out from its commit history: every
 * conventional commit since the fork started bumps it, so it never needs a
 * manual bump and every machine computes the same number.
 *
 *   feat: ...                            → minor
 *   fix: / perf: / revert: ...           → patch
 *   feat!: ... or "BREAKING CHANGE:" body → major
 *   chore, docs, style, refactor, test, build, ci, merges → no change
 *
 * `npm run build` writes the result to dist/fork-version.js (see
 * scripts/fork-version.mjs); `venice-mali --version` and `--update` read it.
 */

import { fileURLToPath, pathToFileURL } from 'node:url';
import * as path from 'node:path';

/** The upstream commit the fork started from. */
export const FORK_BASE_COMMIT = '260495bbdba60ae722a5003686a996a520202f67';
/** The version the fork had at FORK_BASE_COMMIT. */
export const FORK_START_VERSION = '1.0.0';

export type Bump = 'major' | 'minor' | 'patch' | 'none';

export interface CommitMessage {
  subject: string;
  body?: string;
}

const HEADER = /^([a-z]+)(\([^)]*\))?(!)?:\s/i;

/** What one commit does to the version, from its conventional-commit header and body. */
export function bumpOf(commit: CommitMessage): Bump {
  const header = HEADER.exec(commit.subject.trim());
  if (/^BREAKING[ -]CHANGE:/m.test(commit.body ?? '') || header?.[3] === '!') return 'major';
  if (!header) return 'none';
  switch (header[1].toLowerCase()) {
    case 'feat':
      return 'minor';
    case 'fix':
    case 'perf':
    case 'revert':
      return 'patch';
    default:
      return 'none';
  }
}

export function parseVersion(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) throw new Error(`Not a version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function applyBump(version: string, bump: Bump): string {
  const [major, minor, patch] = parseVersion(version);
  switch (bump) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    default:
      return version;
  }
}

export interface ComputedVersion {
  version: string;
  counts: Record<Exclude<Bump, 'none'>, number>;
}

/** The version after `commits`, oldest first. */
export function computeForkVersion(commits: readonly CommitMessage[], start = FORK_START_VERSION): ComputedVersion {
  const counts = { major: 0, minor: 0, patch: 0 };
  let version = start;
  for (const commit of commits) {
    const bump = bumpOf(commit);
    if (bump === 'none') continue;
    counts[bump]++;
    version = applyBump(version, bump);
  }
  return { version, counts };
}

/** The biggest change between two versions, for "1.3.0 → 1.4.0 (minor)". */
export function bumpBetween(before: string, after: string): Bump {
  const [a, b] = [parseVersion(before), parseVersion(after)];
  if (b[0] !== a[0]) return 'major';
  if (b[1] !== a[1]) return 'minor';
  if (b[2] !== a[2]) return 'patch';
  return 'none';
}

/**
 * Commits in the format `git log --format=%s%x1f%b%x1e` prints: subject and
 * body split by a unit separator, commits by a record separator.
 */
export function parseGitLog(output: string): CommitMessage[] {
  return output
    .split('\x1e')
    .map((record) => record.replace(/^\s+/, ''))
    .filter((record) => record.length > 0)
    .map((record) => {
      const [subject = '', body = ''] = record.split('\x1f');
      return { subject: subject.trim(), body: body.trim() };
    });
}

export interface ForkVersionInfo {
  version: string;
  /** The upstream package version the fork is based on. */
  upstream: string;
  commit: string;
  branch: string;
  /** Date of the commit, YYYY-MM-DD. */
  date: string;
  /** The build had uncommitted changes. */
  dirty: boolean;
}

export function isForkVersionInfo(value: unknown): value is ForkVersionInfo {
  if (typeof value !== 'object' || value === null) return false;
  const info = value as Record<string, unknown>;
  return typeof info.version === 'string' && /^\d+\.\d+\.\d+$/.test(info.version) &&
    typeof info.upstream === 'string' && typeof info.commit === 'string' &&
    typeof info.branch === 'string' && typeof info.date === 'string' && typeof info.dirty === 'boolean';
}

/** `venice-mali 1.4.0 (b86d6f4, feat/interactive-session, 2026-12-11) · veniceai-cli 2.1.0` */
export function formatForkVersion(info: ForkVersionInfo, command: string): string {
  const details = [info.commit, info.branch, info.date].filter(Boolean).join(', ');
  return `${command} ${info.version}${info.dirty ? '+local' : ''} (${details}) · veniceai-cli ${info.upstream}`;
}

/** dist/fork-version.js, next to this module's folder. */
export function forkVersionFile(moduleUrl: string = import.meta.url): string {
  return path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', 'fork-version.js');
}

/**
 * The version written by the last build, or undefined when there is none
 * (a build outside git, or an npm install). Read fresh on every call, so
 * --update sees the version its own build just wrote.
 */
let reads = 0;

export async function readForkVersion(file: string = forkVersionFile()): Promise<ForkVersionInfo | undefined> {
  try {
    // A new URL each time: import() caches modules by URL, even within one millisecond.
    const module = await import(`${pathToFileURL(file).href}?read=${Date.now()}-${++reads}`) as { default?: unknown };
    return isForkVersionInfo(module.default) ? module.default : undefined;
  } catch {
    return undefined;
  }
}
