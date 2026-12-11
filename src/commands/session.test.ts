import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  argvWithDefaultCommand,
  collectMentions,
  describeEffort,
  effortSupport,
  formatMenu,
  formatSessionList,
  lastReplyPreview,
  modeHint,
  parseEffort,
  parseSettingChange,
  parseSlashCommand,
  relativeTime,
  SESSION_HELP,
} from './session.js';
import { COMPACT_ACKNOWLEDGEMENT, COMPACT_SUMMARY_PREFIX } from '../lib/agent.js';
import type { SessionRecord } from '../lib/session-store.js';

test('bare venice on a terminal opens the session; scripts keep the old behaviour', () => {
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice'], true), ['node', 'venice', 'session']);
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice'], false), ['node', 'venice']);
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice', 'chat', 'hi'], true), ['node', 'venice', 'chat', 'hi']);
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice', '--help'], true), ['node', 'venice', '--help']);
});

test('parseSlashCommand recognises commands and their aliases', () => {
  assert.deepEqual(parseSlashCommand('/help'), { kind: 'help' });
  assert.deepEqual(parseSlashCommand('/?'), { kind: 'help' });
  assert.deepEqual(parseSlashCommand('/new'), { kind: 'new' });
  assert.deepEqual(parseSlashCommand('  /clear  '), { kind: 'new' });
  assert.deepEqual(parseSlashCommand('/model'), { kind: 'model', id: undefined });
  assert.deepEqual(parseSlashCommand('/model kimi-k3'), { kind: 'model', id: 'kimi-k3' });
  assert.deepEqual(parseSlashCommand('/USAGE'), { kind: 'usage' });
  assert.deepEqual(parseSlashCommand('/quit'), { kind: 'exit' });
  assert.deepEqual(parseSlashCommand('/frobnicate x'), { kind: 'unknown', name: 'frobnicate' });
});

test('parseSlashCommand treats ordinary text and // as a message', () => {
  assert.equal(parseSlashCommand('hello /help'), undefined);
  assert.equal(parseSlashCommand('//comment'), undefined);
  assert.equal(parseSlashCommand('what is 1/2?'), undefined);
});

const cwd = path.join(os.tmpdir(), 'project');
const existing = new Set(
  ['report.pdf', 'photo.JPG', 'src/app.ts', '.env', 'voice.mp3', 'clip.mov'].map((f) => path.join(cwd, f))
    .concat(path.join(os.homedir(), 'Downloads', 'a.png'))
);
const exists = (file: string) => existing.has(file);

test('collectMentions attaches existing files by kind', () => {
  const { attachments, skipped } = collectMentions(
    '@report.pdf compare with @photo.JPG and @src/app.ts, @voice.mp3 @clip.mov',
    cwd,
    exists
  );
  assert.deepEqual(attachments.files, [path.join(cwd, 'report.pdf'), path.join(cwd, 'src/app.ts')]);
  assert.deepEqual(attachments.images, [path.join(cwd, 'photo.JPG')]);
  assert.deepEqual(attachments.audio, [path.join(cwd, 'voice.mp3')]);
  assert.deepEqual(attachments.videos, [path.join(cwd, 'clip.mov')]);
  assert.deepEqual(skipped, []);
});

test('collectMentions leaves e-mail addresses, missing files and duplicates alone', () => {
  const { attachments } = collectMentions('mail me@report.pdf about @missing.pdf, @report.pdf and @report.pdf.', cwd, exists);
  assert.deepEqual(attachments.files, [path.join(cwd, 'report.pdf')]);
});

test('collectMentions expands ~ and never attaches secrets', () => {
  const { attachments, skipped } = collectMentions('look at @~/Downloads/a.png and @.env', cwd, exists);
  assert.deepEqual(attachments.images, [path.join(os.homedir(), 'Downloads', 'a.png')]);
  assert.deepEqual(attachments.files, []);
  assert.deepEqual(skipped, ['.env']);
});

test('session options alone open the session too', () => {
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice', '--continue'], true), ['node', 'venice', 'session', '--continue']);
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice', '-c'], false), ['node', 'venice', 'session', '-c']);
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice', '--resume', 'abcd'], true), ['node', 'venice', 'session', '--resume', 'abcd']);
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice', '--model=kimi-k3'], true), ['node', 'venice', 'session', '--model=kimi-k3']);
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice', '--version'], true), ['node', 'venice', '--version']);
  assert.deepEqual(argvWithDefaultCommand(['node', 'venice', 'session', '-c'], true), ['node', 'venice', 'session', '-c']);
});

