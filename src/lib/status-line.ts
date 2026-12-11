/**
 * The interactive session's status line (model, context, effort, API key,
 * balance and rate limits) and the account details behind /status.
 */

import { execFileSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { apiRequest } from './api.js';
import type { ApiKeyRateLimits } from './account-api.js';
import type { ReasoningEffort } from './structured-output.js';

/** What the last chat response's headers said about limits and balance. */
export interface RateLimitSnapshot {
  limitRequests?: number;
  remainingRequests?: number;
  limitTokens?: number;
  remainingTokens?: number;
  balanceUsd?: number;
  balanceDiem?: number;
}

const HEADER_FIELDS: ReadonlyArray<[keyof RateLimitSnapshot, string]> = [
  ['limitRequests', 'x-ratelimit-limit-requests'],
  ['remainingRequests', 'x-ratelimit-remaining-requests'],
  ['limitTokens', 'x-ratelimit-limit-tokens'],
  ['remainingTokens', 'x-ratelimit-remaining-tokens'],
  ['balanceUsd', 'x-venice-balance-usd'],
  ['balanceDiem', 'x-venice-balance-diem'],
];

/** The limit and balance headers Venice sends with a response; absent or malformed ones are left out. */
export function parseRateLimitHeaders(headers: Pick<Headers, 'get'>): RateLimitSnapshot {
  const snapshot: RateLimitSnapshot = {};
  for (const [field, header] of HEADER_FIELDS) {
    const raw = headers.get(header);
    if (raw === null || raw.trim() === '') continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) snapshot[field] = value;
  }
  return snapshot;
}

/** 950, 12.3k, 1.2M */
export function formatTokens(count: number): string {
  if (count < 1000) return String(Math.round(count));
  if (count < 1_000_000) return `${trimZero((count / 1000).toFixed(count < 10_000 ? 1 : 0))}k`;
  return `${trimZero((count / 1_000_000).toFixed(1))}M`;
}

function trimZero(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value;
}

/** The last six characters of an API key, enough to tell keys apart without showing it. */
export function apiKeyHint(key: string | undefined): string | undefined {
  if (!key) return undefined;
  return key.length >= 12 ? `…${key.slice(-6)}` : '…';
}

export interface StatusInfo {
  model: string;
  contextTokens: number;
  /** The model's context window, when the catalog gave it. */
  contextLimit?: number;
  effort?: ReasoningEffort;
  /** false when the model has no reasoning effort: the bar says "effort n/a". Unknown counts as supported. */
  effortSupported?: boolean;
  /** The permission mode: ask, auto-edit or plan. */
  mode?: string;
  keyHint?: string;
  limits?: RateLimitSnapshot;
  /** The session folder's name. */
  folder?: string;
  branch?: string;
  /** Tracked files are modified. */
  dirty?: boolean;
  /** Seconds clock that picks the pet's frame; defaults to now. */
  tick?: number;
}

export function contextPercent(used: number, limit: number | undefined): number | undefined {
  if (!limit || limit <= 0) return undefined;
  return Math.min(100, Math.round((used / limit) * 100));
}

/** Percent of a rate-limit window already used, from what is left. */
export function usedPercent(remaining: number | undefined, limit: number | undefined): number | undefined {
  if (remaining === undefined || limit === undefined || limit <= 0) return undefined;
  return Math.max(0, Math.min(100, Math.round(((limit - remaining) / limit) * 100)));
}

function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff);
}

function isZeroWidth(code: number): boolean {
  return (code >= 0x300 && code <= 0x36f) || (code >= 0x200b && code <= 0x200f) || code === 0xfe0f;
}

/** Terminal columns `text` takes: colors are free, emoji and CJK take two. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of stripVTControlCharacters(text)) {
    const code = char.codePointAt(0)!;
    if (isZeroWidth(code)) continue;
    width += isWide(code) ? 2 : 1;
  }
  return width;
}

export type Tone = 'plain' | 'bold' | 'dim' | 'red' | 'yellow' | 'green' | 'cyan' | 'magenta';
export type Painter = Record<Exclude<Tone, 'plain'>, (text: string) => string>;

interface Part {
  text: string;
  tone: Tone;
  /** Text before the part; left out for the first part. */
  gap: string;
}

