import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { executeWorkspaceTool, isDeniedName, Workspace, type ConfirmWrite } from './workspace.js';

const approve: ConfirmWrite = async () => true;
const decline: ConfirmWrite = async () => false;

function setup(): { base: string; root: string; workspace: Workspace } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-workspace-'));
  const root = path.join(base, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'one\ntwo\nthree');
  fs.writeFileSync(path.join(root, '.env'), 'VENICE_API_KEY=secret');
  fs.writeFileSync(path.join(root, '.env.example'), 'VENICE_API_KEY=');
  fs.writeFileSync(path.join(base, 'outside.txt'), 'secret');
  fs.symlinkSync(path.join(base, 'outside.txt'), path.join(root, 'escape.txt'));
  fs.symlinkSync(path.join(root, '.env'), path.join(root, 'env-link'));
  return { base, root, workspace: Workspace.open(root) };
}

const { base, root, workspace } = setup();
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

test('a path cannot leave the working folder', () => {
  assert.throws(() => workspace.read('../outside.txt'), /outside the working folder/);
  assert.throws(() => workspace.read('/etc/passwd'), /outside the working folder/);
  assert.throws(() => workspace.read('src/../../outside.txt'), /outside the working folder/);
});

test('a symbolic link cannot lead outside the folder or to a blocked file', () => {
  assert.throws(() => workspace.read('escape.txt'), /symbolic link leads outside/);
  assert.throws(() => workspace.read('env-link'), /blocked: \.env/);
});

test('secrets, .git and node_modules are blocked; .env.example is not', () => {
  assert.throws(() => workspace.read('.env'), /blocked: \.env/);
  assert.throws(() => workspace.read('.git/config'), /blocked: \.git/);
  assert.match(workspace.read('.env.example'), /VENICE_API_KEY=/);
  for (const name of ['id_rsa', 'id_ed25519.pub', 'server.pem', 'tls.key', '.env.production', '.credentials.md', 'node_modules']) {
    assert.equal(isDeniedName(name), true, name);
  }
  for (const name of ['envelope.ts', 'keyboard.ts', '.env.example', 'environment.md']) {
    assert.equal(isDeniedName(name), false, name);
  }
});

test('a NUL byte in a path is refused', () => {
  assert.throws(() => workspace.read('src/a.ts\0.png'), /Invalid path/);
});

test('list hides blocked entries and marks folders', () => {
  const listing = workspace.list('.', true).split('\n');
  assert.ok(listing.includes('src/'));
  assert.ok(listing.includes('src/a.ts'));
  assert.ok(listing.includes('.env.example'));
  assert.ok(!listing.includes('.env'));
  assert.ok(!listing.some((entry) => entry.startsWith('.git')));
});

test('read returns the requested line range with a header', () => {
  assert.equal(workspace.read('src/a.ts', 2, 1), '[src/a.ts | lines 2-2 of 3]\ntwo');
});

test('read refuses binary and missing files', () => {
  fs.writeFileSync(path.join(root, 'image.bin'), Buffer.from([0x89, 0, 1, 2]));
  assert.throws(() => workspace.read('image.bin'), /Binary file/);
  assert.throws(() => workspace.read('missing.ts'), /File not found/);
});

test('a declined write leaves the disk untouched', async () => {
  const result = await workspace.write('src/new.ts', 'x', decline);
  assert.match(result, /DECLINED/);
  assert.equal(fs.existsSync(path.join(root, 'src', 'new.ts')), false);
});

test('an approved write creates parent folders and shows the diff first', async () => {
  let request: Parameters<ConfirmWrite>[0] | undefined;
  const result = await workspace.write('docs/notes/b.md', 'hello', async (r) => {
    request = r;
    return true;
  });
  assert.match(result, /created/);
  assert.equal(request?.isNew, true);
  assert.equal(request?.path, 'docs/notes/b.md');
  assert.deepEqual(request?.diff.filter((l) => l.type === 'add').map((l) => l.text), ['hello']);
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'notes', 'b.md'), 'utf8'), 'hello');
});

test('writing identical content asks nothing', async () => {
  let asked = false;
  const result = await workspace.write('src/a.ts', fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8'), async () => {
    asked = true;
    return true;
  });
  assert.match(result, /No change/);
  assert.equal(asked, false);
});

test('a write keeps the file permissions', { skip: process.platform === 'win32' }, async () => {
  const script = path.join(root, 'run.sh');
  fs.writeFileSync(script, 'echo a');
  fs.chmodSync(script, 0o755);
  await workspace.write('run.sh', 'echo b', approve);
  assert.equal(fs.statSync(script).mode & 0o777, 0o755);
});

