import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  apiKeyHint,
  balancesOf,
  contextBar,
  contextPercent,
  displayWidth,
  formatStatusBar,
  formatTokens,
  limitsForModel,
  parseRateLimitHeaders,
  petFor,
  readGitInfo,
  usedPercent,
  type Painter,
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

const plainPaint: Painter = {
  bold: (s) => s, dim: (s) => s, red: (s) => s, yellow: (s) => s, green: (s) => s, cyan: (s) => s, magenta: (s) => s,
};
const tagPaint: Painter = {
  bold: (s) => `<b>${s}</b>`, dim: (s) => `<d>${s}</d>`, red: (s) => `<r>${s}</r>`, yellow: (s) => `<y>${s}</y>`,
  green: (s) => `<g>${s}</g>`, cyan: (s) => `<c>${s}</c>`, magenta: (s) => `<m>${s}</m>`,
};
// A tick in the calm part of the ten-second cycle, so the pet shows its mood.
const CALM = 15;

test('the status bar has the pet, model, effort and limits, then the context bar, branch, folder and key', () => {
  const [first, second] = formatStatusBar({
    model: 'kimi-k3',
    contextTokens: 54_000,
    contextLimit: 256_000,
    effort: 'high',
    keyHint: '…a1b2c3',
    limits: { remainingRequests: 49, limitRequests: 50, balanceDiem: 4.5, balanceUsd: 1.2 },
    folder: 'junko',
    branch: 'main',
    dirty: true,
    tick: CALM,
  }, undefined, plainPaint);
  assert.equal(first, `${petFor(21, 'high', CALM).pet}  kimi-k3 · high   req 2% · DIEM 4.50 · $1.20`);
  assert.equal(second, '▓▒░░░░░░ 21% 54k  ⎇ main*  ● junko  ⌂ …a1b2c3');
});

test('the context bar turns yellow at half and red at 80%', () => {
  const at = (percent: number) => formatStatusBar({ model: 'm', contextTokens: percent * 1000, contextLimit: 100_000, tick: CALM }, undefined, tagPaint)[1];
  assert.match(at(10), /^<g>▒░░░░░░░<\/g>/);
  assert.match(at(60), /^<y>▓▓▓▓▒░░░<\/y>/);
  assert.match(at(85), /^<r>▓▓▓▓▓▓▒░<\/r>/);
});

test('without a known context window the bar shows the token count', () => {
  const [first, second] = formatStatusBar({ model: 'm', contextTokens: 1500, tick: CALM }, undefined, plainPaint);
  assert.match(first, / m · default effort$/);
  assert.equal(second, 'ctx 1.5k');
});

test('a narrow terminal drops the status bar parts from the end and never overflows', () => {
  const info = {
    model: 'kimi-k3',
    contextTokens: 1000,
    contextLimit: 128_000,
    keyHint: '…a1b2c3',
    folder: 'a-project',
    branch: 'main',
    limits: { balanceDiem: 1 },
    tick: CALM,
  };
  for (const width of [80, 40, 25, 12, 5]) {
    for (const line of formatStatusBar(info, width, tagPaint)) {
      assert.ok(displayWidth(line.replace(/<\/?[a-z]>/g, '')) <= width, `${width}: ${line}`);
    }
  }
  const [, second] = formatStatusBar(info, 30, plainPaint);
  assert.equal(second, '▒░░░░░░░ 1% 1k  ⎇ main');
});

test('the pet panics near a full context, sweats past 75% and locks in at high effort', () => {
  assert.equal(petFor(95, undefined, CALM).tone, 'red');
  assert.equal(petFor(80, undefined, CALM).tone, 'yellow');
  assert.match(petFor(10, 'max', CALM).pet, /⚡/);
  assert.equal(petFor(10, undefined, CALM).tone, 'cyan');
  // Its stunts take the first four seconds of every ten.
  assert.notEqual(petFor(10, undefined, 0).pet, petFor(10, undefined, 1).pet);
});

test('contextBar fills eight cells', () => {
  assert.equal(contextBar(0), '░░░░░░░░');
  assert.equal(contextBar(1), '▒░░░░░░░', 'any use shows');
  assert.equal(contextBar(12), '▒░░░░░░░');
  assert.equal(contextBar(21), '▓▒░░░░░░');
  assert.equal(contextBar(50), '▓▓▓▓░░░░');
  assert.equal(contextBar(99), '▓▓▓▓▓▓▓▒');
  assert.equal(contextBar(100), '▓▓▓▓▓▓▓▓');
  assert.equal(contextBar(250), '▓▓▓▓▓▓▓▓');
});

test('usedPercent turns what is left of a window into what is used', () => {
  assert.equal(usedPercent(49, 50), 2);
  assert.equal(usedPercent(0, 50), 100);
  assert.equal(usedPercent(undefined, 50), undefined);
  assert.equal(usedPercent(10, 0), undefined);
});

test('displayWidth ignores colors and counts emoji and CJK as two columns', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('\x1b[31mabc\x1b[0m'), 3);
  assert.equal(displayWidth('ʕ•ᴥ•ʔ💦'), 7);
  assert.equal(displayWidth('漢字'), 4);
});

test('readGitInfo reads the branch and modified tracked files, and is empty outside a repository', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-git-'));
  try {
    assert.deepEqual(readGitInfo(dir), {});
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
    git('init', '-q', '-b', 'trunk');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');
    assert.deepEqual(readGitInfo(dir), { branch: 'trunk', dirty: false });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two');
    assert.deepEqual(readGitInfo(dir), { branch: 'trunk', dirty: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('the status bar shows the permission mode after the effort', () => {
  const bar = (mode: string) => formatStatusBar({ model: 'm', contextTokens: 0, effort: 'high', mode, tick: CALM }, undefined, plainPaint)[0];
  assert.match(bar('ask'), / · high · ⏵ ask \(shift\+tab\)$/);
  assert.match(bar('auto-edit'), / · high · ⏵⏵ auto-edit \(shift\+tab\)$/);
  assert.match(bar('plan'), / · high · ⏸ plan \(shift\+tab\)$/);
  const tagged = (mode: string) => formatStatusBar({ model: 'm', contextTokens: 0, mode, tick: CALM }, undefined, tagPaint)[0];
  assert.match(tagged('auto-edit'), /<y>⏵⏵ auto-edit<\/y>/);
  assert.match(tagged('ask'), /<g>⏵ ask<\/g>/);
  assert.match(tagged('plan'), /<m>⏸ plan<\/m>/);
});

test('a model without reasoning effort shows "effort n/a", and the pet ignores the effort', () => {
  const [first] = formatStatusBar({ model: 'm', contextTokens: 0, effort: 'max', effortSupported: false, tick: 5 }, undefined, plainPaint);
  assert.match(first, /  m · effort n\/a$/);
  assert.ok(!first.includes('⚡'), 'no max-effort pet for an effort that is not sent');
  const [unknown] = formatStatusBar({ model: 'm', contextTokens: 0, effort: 'high', tick: CALM }, undefined, plainPaint);
  assert.match(unknown, / · high$/, 'unknown support shows the level');
});