/** Drops parts from the end until the line fits `width`, then colors it. */
function fitLine(parts: Part[], width: number | undefined, paint: Painter): string {
  const kept = [...parts];
  const plain = () => kept.map((part, index) => `${index === 0 ? '' : part.gap}${part.text}`).join('');
  if (width !== undefined && width > 0) {
    while (kept.length > 1 && displayWidth(plain()) > width) kept.pop();
    if (displayWidth(plain()) > width) {
      // One part left and still too wide: cut its text.
      let cut = '';
      for (const char of plain()) {
        if (displayWidth(cut + char) > width - 1) break;
        cut += char;
      }
      return `${cut}…`;
    }
  }
  return kept.map((part, index) => {
    const gap = index === 0 ? '' : paint.dim(part.gap);
    return gap + (part.tone === 'plain' ? part.text : paint[part.tone](part.text));
  }).join('');
}

const frame = (tick: number, frames: readonly string[]) => frames[((tick % frames.length) + frames.length) % frames.length];

const STUNTS: readonly [Tone, readonly string[]][] = [
  ['cyan', ['ʕ-ᴥ-ʔ z', 'ʕ-ᴥ-ʔ zz', 'ʕ-ᴥ-ʔ zzz', 'ʕ-ᴥ-ʔ 💤']],
  ['cyan', ['ヽʕ•ᴥ•ʔ', 'ʕ•ᴥ•ʔﾉ', 'ヽʕ•ᴥ•ʔﾉ', 'ʕ•ᴥ•ʔ']],
  ['cyan', ['ʕ•ᴥ•ʔ', 'ʕ•ᴥ•ʔﾉ', 'ʕ•ᴥ•ʔノﾞ', 'ʕ•ᴥ•ʔﾉ']],
  ['cyan', ['ʕ•ᴥ•ʔ┳━┳', 'ʕ •ᴥ•ʔ┳━┳', 'ʕノ•ᴥ•ʔノ ︵┻━┻', '┬─┬ノʕ•ᴥ•ʔ']],
  ['cyan', ['ʕ•ᴥ•ʔ', 'ʕ•ᴥ•ʔ✿', 'ʕ◕ᴥ◕ʔ✿', 'ʕ•ᴥ•ʔ❀']],
  ['cyan', ['ʕ•ᴥ•ʔ☕', 'ʕ-ᴥ-ʔ☕', 'ʕ•ᴥ•ʔ♨', 'ʕ◕ᴥ◕ʔ☕']],
  ['magenta', ['ʕ•ᴥ•ʔ✦', 'ʕ•ᴥ•ʔ✧', 'ʕ◕ᴥ◕ʔ✨', 'ʕ•ᴥ•ʔ✦']],
  ['cyan', ['ʕっ•ᴥ•ʔっ', 'ʕっ◕ᴥ◕ʔっ', 'ʕっ•ᴥ•ʔっ♡', 'ʕ•ᴥ•ʔ']],
  ['cyan', ['ʕ•ᴥ•ʔ', ' ʕ•ᴥ•ʔ', '  ʕ•ᴥ• ʔ?', ' ʕ◕ᴥ◕ʔ']],
];

/**
 * The bear from avenoxstatusline: its mood shows context pressure and effort,
 * and it plays a short stunt every ten seconds when nothing is wrong.
 */
