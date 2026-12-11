import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  formatRule,
  loadPermissionRules,
  commandParts,
  isHarmlessPart,
  matchesCommand,
  matchesPattern,
  needsElevation,
  simpleCommands,
  suggestRunRule,
  nextPermissionMode,
  normalizePattern,
  parsePermissionMode,
  parsePermissionsCommand,
  PermissionPolicy,
  savePermissionRules,
} from './permissions.js';

test('modes cycle ask → auto-edit → plan and parse with aliases', () => {
  assert.equal(nextPermissionMode('ask'), 'auto-edit');
  assert.equal(nextPermissionMode('auto-edit'), 'plan');
  assert.equal(nextPermissionMode('plan'), 'ask');
  assert.equal(parsePermissionMode(' Auto '), 'auto-edit');
  assert.equal(parsePermissionMode('default'), 'ask');
  assert.equal(parsePermissionMode('plan'), 'plan');
  assert.throws(() => parsePermissionMode('yolo'), /Unknown mode/);
});

test('patterns are kept inside the folder', () => {
  assert.equal(normalizePattern('./src/'), 'src');
  assert.equal(normalizePattern('src\\lib\\*.ts'), 'src/lib/*.ts');
  assert.equal(normalizePattern('.'), '**');
  assert.throws(() => normalizePattern('/etc/passwd'), /relative/);
  assert.throws(() => normalizePattern('~/x'), /relative/);
  assert.throws(() => normalizePattern('C:/x'), /relative/);
  assert.throws(() => normalizePattern('src/../..'), /\.\./);
  assert.throws(() => normalizePattern('  '), /pattern/);
});

test('matchesPattern: ** crosses folders, * does not, bare names match anywhere, folders cover their contents', () => {
  assert.ok(matchesPattern('src/**', 'src/a/b.ts'));
  assert.ok(matchesPattern('src/**', 'src'));
  assert.ok(!matchesPattern('src/**', 'srcx/a.ts'));
  assert.ok(matchesPattern('src/*.ts', 'src/a.ts'));
  assert.ok(!matchesPattern('src/*.ts', 'src/lib/a.ts'));
  assert.ok(matchesPattern('*.md', 'docs/guide/README.md'));
  assert.ok(matchesPattern('docs/private', 'docs/private/plan.md'));
  assert.ok(!matchesPattern('docs/private', 'docs/privateer.md'));
  assert.ok(matchesPattern('**/secret?.txt', 'a/b/secret1.txt'));
  assert.ok(matchesPattern('**', 'anything/at/all'));
  assert.ok(matchesPattern('a+b(1).txt', 'a+b(1).txt'), 'regexp characters are literal');
  assert.ok(!matchesPattern('src/**', '.'));
});

test('decideWrite: deny rules, then plan, then allow rules, then auto-edit, then session answers', () => {
  const policy = new PermissionPolicy('ask', [
    { action: 'deny', target: 'write', pattern: 'src/generated' },
    { action: 'allow', target: 'write', pattern: 'src/**' },
    { action: 'deny', target: 'read', pattern: '*.secret' },
  ]);
  assert.equal(policy.decideWrite('src/generated/x.ts').decision, 'deny');
  assert.equal(policy.decideWrite('src/app.ts').decision, 'allow');
  assert.equal(policy.decideWrite('README.md').decision, 'ask');
  assert.equal(policy.decideWrite('src/key.secret').decision, 'deny', 'a hidden file is never written');
  assert.ok(policy.readDenial('a/b.secret'));
  assert.equal(policy.readDenial('src/app.ts'), undefined);

  policy.allowedThisSession.add('README.md');
  assert.deepEqual(policy.decideWrite('README.md'), { decision: 'allow', reason: 'allowed for this session' });

  policy.mode = 'auto-edit';
  assert.deepEqual(policy.decideWrite('notes.txt'), { decision: 'allow', reason: 'auto-edit' });
  assert.equal(policy.decideWrite('src/generated/x.ts').decision, 'deny', 'deny rules hold in auto-edit');

  policy.mode = 'plan';
  for (const file of ['notes.txt', 'src/app.ts', 'README.md']) {
    assert.deepEqual(policy.decideWrite(file), { decision: 'deny', reason: 'the session is in plan mode (read only)' });
  }
});