test('a write replaces a link inside the folder instead of following it', { skip: process.platform === 'win32' }, async () => {
  fs.writeFileSync(path.join(root, 'target.txt'), 'target');
  fs.symlinkSync(path.join(root, 'target.txt'), path.join(root, 'inner-link.txt'));
  await workspace.write('inner-link.txt', 'new', approve);
  assert.equal(fs.readFileSync(path.join(root, 'target.txt'), 'utf8'), 'target');
});

test('edit replaces exactly one occurrence', async () => {
  await workspace.edit('src/a.ts', 'two', 'TWO', approve);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8'), 'one\nTWO\nthree');
});

test('edit refuses missing, repeated and empty text', async () => {
  await assert.rejects(workspace.edit('src/a.ts', 'absent', 'x', approve), /not found/);
  await assert.rejects(workspace.edit('src/a.ts', 'e', 'x', approve), /occurs 3 times/);
  await assert.rejects(workspace.edit('src/a.ts', '', 'x', approve), /must not be empty/);
  await assert.rejects(workspace.edit('src/none.ts', 'a', 'b', approve), /use write_file/);
});

test('a blocked file cannot be written even with approval', async () => {
  await assert.rejects(workspace.write('.env', 'x', approve), /blocked/);
  await assert.rejects(workspace.write('.git/hooks/pre-commit', 'x', approve), /blocked/);
  assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'VENICE_API_KEY=secret');
});

test('Workspace.open refuses a missing folder and a file', () => {
  assert.throws(() => Workspace.open(path.join(base, 'nope')), /Folder not found/);
  assert.throws(() => Workspace.open(path.join(base, 'outside.txt')), /Not a folder/);
});

test('executeWorkspaceTool reports problems as text instead of throwing', async () => {
  assert.match(await executeWorkspaceTool(workspace, 'read_file', '{broken', approve), /not a valid JSON object/);
  assert.match(await executeWorkspaceTool(workspace, 'read_file', '[1]', approve), /not a valid JSON object/);
  assert.match(await executeWorkspaceTool(workspace, 'read_file', '{"path":"../x"}', approve), /^ERROR: .*outside/);
  assert.match(await executeWorkspaceTool(workspace, 'delete_file', '{}', approve), /unknown tool delete_file/);
  assert.match(await executeWorkspaceTool(workspace, 'write_file', '{"path":"a.txt"}', approve), /content is missing/);
});

test('executeWorkspaceTool reports each call and returns its result', async () => {
  const events: string[] = [];
  const result = await executeWorkspaceTool(workspace, 'list_files', '{"path":"src"}', approve, (e) => {
    events.push(`${e.tool}:${e.path}`);
  });
  assert.deepEqual(events, ['list_files:src']);
  assert.match(result, /src\/a\.ts/);
  assert.match(await executeWorkspaceTool(workspace, 'list_files', '', approve), /src\//);
});

test('hidden paths (deny read rules) are left out of listings and cannot be read or written', async () => {
  const local = setup();
  try {
    fs.mkdirSync(path.join(local.root, 'private'));
    fs.writeFileSync(path.join(local.root, 'private', 'plan.md'), 'secret plan');
    local.workspace.hidden = (rel) => (rel === 'private' || rel.startsWith('private/') ? 'rule deny read private' : undefined);
    assert.doesNotMatch(local.workspace.list('.', true), /private/);
    assert.throws(() => local.workspace.read('private/plan.md'), /blocked: rule deny read private/);
    const result = await executeWorkspaceTool(local.workspace, 'write_file', JSON.stringify({ path: 'private/new.md', content: 'x' }), approve);
    assert.match(result, /^ERROR: Access to this path is blocked/);
    assert.equal(fs.existsSync(path.join(local.root, 'private', 'new.md')), false);
  } finally {
    fs.rmSync(local.base, { recursive: true, force: true });
  }
});

test('a refused write tells the model why and changes nothing; onWrite sees only real writes', async () => {
  const local = setup();
  try {
    const changes: unknown[] = [];
    local.workspace.onWrite = (change) => changes.push(change);
    const refused = await local.workspace.write('src/a.ts', 'new', async () => ({ refused: 'the session is in plan mode (read only)' }));
    assert.match(refused, /NOT made: the session is in plan mode \(read only\)\. The file is unchanged\. Do not retry it\./);
    assert.equal(fs.readFileSync(path.join(local.root, 'src', 'a.ts'), 'utf8'), 'one\ntwo\nthree');
    assert.equal(changes.length, 0);
    await local.workspace.write('x/y/z.txt', 'hi', approve);
    assert.deepEqual(changes, [{ path: 'x/y/z.txt', before: null, after: 'hi', createdDirs: ['x', 'x/y'] }]);
  } finally {
    fs.rmSync(local.base, { recursive: true, force: true });
  }
});