export function petFor(contextUsed: number | undefined, effort: ReasoningEffort | undefined, tick: number): { pet: string; tone: Tone } {
  const ctx = contextUsed ?? 0;
  if (ctx >= 90) return { tone: 'red', pet: frame(tick, ['ʕ⊙ᴥ⊙ʔ‼', 'ʕ☉ᴥ☉ʔ‼', 'ʕノ⊙ᴥ⊙ʔノ‼', 'ʕ⊙▱⊙ʔ‼']) };
  if (ctx >= 75) return { tone: 'yellow', pet: frame(tick, ['ʕ•﹏•ʔ💦', 'ʕ°﹏°ʔ💦', 'ʕ-﹏-ʔ💦', 'ʕ•﹏•ʔ']) };
  const phase = tick % 10;
  if (phase < 4) {
    const [tone, frames] = STUNTS[Math.floor(tick / 10) % STUNTS.length];
    return { tone, pet: frame(phase, frames) };
  }
  if (effort === 'xhigh' || effort === 'max') return { tone: 'yellow', pet: frame(tick, ['ʕ•ᴥ•ʔ⚡', 'ʕ◣_◢ʔ⚡', 'ʕ•ᴥ•ʔ⚡', 'ʕ-ᴥ-ʔ⚡']) };
  if (ctx >= 50) return { tone: 'cyan', pet: frame(tick, ['ʕ◔ᴥ◔ʔ', 'ʕ◔ᴥ◔ʔ', 'ʕ-ᴥ-ʔ', 'ʕ◑ᴥ◑ʔ', 'ʕ◔ᴥ◔ʔ', 'ʕ◔ᴥ◔ʔﾞ']) };
  return { tone: 'cyan', pet: frame(tick, ['ʕ•ᴥ•ʔ', 'ʕ•ᴥ•ʔ', 'ʕ-ᴥ-ʔ', 'ʕ◕ᴥ◕ʔ', 'ʕ•ᴥ•ʔ', 'ʕ •ᴥ• ʔ', 'ʕ•ᴥ•ʔ', 'ʕᴥ•ʔ']) };
}

/**
 * An 8-cell bar such as ▓▓▓▒░░░░ for 40%: full cells, then a half-filled one
 * for the rest, so any use above zero shows.
 */
export function contextBar(percent: number, cells = 8): string {
  const exact = Math.max(0, Math.min(cells, (percent * cells) / 100));
  const filled = Math.floor(exact);
  const partial = filled < cells && exact > filled ? 1 : 0;
  return '▓'.repeat(filled) + '▒'.repeat(partial) + '░'.repeat(cells - filled - partial);
}

/** The permission mode in its own colour, and the key that changes it. */
function modeParts(mode: string): Part[] {
  const hint: Part = { text: '(shift+tab)', tone: 'dim', gap: ' ' };
  if (mode === 'auto-edit') return [{ text: '⏵⏵ auto-edit', tone: 'yellow', gap: ' · ' }, hint];
  if (mode === 'plan') return [{ text: '⏸ plan', tone: 'magenta', gap: ' · ' }, hint];
  return [{ text: `⏵ ${mode}`, tone: 'green', gap: ' · ' }, hint];
}

function contextTone(percent: number): Tone {
  return percent >= 80 ? 'red' : percent >= 50 ? 'yellow' : 'green';
}

/**
 * The two-line status bar under the prompt, after avenoxstatusline:
 *
 *   ʕ•ᴥ•ʔ  kimi-k3 · high   req 2% · DIEM 4.50
 *   ▓▓░░░░░░ 21% 54k  ⎇ main*  ● junko  ⌂ …a1b2c3
 *
 * Parts that do not fit `width` are dropped from the end of each line.
 */
