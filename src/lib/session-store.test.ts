import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SESSION_SETTINGS,
  findSession,
  isSessionId,
  listSessions,
  loadSession,
  loadSessionSettings,
  MAX_SAVED_SESSIONS,
  messagesForStorage,
  newSessionId,
  saveSession,
  saveSessionSettings,
  sessionTitle,
  type SessionRecord,
} from './session-store.js';

function tempBase(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-sessions-'));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: newSessionId(),
    root: '/work/project',
    model: 'kimi-k3',
    title: 'fix the bug',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:05:00.000Z',
    messages: [
      { role: 'user', content: 'fix the bug' },
      { role: 'assistant', content: 'Done.' },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
    ...overrides,
  };
}

test('a saved session loads back unchanged, readable only by the user', () => {
  const base = tempBase();
  const saved = record({ effort: 'high' });
  saveSession(saved, base);
  assert.deepEqual(loadSession(saved.id, base), saved);
  const file = path.join(base, 'sessions', `${saved.id}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(base, 'sessions')).mode & 0o777, 0o700);
});

test('loadSession refuses ids that are not session ids, so no path can escape the folder', () => {
  const base = tempBase();
  assert.equal(loadSession('../config', base), undefined);
  assert.equal(loadSession('not-an-id', base), undefined);
  assert.equal(isSessionId(newSessionId()), true);
  assert.equal(isSessionId('../../etc/passwd'), false);
});

test('attachments and the system prompt are not stored', () => {
  const stored = messagesForStorage([
    { role: 'system', content: 'You are...' },
    { role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: 'A cat.' },
  ]);
  assert.deepEqual(stored, [
    { role: 'user', content: 'what is this? [image]' },
    { role: 'assistant', content: 'A cat.' },
  ]);
});

test('tool calls and tool results survive a save', () => {
  const base = tempBase();
  const saved = record({
    messages: [
      { role: 'user', content: 'read it' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'contents' },
      { role: 'assistant', content: 'It says contents.' },
    ],
  });
  saveSession(saved, base);
  assert.deepEqual(loadSession(saved.id, base)?.messages, saved.messages);
});

test('listSessions sorts by last update, filters by folder and skips broken files', () => {
  const base = tempBase();
  const older = record({ updatedAt: '2026-12-01T09:00:00.000Z' });
  const newer = record({ updatedAt: '2026-12-02T09:00:00.000Z' });
  const elsewhere = record({ root: '/other' });
  for (const entry of [older, newer, elsewhere]) saveSession(entry, base);
  fs.writeFileSync(path.join(base, 'sessions', `${newSessionId()}.json`), '{not json');
  fs.writeFileSync(path.join(base, 'sessions', 'notes.txt'), 'ignored');

  assert.deepEqual(listSessions({ root: '/work/project', baseDir: base }).map((s) => s.id), [newer.id, older.id]);
  assert.equal(listSessions({ baseDir: base }).length, 3);
});

test('listSessions is empty when nothing was saved yet', () => {
  assert.deepEqual(listSessions({ baseDir: tempBase() }), []);
});

test('findSession takes a list number or a unique id prefix', () => {
  const a = record({ id: 'aaaa1111-0000-4000-8000-000000000000' });
  const b = record({ id: 'aaaa2222-0000-4000-8000-000000000000' });
  const sessions = [a, b];
  assert.equal(findSession(sessions, '1'), a);
  assert.equal(findSession(sessions, '2'), b);
  assert.equal(findSession(sessions, '3'), undefined);
  assert.equal(findSession(sessions, 'aaaa2'), b);
  assert.equal(findSession(sessions, 'AAAA1'), a);
  assert.equal(findSession(sessions, 'aaaa'), undefined, 'ambiguous prefix');
  assert.equal(findSession(sessions, 'aaa'), undefined, 'too short');
});

test('only the most recent sessions are kept', () => {
  const base = tempBase();
  const dir = path.join(base, 'sessions');
  const first = record();
  saveSession(first, base);
  fs.utimesSync(path.join(dir, `${first.id}.json`), new Date(0), new Date(0));
  for (let i = 0; i < MAX_SAVED_SESSIONS; i++) saveSession(record(), base);
  assert.equal(fs.readdirSync(dir).length, MAX_SAVED_SESSIONS);
  assert.equal(loadSession(first.id, base), undefined);
});

test('sessionTitle uses the first user message, on one line and shortened', () => {
  assert.equal(sessionTitle([{ role: 'user', content: '  fix\nthe   bug ' }]), 'fix the bug');
  const long = sessionTitle([{ role: 'user', content: 'x'.repeat(100) }]);
  assert.equal(long.length, 60);
  assert.ok(long.endsWith('…'));
  assert.equal(sessionTitle([]), '(empty)');
});

test('settings default when missing or broken, and persist when saved', () => {
  const base = tempBase();
  assert.deepEqual(loadSessionSettings(base), DEFAULT_SESSION_SETTINGS);
  saveSessionSettings({ statusline: false, autosave: true, effort: 'low' }, base);
  assert.deepEqual(loadSessionSettings(base), { statusline: false, autosave: true, effort: 'low' });
  assert.equal(fs.statSync(path.join(base, 'session-settings.json')).mode & 0o777, 0o600);

  fs.writeFileSync(path.join(base, 'session-settings.json'), '{"statusline":"yes","effort":"extreme"}');
  assert.deepEqual(loadSessionSettings(base), DEFAULT_SESSION_SETTINGS);
  fs.writeFileSync(path.join(base, 'session-settings.json'), 'garbage');
  assert.deepEqual(loadSessionSettings(base), DEFAULT_SESSION_SETTINGS);
});

test('the default permission mode is saved and an unknown one ignored', () => {
  const base = tempBase();
  saveSessionSettings({ statusline: true, autosave: true, mode: 'plan' }, base);
  assert.equal(loadSessionSettings(base).mode, 'plan');
  fs.writeFileSync(path.join(base, 'session-settings.json'), '{"mode":"yolo"}');
  assert.equal(loadSessionSettings(base).mode, undefined);
});

test('shellreply is saved when set and left out by default', () => {
  const base = tempBase();
  assert.equal(loadSessionSettings(base).shellreply, undefined);
  saveSessionSettings({ statusline: true, autosave: true, shellreply: false }, base);
  assert.equal(loadSessionSettings(base).shellreply, false);
});
