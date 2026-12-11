/**
 * The interactive session's status line (model, context, effort, API key,
 * balance and rate limits) and the account details behind /status.
 */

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
  keyHint?: string;
  limits?: RateLimitSnapshot;
}

export function contextPercent(used: number, limit: number | undefined): number | undefined {
  if (!limit || limit <= 0) return undefined;
  return Math.min(100, Math.round((used / limit) * 100));
}

/**
 * One line such as
 * `kimi-k3 · ctx 12.3k/256k (5%) · effort high · key …a1b2c3 · DIEM 4.21 · req 98/100`.
 * When `width` is given, the least important parts are dropped until it fits.
 */
export function formatStatusLine(info: StatusInfo, width?: number): string {
  const percent = contextPercent(info.contextTokens, info.contextLimit);
  const context = info.contextLimit
    ? `ctx ${formatTokens(info.contextTokens)}/${formatTokens(info.contextLimit)} (${percent}%)`
    : `ctx ${formatTokens(info.contextTokens)}`;

  // Most important first; dropped from the end when the terminal is narrow.
  const parts: string[] = [info.model, context, `effort ${info.effort ?? 'default'}`];
  const limits = info.limits ?? {};
  if (limits.remainingRequests !== undefined && limits.limitRequests !== undefined) {
    parts.push(`req ${limits.remainingRequests}/${limits.limitRequests}`);
  }
  if (limits.balanceDiem !== undefined) parts.push(`DIEM ${limits.balanceDiem.toFixed(2)}`);
  if (limits.balanceUsd !== undefined) parts.push(`$${limits.balanceUsd.toFixed(2)}`);
  if (limits.remainingTokens !== undefined && limits.limitTokens !== undefined) {
    parts.push(`tok ${formatTokens(limits.remainingTokens)}/${formatTokens(limits.limitTokens)}`);
  }
  if (info.keyHint) parts.push(`key ${info.keyHint}`);

  let line = parts.join(' · ');
  if (width === undefined || width <= 0) return line;
  while (line.length > width && parts.length > 1) {
    parts.pop();
    line = parts.join(' · ');
  }
  return line.length > width ? `${line.slice(0, Math.max(0, width - 1))}…` : line;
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