export function formatStatusBar(info: StatusInfo, width: number | undefined, paint: Painter): [string, string] {
  const percent = contextPercent(info.contextTokens, info.contextLimit);
  const effort = info.effortSupported === false ? undefined : info.effort;
  const { pet, tone } = petFor(percent, effort, info.tick ?? Math.floor(Date.now() / 1000));
  const limits = info.limits ?? {};

  const first: Part[] = [
    { text: pet, tone, gap: '' },
    { text: info.model, tone: 'bold', gap: '  ' },
    info.effortSupported === false
      ? { text: 'effort n/a', tone: 'dim', gap: ' · ' }
      : { text: effort ?? 'default effort', tone: effort ? 'plain' : 'dim', gap: ' · ' },
  ];
  if (info.mode) first.push(...modeParts(info.mode));
  const right: Part[] = [];
  const requests = usedPercent(limits.remainingRequests, limits.limitRequests);
  if (requests !== undefined) right.push({ text: `req ${requests}%`, tone: requests >= 80 ? 'red' : 'plain', gap: ' · ' });
  const tokens = usedPercent(limits.remainingTokens, limits.limitTokens);
  if (tokens !== undefined) right.push({ text: `tok ${tokens}%`, tone: tokens >= 80 ? 'red' : 'plain', gap: ' · ' });
  if (limits.balanceDiem !== undefined) right.push({ text: `DIEM ${limits.balanceDiem.toFixed(2)}`, tone: 'plain', gap: ' · ' });
  if (limits.balanceUsd !== undefined) right.push({ text: `$${limits.balanceUsd.toFixed(2)}`, tone: 'plain', gap: ' · ' });
  if (right.length > 0) right[0] = { ...right[0], gap: '   ' };

  const second: Part[] = percent !== undefined
    ? [
        { text: contextBar(percent), tone: contextTone(percent), gap: '' },
        { text: `${percent}%`, tone: contextTone(percent), gap: ' ' },
        { text: formatTokens(info.contextTokens), tone: 'dim', gap: ' ' },
      ]
    : [{ text: `ctx ${formatTokens(info.contextTokens)}`, tone: 'plain', gap: '' }];
  if (info.branch) {
    const branch = info.branch.length > 24 ? `${info.branch.slice(0, 23)}…` : info.branch;
    second.push({ text: `⎇ ${branch}${info.dirty ? '*' : ''}`, tone: info.dirty ? 'yellow' : 'plain', gap: '  ' });
  }
  if (info.folder) second.push({ text: `● ${info.folder}`, tone: 'green', gap: '  ' });
  if (info.keyHint) second.push({ text: `⌂ ${info.keyHint}`, tone: 'plain', gap: '  ' });

  return [fitLine([...first, ...right], width, paint), fitLine(second, width, paint)];
}

/** The folder's git branch and whether tracked files changed; empty outside a repository. Never throws. */
export function readGitInfo(dir: string): { branch?: string; dirty?: boolean } {
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 1000,
  }).trim();
  let branch: string;
  try {
    branch = git('symbolic-ref', '--short', 'HEAD');
  } catch {
    try {
      branch = git('rev-parse', '--short', 'HEAD');
    } catch {
      return {};
    }
  }
  let dirty = false;
  try {
    dirty = git('status', '--porcelain', '--untracked-files=no').length > 0;
  } catch {
    // Without commits there is nothing tracked to compare.
  }
  return branch ? { branch, dirty } : {};
}

/** The rate limits that apply to `model`, such as ["50 RPM", "1M TPM"]; the account-wide ones when it has none of its own. */
export function limitsForModel(rateLimits: ApiKeyRateLimits['rateLimits'] | undefined, model: string): string[] {
  if (!Array.isArray(rateLimits)) return [];
  const entry = rateLimits.find((item) => item.apiModelId === model) ??
    rateLimits.find((item) => item.apiModelId === undefined);
  if (!entry || !Array.isArray(entry.rateLimits)) return [];
  return entry.rateLimits
    .filter((limit) => Number.isFinite(limit.amount) && typeof limit.type === 'string')
    .map((limit) => `${formatTokens(limit.amount)} ${limit.type}`);
}

/** The key's tier, balances and limits, fetched without a spinner so it can run behind the prompt. */
export async function fetchAccountLimits(): Promise<ApiKeyRateLimits> {
  const response = await apiRequest<{ data: ApiKeyRateLimits }>('/api_keys/rate_limits', { showSpinner: false });
  if (!response || typeof response.data !== 'object' || response.data === null) {
    throw new Error('Venice returned no rate limit details.');
  }
  return response.data;
}

/** Balances from the account details, in the shape the status line uses. */
export function balancesOf(account: ApiKeyRateLimits | undefined): RateLimitSnapshot {
  const snapshot: RateLimitSnapshot = {};
  const diem = account?.balances?.DIEM;
  const usd = account?.balances?.USD;
  if (typeof diem === 'number' && Number.isFinite(diem)) snapshot.balanceDiem = diem;
  if (typeof usd === 'number' && Number.isFinite(usd)) snapshot.balanceUsd = usd;
  return snapshot;
}
