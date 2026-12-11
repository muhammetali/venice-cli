import assert from 'node:assert/strict';
import test from 'node:test';
import {
  completeSlashLine,
  MAX_SUGGESTIONS,
  parseSlashCommand,
  resolveCommandName,
  SESSION_HELP,
  SLASH_COMMANDS,
  slashSuggestions,
} from './slash-commands.js';

const context = { models: ['kimi-k3', 'kimi-k2', 'deepseek-v4', 'qwen-coder'], sessions: [{ title: 'fix the parser' }, { title: 'add tests' }] };
const values = (line: string) => slashSuggestions(line, context).map((s) => s.value);

test('a lone / lists every command with its arguments and description', () => {
  const suggestions = slashSuggestions('/');
  assert.equal(suggestions.length, Math.min(SLASH_COMMANDS.length, MAX_SUGGESTIONS));
  assert.deepEqual(suggestions[0], { value: '/help', label: '/help', description: 'Show the commands' });
  const resume = slashSuggestions('/res')[0];
  assert.deepEqual(resume, { value: '/resume ', label: '/resume [n|id]', description: "List this folder's saved sessions, or continue one" });
});

test('the command list narrows as the name is typed, aliases included', () => {
  assert.deepEqual(values('/s'), ['/status', '/settings ']);
  assert.deepEqual(values('/co'), ['/resume ', '/compact ', '/settings ']);
  assert.deepEqual(values('/cl'), ['/new']);
  assert.deepEqual(values('/xyz'), []);
});

test('ordinary messages and // get no menu', () => {
  assert.deepEqual(values('hello'), []);
  assert.deepEqual(values('//comment'), []);
  assert.deepEqual(values(''), []);
});

test('after a command the menu offers its values', () => {
  assert.deepEqual(values('/model kimi'), ['/model kimi-k3', '/model kimi-k2']);
  assert.deepEqual(values('/model coder'), ['/model qwen-coder'], 'matches inside a name too');
  assert.deepEqual(values('/effort h'), ['/effort high', '/effort xhigh']);
  assert.deepEqual(values('/resume '), ['/resume 1', '/resume 2']);
  assert.equal(slashSuggestions('/resume ', context)[0].description, 'fix the parser');
  assert.deepEqual(values('/settings st'), ['/settings statusline ']);
  assert.deepEqual(values('/settings statusline o'), ['/settings statusline on', '/settings statusline off']);
  assert.deepEqual(values('/settings effort max'), ['/settings effort max']);
  assert.deepEqual(values('/settings model deep'), ['/settings model deepseek-v4']);
  assert.deepEqual(values('/compact keep'), []);
  assert.deepEqual(values('/model kimi-k3 extra'), []);
});

test('Tab completes the first suggestion and never asks readline to list several', () => {
  assert.deepEqual(completeSlashLine('/res', context), [['/resume '], '/res']);
  assert.deepEqual(completeSlashLine('/s', context), [['/status'], '/s']);
  assert.deepEqual(completeSlashLine('/model ki', context), [['/model kimi-k3'], '/model ki']);
  assert.deepEqual(completeSlashLine('/status', context), [[], '/status']);
  assert.deepEqual(completeSlashLine('hello', context), [[], 'hello']);
});

test('a unique start of a command name runs that command', () => {
  assert.equal(resolveCommandName('res'), 'resume');
  assert.equal(resolveCommandName('comp'), 'compact');
  assert.equal(resolveCommandName('quit'), 'exit');
  assert.equal(resolveCommandName('s'), undefined, 'status or settings');
  assert.equal(resolveCommandName(''), undefined);
  assert.deepEqual(parseSlashCommand('/res 2'), { kind: 'resume', target: '2' });
  assert.deepEqual(parseSlashCommand('/stat'), { kind: 'status' });
  assert.deepEqual(parseSlashCommand('/s'), { kind: 'unknown', name: 's' });
});

test('the help is built from the command list', () => {
  for (const command of SLASH_COMMANDS) assert.ok(SESSION_HELP.includes(`/${command.name}`), command.name);
  assert.match(SESSION_HELP, /alias \/clear/);
  assert.match(SESSION_HELP, /Type \/ to see the commands/);
});