test('parsePermissionsCommand reads every form and explains mistakes', () => {
  assert.deepEqual(parsePermissionsCommand(undefined), { kind: 'list' });
  assert.deepEqual(parsePermissionsCommand('mode'), { kind: 'mode' });
  assert.deepEqual(parsePermissionsCommand('mode plan'), { kind: 'mode', mode: 'plan' });
  assert.deepEqual(parsePermissionsCommand('allow write ./src/'), { kind: 'add', rule: { action: 'allow', target: 'write', pattern: 'src' } });
  assert.deepEqual(parsePermissionsCommand('DENY read my docs/*'), { kind: 'add', rule: { action: 'deny', target: 'read', pattern: 'my docs/*' } });
  assert.deepEqual(parsePermissionsCommand('remove 2'), { kind: 'remove', index: 2 });
  assert.throws(() => parsePermissionsCommand('remove x'), /number/);
  assert.throws(() => parsePermissionsCommand('allow read src'), /already allowed/);
  assert.throws(() => parsePermissionsCommand('allow exec src'), /read, write or run/);
  assert.throws(() => parsePermissionsCommand('deny write'), /pattern/);
  assert.throws(() => parsePermissionsCommand('grant x'), /Unknown/);
  assert.equal(formatRule({ action: 'deny', target: 'read', pattern: '*.pem' }), 'deny read *.pem');
});

