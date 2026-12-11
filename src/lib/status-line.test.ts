import assert from 'node:assert/strict';
import test from 'node:test';
import {
  apiKeyHint,
  balancesOf,
  contextPercent,
  formatStatusLine,
  formatTokens,
  limitsForModel,
  parseRateLimitHeaders,
} from './status-line.js';
import type { ApiKeyRateLimits } from './account-api.js';

test('formatTokens keeps numbers short', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(1000), '1k');
  assert.equal(formatTokens(1234), '1.2k');
  assert.equal(formatTokens(12_345), '12k');
  assert.equal(formatTokens(256_000), '256k');
  assert.equal(formatTokens(1_000_000), '1M');
  assert.equal(formatTokens(1_250_000), '1.3M');
});

test('parseRateLimitHeaders reads the limit and balance headers and ignores bad values', () => {
  const headers = new Headers({
    'x-ratelimit-limit-requests': '100',
    'x-ratelimit-remaining-requests': '98',
    'x-ratelimit-limit-tokens': '1000000',
    'x-ratelimit-remaining-tokens': 'lots',
    'x-venice-balance-diem': '4.2109',
    'x-venice-balance-usd': '-1',
  });
  assert.deepEqual(parseRateLimitHeaders(headers), {
    limitRequests: 100,
    remainingRequests: 98,
    limitTokens: 1_000_000,
    balanceDiem: 4.2109,
  });
  assert.deepEqual(parseRateLimitHeaders(new Headers()), {});
});

test('apiKeyHint shows only the end of the key', () => {
  assert.equal(apiKeyHint('vk_abcdefghijkl123456'), '…123456');
  assert.equal(apiKeyHint('short'), '…');
  assert.equal(apiKeyHint(undefined), undefined);
});

test('contextPercent is capped and needs a known window', () => {
  assert.equal(contextPercent(12_800, 128_000), 10);
  assert.equal(contextPercent(500_000, 128_000), 100);
  assert.equal(contextPercent(10, undefined), undefined);
});

test('the status line shows model, context, effort, limits, balance and key', () => {
  const line = formatStatusLine({
    model: 'kimi-k3',
    contextTokens: 12_800,
    contextLimit: 256_000,
    effort: 'high',
    keyHint: '…a1b2c3',
    limits: { remainingRequests: 98, limitRequests: 100, balanceDiem: 4.2109, balanceUsd: 12.5 },
  });
  assert.equal(line, 'kimi-k3 · ctx 13k/256k (5%) · effort high · req 98/100 · DIEM 4.21 · $12.50 · key …a1b2c3');
});

test('the status line works before anything is known', () => {
  assert.equal(formatStatusLine({ model: 'm', contextTokens: 40 }), 'm · ctx 40 · effort default');
});

test('a narrow terminal drops the least important parts first', () => {
  const info = {
    model: 'kimi-k3',
    contextTokens: 1000,
    contextLimit: 128_000,
    keyHint: '…a1b2c3',
    limits: { balanceDiem: 1 },
  };
  assert.equal(formatStatusLine(info, 45), 'kimi-k3 · ctx 1k/128k (1%) · effort default');
  assert.equal(formatStatusLine(info, 30), 'kimi-k3 · ctx 1k/128k (1%)');
  assert.equal(formatStatusLine({ model: 'a-very-long-model-name', contextTokens: 1 }, 10), 'a-very-lo…');
});

const rateLimits: ApiKeyRateLimits['rateLimits'] = [
  { rateLimits: [{ amount: 20, type: 'RPM' }] },
  { apiModelId: 'kimi-k3', rateLimits: [{ amount: 50, type: 'RPM' }, { amount: 1_000_000, type: 'TPM' }] },
];

test('limitsForModel prefers the model limits and falls back to the account-wide ones', () => {
  assert.deepEqual(limitsForModel(rateLimits, 'kimi-k3'), ['50 RPM', '1M TPM']);
  assert.deepEqual(limitsForModel(rateLimits, 'other'), ['20 RPM']);
  assert.deepEqual(limitsForModel(undefined, 'kimi-k3'), []);
});

test('balancesOf keeps only real numbers', () => {
  const account = { balances: { DIEM: 3.5, USD: null } } as unknown as ApiKeyRateLimits;
  assert.deepEqual(balancesOf(account), { balanceDiem: 3.5 });
  assert.deepEqual(balancesOf(undefined), {});
});