test('parseSlashCommand recognises the session management commands', () => {
  assert.deepEqual(parseSlashCommand('/resume'), { kind: 'resume', target: undefined });
  assert.deepEqual(parseSlashCommand('/resume 2'), { kind: 'resume', target: '2' });
  assert.deepEqual(parseSlashCommand('/continue ab12cd'), { kind: 'resume', target: 'ab12cd' });
  assert.deepEqual(parseSlashCommand('/compact'), { kind: 'compact', focus: undefined });
  assert.deepEqual(parseSlashCommand('/compact  keep the API decisions '), { kind: 'compact', focus: 'keep the API decisions' });
  assert.deepEqual(parseSlashCommand('/effort'), { kind: 'effort', level: undefined });
  assert.deepEqual(parseSlashCommand('/effort HIGH'), { kind: 'effort', level: 'high' });
  assert.deepEqual(parseSlashCommand('/status'), { kind: 'status' });
  assert.deepEqual(parseSlashCommand('/settings'), { kind: 'settings', key: undefined, value: undefined });
  assert.deepEqual(parseSlashCommand('/settings statusline off'), { kind: 'settings', key: 'statusline', value: 'off' });
  assert.deepEqual(parseSlashCommand('/config model kimi-k3'), { kind: 'settings', key: 'model', value: 'kimi-k3' });
});

test('parseEffort accepts the levels and default, and rejects the rest', () => {
  assert.equal(parseEffort('high'), 'high');
  assert.equal(parseEffort(' Max '), 'max');
  assert.equal(parseEffort('default'), undefined);
  assert.equal(parseEffort('off'), undefined);
  assert.throws(() => parseEffort('extreme'), /Unknown effort "extreme"/);
});

test('parseSettingChange validates the key and the value', () => {
  assert.deepEqual(parseSettingChange('model', ' kimi-k3 '), { key: 'model', value: 'kimi-k3' });
  assert.deepEqual(parseSettingChange('effort', 'low'), { key: 'effort', value: 'low' });
  assert.deepEqual(parseSettingChange('effort', 'default'), { key: 'effort', value: undefined });
  assert.deepEqual(parseSettingChange('statusline', 'off'), { key: 'statusline', value: false });
  assert.deepEqual(parseSettingChange('autosave', 'ON'), { key: 'autosave', value: true });
  assert.throws(() => parseSettingChange('autosave', 'maybe'), /on or off/);
  assert.throws(() => parseSettingChange('theme', 'dark'), /Unknown setting "theme"/);
  assert.throws(() => parseSettingChange('model', undefined), /Give a value/);
});

const NOW = Date.parse('2026-12-11T12:00:00.000Z');

test('relativeTime says how long ago a session was used', () => {
  assert.equal(relativeTime('2026-12-11T11:59:40.000Z', NOW), 'just now');
  assert.equal(relativeTime('2026-12-11T11:55:00.000Z', NOW), '5m ago');
  assert.equal(relativeTime('2026-12-11T09:00:00.000Z', NOW), '3h ago');
  assert.equal(relativeTime('2026-12-09T12:00:00.000Z', NOW), '2d ago');
  assert.equal(relativeTime('2026-11-01T12:00:00.000Z', NOW), '2026-11-01');
  assert.equal(relativeTime('garbage', NOW), 'unknown time');
});

function savedSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: '1234abcd-0000-4000-8000-000000000000',
    root: '/work',
    model: 'm',
    title: 'fix the bug',
    createdAt: '2026-12-11T10:00:00.000Z',
    updatedAt: '2026-12-11T11:00:00.000Z',
    messages: [
      { role: 'user', content: 'fix the bug' },
      { role: 'assistant', content: 'line 1\nline 2\nline 3\nline 4\nline 5' },
      { role: 'user', content: 'thanks' },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0 },
    ...overrides,
  };
}

test('formatSessionList numbers the sessions with their age, size and short id', () => {
  assert.deepEqual(formatSessionList([savedSession(), savedSession({ title: 'other', messages: [{ role: 'user', content: 'x' }] })], NOW), [
    ' 1. fix the bug  (1h ago, 2 messages, 1234abcd)',
    ' 2. other  (1h ago, 1 message, 1234abcd)',
  ]);
});

test('lastReplyPreview shows the start of the last reply', () => {
  assert.equal(lastReplyPreview(savedSession()), 'line 1\nline 2\nline 3\nline 4\n...');
  assert.equal(lastReplyPreview(savedSession({ messages: [{ role: 'user', content: 'q' }] })), undefined);
});

test('the help lists every command', () => {
  for (const name of ['/resume', '/compact', '/model', '/effort', '/status', '/settings', '/usage', '/new', '/exit']) {
    assert.ok(SESSION_HELP.includes(name), name);
  }
});

