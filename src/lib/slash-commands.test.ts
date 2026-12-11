import assert from 'node:assert/strict';
import test from 'node:test';
import {
  completeSlashLine,
  MAX_SUGGESTIONS,
  menuKey,
  newMenuState,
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
  assert.deepEqual(suggestions[0], { value: '/help', label: '/help', description: 'Show the commands', submit: true });
  const resume = slashSuggestions('/res')[0];
  assert.deepEqual(resume, { value: '/resume ', label: '/resume [n|id]', description: "List this folder's saved sessions, or continue one", submit: true });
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

const items = (line: string) => slashSuggestions(line, context);

test('Up and Down move the highlight and wrap around', () => {
  const state = newMenuState();
  const list = items('/s'); // /status, /settings
  assert.deepEqual(menuKey(state, { name: 'down' }, '/s', list), { type: 'redraw' });
  assert.equal(state.selected, 1);
  assert.equal(state.moved, true);
  menuKey(state, { name: 'down' }, '/s', list);
  assert.equal(state.selected, 0, 'wraps to the top');
  menuKey(state, { name: 'up' }, '/s', list);
  assert.equal(state.selected, 1, 'wraps to the bottom');
});

test('Enter after moving runs the highlighted command', () => {
  const state = newMenuState();
  menuKey(state, { name: 'down' }, '/', items('/'));
  assert.deepEqual(menuKey(state, { name: 'return' }, '/', items('/')), { type: 'submit', line: '/new' });
  assert.deepEqual(state, newMenuState(), 'the highlight resets');
});

test('Enter on a command name typed in part takes the highlighted one', () => {
  assert.deepEqual(menuKey(newMenuState(), { name: 'return' }, '/s', items('/s')), { type: 'submit', line: '/status' });
  assert.deepEqual(menuKey(newMenuState(), { name: 'return' }, '/re', items('/re')), { type: 'submit', line: '/resume' });
});

test('Enter on a full command or untouched values is left to readline', () => {
  assert.deepEqual(menuKey(newMenuState(), { name: 'return' }, '/resume', items('/resume')), { type: 'pass' });
  assert.deepEqual(menuKey(newMenuState(), { name: 'return' }, '/model kimi', items('/model kimi')), { type: 'pass' });
  assert.deepEqual(menuKey(newMenuState(), { name: 'return' }, 'hello', items('hello')), { type: 'pass' });
});

test('a chosen value is submitted, a setting name is filled in to finish', () => {
  const models = newMenuState();
  menuKey(models, { name: 'down' }, '/model kimi', items('/model kimi'));
  assert.deepEqual(menuKey(models, { name: 'return' }, '/model kimi', items('/model kimi')), { type: 'submit', line: '/model kimi-k2' });

  const settings = newMenuState();
  menuKey(settings, { name: 'down' }, '/settings ', items('/settings '));
  assert.deepEqual(menuKey(settings, { name: 'return' }, '/settings ', items('/settings ')), { type: 'fill', line: '/settings effort ' });
});

test('Tab fills in the highlighted entry without submitting', () => {
  const state = newMenuState();
  menuKey(state, { name: 'down' }, '/s', items('/s'));
  assert.deepEqual(menuKey(state, { name: 'tab' }, '/s', items('/s')), { type: 'fill', line: '/settings ' });
});

test('Escape closes the menu until the line changes; then the arrows browse history again', () => {
  const state = newMenuState();
  assert.deepEqual(menuKey(state, { name: 'escape' }, '/s', items('/s')), { type: 'redraw' });
  assert.equal(state.dismissed, true);
  assert.deepEqual(menuKey(state, { name: 'up' }, '/s', items('/s')), { type: 'pass' }, 'history');
  assert.equal(state.dismissed, false, 'any other key reopens it');
});

test('without suggestions every key goes to readline', () => {
  for (const name of ['up', 'down', 'tab', 'return', 'escape']) {
    assert.deepEqual(menuKey(newMenuState(), { name }, 'hello', []), { type: 'pass' }, name);
  }
});

test('typing resets the highlight, and Ctrl combinations are never taken', () => {
  const state = newMenuState();
  menuKey(state, { name: 'down' }, '/', items('/'));
  assert.deepEqual(menuKey(state, { name: 'r' }, '/', items('/')), { type: 'pass' });
  assert.deepEqual(state, newMenuState());
  assert.deepEqual(menuKey(newMenuState(), { name: 'up', ctrl: true }, '/', items('/')), { type: 'pass' });
});

test('once the arrows browse history, a recalled command does not capture them', () => {
  const state = newMenuState();
  assert.deepEqual(menuKey(state, { name: 'up' }, '', items('')), { type: 'pass' });
  assert.equal(state.browsing, true);
  // History recalled "/model kimi-k2", which opens the menu; Up keeps browsing.
  assert.deepEqual(menuKey(state, { name: 'up' }, '/model kimi-k2', items('/model kimi-k2')), { type: 'pass' });
  assert.deepEqual(menuKey(state, { name: 'down' }, '/model kimi-k2', items('/model kimi-k2')), { type: 'pass' });
  // Typing hands the arrows back to the menu.
  menuKey(state, { name: 'backspace' }, '/model kimi-k2', items('/model kimi-k2'));
  assert.deepEqual(menuKey(state, { name: 'down' }, '/model kimi-k', items('/model kimi-k')), { type: 'redraw' });
});

test('/permissions and /undo parse, and /permissions offers its options, modes and targets', () => {
  assert.deepEqual(parseSlashCommand('/permissions'), { kind: 'permissions', args: undefined });
  assert.deepEqual(parseSlashCommand('/perms allow write src/**'), { kind: 'permissions', args: 'allow write src/**' });
  assert.deepEqual(parseSlashCommand('/undo'), { kind: 'undo' });
  assert.deepEqual(values('/permissions '), ['/permissions mode ', '/permissions allow ', '/permissions deny ', '/permissions remove ']);
  assert.deepEqual(values('/permissions mode '), ['/permissions mode ask', '/permissions mode auto-edit', '/permissions mode plan']);
  assert.deepEqual(values('/permissions deny '), ['/permissions deny read ', '/permissions deny write ', '/permissions deny run ']);
  assert.deepEqual(values('/permissions allow '), ['/permissions allow write ', '/permissions allow run ']);
  assert.deepEqual(values('/settings mode p'), ['/settings mode plan']);
  const options = slashSuggestions('/permissions ', context);
  assert.equal(options.find((s) => s.label === 'mode')!.submit, true, 'Enter on mode shows it');
  assert.equal(options.find((s) => s.label === 'allow')!.submit, false, 'allow needs more words');
  assert.ok(slashSuggestions('/', context).length <= MAX_SUGGESTIONS);
  assert.equal(slashSuggestions('/', context).length, SLASH_COMMANDS.length, 'every command fits in the menu');
});

test('/effort offers no levels for a model without reasoning effort; /settings effort still does', () => {
  assert.deepEqual(slashSuggestions('/effort ', { ...context, effortSupported: false }), []);
  assert.ok(slashSuggestions('/effort ', { ...context, effortSupported: true }).length > 0);
  assert.ok(slashSuggestions('/effort ', context).length > 0, 'unknown support keeps the levels');
  assert.ok(slashSuggestions('/settings effort ', { ...context, effortSupported: false }).length > 0);
});

test('/settings offers shellreply with on and off', () => {
  assert.ok(values('/settings ').includes('/settings shellreply '));
  assert.deepEqual(values('/settings shellreply '), ['/settings shellreply on', '/settings shellreply off']);
});

test('/jobs and /kill parse their job number', () => {
  assert.deepEqual(parseSlashCommand('/jobs'), { kind: 'jobs', id: undefined });
  assert.deepEqual(parseSlashCommand('/jobs 2'), { kind: 'jobs', id: '2' });
  assert.deepEqual(parseSlashCommand('/kill 1'), { kind: 'kill', id: '1' });
});