test('rules are saved per folder, privately, and broken entries are skipped', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-perms-'));
  try {
    assert.deepEqual(loadPermissionRules('/a', base), []);
    savePermissionRules('/a', [{ action: 'allow', target: 'write', pattern: 'src/**' }], base);
    savePermissionRules('/b', [{ action: 'deny', target: 'read', pattern: 'x' }], base);
    assert.deepEqual(loadPermissionRules('/a', base), [{ action: 'allow', target: 'write', pattern: 'src/**' }]);
    assert.deepEqual(loadPermissionRules('/b', base), [{ action: 'deny', target: 'read', pattern: 'x' }]);
    const file = path.join(base, 'permissions.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    savePermissionRules('/b', [], base);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).folders['/b'], undefined, 'an empty list removes the folder');

    fs.writeFileSync(file, JSON.stringify({ folders: { '/a': [
      { action: 'allow', target: 'write', pattern: '../escape' },
      { action: 'allow', target: 'read', pattern: 'x' },
      { action: 'nope', target: 'write', pattern: 'x' },
      'garbage',
      { action: 'deny', target: 'write', pattern: './keep/' },
    ] } }));
    assert.deepEqual(loadPermissionRules('/a', base), [{ action: 'deny', target: 'write', pattern: 'keep' }]);
    fs.writeFileSync(file, '{ not json');
    assert.deepEqual(loadPermissionRules('/a', base), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('matchesCommand: a pattern covers the command with any arguments, * stands for anything', () => {
  assert.equal(matchesCommand('git status', 'git status'), true);
  assert.equal(matchesCommand('git status', 'git status -s'), true, 'more arguments');
  assert.equal(matchesCommand('git', 'git push origin main'), true);
  assert.equal(matchesCommand('git', 'gitk'), false, 'whole words only');
  assert.equal(matchesCommand('git status', 'git stash'), false);
  assert.equal(matchesCommand('bash tools/git-kaydet.sh', 'bash tools/git-kaydet.sh "P0 done"'), true);
  assert.equal(matchesCommand('git *', 'git push origin main'), true);
  assert.equal(matchesCommand('git *', 'git'), true);
  assert.equal(matchesCommand('git *', 'gitk'), false);
  assert.equal(matchesCommand('npm run *', 'npm test'), false);
  assert.equal(matchesCommand('*.sh', 'deploy.sh'), true);
  assert.equal(matchesCommand('a.b', 'axb'), false, 'other characters are literal');
});

test('simpleCommands splits at operators outside quotes and gives up on what a rule cannot judge', () => {
  assert.deepEqual(simpleCommands('git add -A && git commit -m "a; b && c"'), ['git add -A', 'git commit -m "a; b && c"']);
  assert.deepEqual(simpleCommands("ls | wc -l; echo 'x | y'"), ['ls', 'wc -l', "echo 'x | y'"]);
  assert.deepEqual(simpleCommands('npm run dev &'), ['npm run dev']);
  assert.deepEqual(simpleCommands('a || b\nc'), ['a', 'b', 'c']);
  for (const line of ['echo $(rm -rf ~)', 'echo `id`', 'echo "$(id)"', 'ls > out', 'ls >> out', 'ls 2> err.log', 'ls &> out', 'cat < in', '(cd x; ls)', 'echo "open', 'a && && b', '{ ls; }', 'echo ${HOME}', 'ls >/dev/nullx']) {
    assert.equal(simpleCommands(line), undefined, line);
  }
  assert.deepEqual(simpleCommands("echo '$(not run)'"), ["echo '$(not run)'"], 'single quotes keep it literal');
});

test('harmless redirections are left out of the parts, and pipes are marked', () => {
  assert.deepEqual(simpleCommands('git status 2>&1 | head -40'), ['git status', 'head -40']);
  assert.deepEqual(simpleCommands('make >/dev/null 2>&1; ls 2>> /dev/null; x &>/dev/null; y >&2'), ['make', 'ls', 'x', 'y']);
  assert.deepEqual(simpleCommands('echo "a > b" 2>&1'), ['echo "a > b"'], 'quoted > is text');
  assert.deepEqual(commandParts('git log | grep fix || echo none'), [
    { text: 'git log', piped: false }, { text: 'grep fix', piped: true }, { text: 'echo none', piped: false },
  ]);
});

test('printers and piped filters without file names need no rule; anything with $ does', () => {
  const part = (text: string, piped = false) => isHarmlessPart({ text, piped });
  assert.equal(part('echo "---"'), true);
  assert.equal(part('pwd'), true);
  assert.equal(part('echo $VENICE_API_KEY'), false, 'could print a secret');
  assert.equal(part('head -40', true), true);
  assert.equal(part('head -n 40', true), true);
  assert.equal(part('grep -i fix', true), true);
  assert.equal(part('head -40'), false, 'not piped: it would read a file or wait');
  assert.equal(part('head .env', true), false, 'names a file');
  assert.equal(part('grep x .env', true), false);
  assert.equal(part('grep -f .env', true), false);
  assert.equal(part('cat .env', true), false);
});

test('suggestRunRule offers a narrow rule, or none when nothing narrow fits', () => {
  assert.equal(suggestRunRule('git status --short'), 'git status');
  assert.equal(suggestRunRule('git log --oneline -5'), 'git log');
  assert.equal(suggestRunRule('ls -la'), 'ls');
  assert.equal(suggestRunRule('npm run build -- --watch'), 'npm run build');
  assert.equal(suggestRunRule('bash tools/git-kaydet.sh "P0 done"'), 'bash tools/git-kaydet.sh');
  assert.equal(suggestRunRule('bash -c "rm -rf x"'), undefined, 'an inline script');
  assert.equal(suggestRunRule('node'), undefined);
  assert.equal(suggestRunRule('FOO=1 make'), undefined);
  assert.equal(suggestRunRule('echo $HOME'), undefined);
  assert.equal(suggestRunRule('sudo ls'), undefined);
});

test('needsElevation spots sudo, doas, su and pkexec as commands', () => {
  assert.equal(needsElevation('sudo ls'), true);
  assert.equal(needsElevation('git pull && sudo make install'), true);
  assert.equal(needsElevation('echo sudoku'), false);
  assert.equal(needsElevation('git log --author=su'), false);
});

test('decideCommand: deny rules, plan, sudo, session answers, then allow rules for every part', () => {
  const policy = new PermissionPolicy('ask', [
    { action: 'allow', target: 'run', pattern: 'git *' },
    { action: 'allow', target: 'run', pattern: 'npm test' },
    { action: 'deny', target: 'run', pattern: 'git push *' },
  ]);
  assert.deepEqual(policy.decideCommand('git  status'), { decision: 'allow', reason: 'rule "allow run git *"' });
  assert.deepEqual(policy.decideCommand('git status 2>&1 | head -40'), { decision: 'allow', reason: 'rule "allow run git *", harmless output commands' });
  assert.deepEqual(policy.decideCommand('git add -A && npm test'), { decision: 'allow', reason: 'rule "allow run git *", rule "allow run npm test"' });
  assert.deepEqual(policy.decideCommand('git status && rm -rf build'), {
    decision: 'ask', reason: 'no run rule covers "rm -rf build"', suggest: ['rm'],
  }, 'every part must be allowed');
  assert.match(String((policy.decideCommand('git log > out.txt') as { reason: string }).reason), /cannot judge/, 'a redirection to a file is never allowed by a rule');
  assert.equal(policy.decideCommand('git status && git push origin main').decision, 'deny', 'a denied part denies the line');
  assert.deepEqual(policy.decideCommand('sudo git status'), { decision: 'ask', reason: 'sudo always asks' });
  assert.deepEqual(policy.decideCommand('echo done'), { decision: 'allow', reason: 'harmless output commands' });
  assert.equal(policy.decideCommand('ls').decision, 'ask');
  policy.commandsThisSession.add('ls');
  assert.equal(policy.decideCommand(' ls ').decision, 'allow');
  policy.mode = 'auto-edit';
  assert.equal(policy.decideCommand('make').decision, 'ask', 'auto-edit does not cover commands');
  policy.mode = 'plan';
  assert.deepEqual(policy.decideCommand('git status'), { decision: 'deny', reason: 'the session is in plan mode (read only)' });
});

test('run rules parse, keep their spaces collapsed and are saved with the others', () => {
  assert.deepEqual(parsePermissionsCommand('allow run git   status'), { kind: 'add', rule: { action: 'allow', target: 'run', pattern: 'git status' } });
  assert.deepEqual(parsePermissionsCommand('deny run ../x'), { kind: 'add', rule: { action: 'deny', target: 'run', pattern: '../x' } }, 'commands are not paths');
  assert.throws(() => parsePermissionsCommand('allow run'), /command pattern/);
  assert.throws(() => parsePermissionsCommand('add allow write run git'), /Give one target: \/permissions allow run git/);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-perms-run-'));
  try {
    savePermissionRules('/w', [{ action: 'allow', target: 'run', pattern: 'npm run *' }], base);
    assert.deepEqual(loadPermissionRules('/w', base), [{ action: 'allow', target: 'run', pattern: 'npm run *' }]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the line from the bug report runs with a plain "allow run git" rule', () => {
  const policy = new PermissionPolicy('ask', [{ action: 'allow', target: 'run', pattern: 'git' }]);
  const line = 'git rev-parse --is-inside-work-tree 2>&1; echo "---"; git remote -v 2>&1; echo "---"; git status --short 2>&1 | head -40; echo "---"; git log --oneline -5 2>&1';
  assert.deepEqual(policy.decideCommand(line), { decision: 'allow', reason: 'rule "allow run git", harmless output commands' });
  assert.deepEqual(policy.decideCommand('bash tools/git-kaydet.sh "P0 tamam: sokum"'), {
    decision: 'ask', reason: 'no run rule covers "bash tools/git-kaydet.sh "P0 tamam: sokum""', suggest: ['bash tools/git-kaydet.sh'],
  });
});