test('after /compact the preview shows the summary instead of the acknowledgement', () => {
  const preview = lastReplyPreview(savedSession({
    messages: [
      { role: 'user', content: `${COMPACT_SUMMARY_PREFIX}\n\nWe fixed the parser.` },
      { role: 'assistant', content: COMPACT_ACKNOWLEDGEMENT },
    ],
  }));
  assert.equal(preview, `${COMPACT_SUMMARY_PREFIX}\n\nWe fixed the parser.`);
});

test('formatMenu marks the highlighted entry and keeps every line within the width', () => {
  const paint = { cyan: (t: string) => `<${t}>`, dim: (t: string) => t };
  const menu = [
    { label: '/status', description: 'Model, context, API key, balance and rate limits' },
    { label: '/settings [key value]', description: 'Show or change saved settings' },
  ];
  assert.deepEqual(formatMenu(menu, 80, paint, 1), [
    '  /status                Model, context, API key, balance and rate limits',
    '<❯ ></settings [key value]>  Show or change saved settings',
  ]);
  for (const line of formatMenu(menu, 30, { cyan: (t) => t, dim: (t) => t })) assert.ok(line.length <= 30, line);
  assert.equal(formatMenu(menu, 80, paint, 9)[1].startsWith('<❯ >'), true, 'an out-of-range highlight sticks to the last entry');
});

test('parseSettingChange reads the default permission mode', () => {
  assert.deepEqual(parseSettingChange('mode', 'auto'), { key: 'mode', value: 'auto-edit' });
  assert.throws(() => parseSettingChange('mode', 'yolo'), /Unknown mode/);
});

test('modeHint names the mode with the Shift+Tab hint, and drops the hint when narrow', () => {
  const id = (text: string) => text;
  const plain = { bold: id, dim: id, red: id, yellow: id, green: id, cyan: id, magenta: id };
  assert.equal(modeHint('auto-edit', 80, plain), '⏵⏵ auto-edit on (shift+tab to cycle)');
  assert.equal(modeHint('plan', 80, plain), '⏸ plan mode on (read only) (shift+tab to cycle)');
  assert.equal(modeHint('auto-edit', 16, plain), '⏵⏵ auto-edit on');
  assert.equal(modeHint('plan', 10, plain), '⏸ plan mo…');
});

test('effortSupport reads the catalog: yes, no, or unknown when the model is not in it', () => {
  assert.equal(effortSupport(undefined), 'unknown');
  assert.equal(effortSupport({ id: 'a', model_spec: { capabilities: { supportsReasoningEffort: true } } } as never), 'yes');
  assert.equal(effortSupport({ id: 'b', model_spec: { capabilities: {} } } as never), 'no');
});

test('describeEffort explains the effort for each kind of model', () => {
  const yes = describeEffort({ model: 'kimi-k3', effort: 'high', support: 'yes', supporting: [] });
  assert.equal(yes[0], 'Effort: high');
  assert.match(yes[1], /^Levels: none, minimal, low, medium, high, xhigh, max, default\./);
  assert.match(yes[2], /kimi-k3 supports reasoning effort/);

  const no = describeEffort({ model: 'llama', effort: 'high', support: 'no', supporting: ['a', 'b', 'c', 'd', 'e', 'f'] });
  assert.equal(no[0], 'Effort: n/a');
  assert.match(no[1], /llama does not support reasoning effort .* none is sent\. Your choice \(high\) is kept/);
  assert.equal(no[2], 'Models with reasoning effort: a, b, c, d, e, ....');
  assert.ok(!no.some((line) => line.startsWith('Levels:')), 'no levels for a model that has none');
  assert.equal(describeEffort({ model: 'llama', effort: undefined, support: 'no', supporting: [] }).length, 2);

  const unknown = describeEffort({ model: 'x', effort: undefined, support: 'unknown', supporting: [] });
  assert.equal(unknown[0], 'Effort: default');
  assert.match(unknown[2], /unknown \(the model list is not available\)/);
});

test('parseSettingChange reads shellreply as a switch', () => {
  assert.deepEqual(parseSettingChange('shellreply', 'off'), { key: 'shellreply', value: false });
  assert.throws(() => parseSettingChange('shellreply', 'maybe'), /on or off/);
});

test('formatMenu scrolls a long list around the highlight and says where it is', () => {
  const plain = { cyan: (t: string) => `<${t}>`, dim: (t: string) => t };
  const items = Array.from({ length: 30 }, (_, i) => ({ label: `m${i}` }));
  const lines = formatMenu(items, 80, plain, 12, 10);
  assert.equal(lines.length, 11);
  assert.equal(lines[0].trim(), 'm7');
  assert.ok(lines.some((line) => line.startsWith('<❯ ><m12>')));
  assert.equal(lines[10], '  13/30 · ↑↓ more · type to filter');
  assert.equal(formatMenu(items.slice(0, 3), 80, plain, 0, 10).length, 3, 'a short list has no position line');
});
