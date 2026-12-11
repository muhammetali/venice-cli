import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { argvWithDefaultCommand, collectMentions, parseSlashCommand } from './session.js';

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
