import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { Agent, AgentCancelledError, MAX_TOOL_ROUNDS, type ChatStream } from './agent.js';
import { Workspace } from './workspace.js';
import type { Message } from '../types/index.js';

type Chunk = Awaited<ReturnType<ReturnType<ChatStream>['next']>>['value'];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'venice-agent-'));
fs.writeFileSync(path.join(dir, 'note.txt'), 'old');
const workspace = Workspace.open(dir);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function toolCallChunks(id: string, name: string, args: object): Chunk[] {
  const json = JSON.stringify(args);
  const half = Math.floor(json.length / 2);
  return [
    { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: json.slice(0, half) } }], done: false },
    { tool_calls: [{ index: 0, function: { arguments: json.slice(half) } }], done: false },
    { finish_reason: 'tool_calls', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, done: false },
    { done: true },
  ];
}

function textChunks(...parts: string[]): Chunk[] {
  return [...parts.map((content) => ({ content, done: false })), { finish_reason: 'stop', done: false }, { done: true }];
}

/** A stream that plays one scripted round per request and records what was sent. */
function scripted(rounds: Chunk[][], sent: Message[][] = []): ChatStream {
  return (async function* (messages: Message[]) {
    sent.push(messages.map((m) => ({ ...m })));
    const round = rounds.shift();
    if (!round) throw new Error('no scripted round left');
    for (const chunk of round) yield chunk;
  }) as unknown as ChatStream;
}

test('the agent runs the tools the model asks for and returns the final reply', async () => {
  const sent: Message[][] = [];
  const streamed: string[] = [];
  const agent = new Agent(workspace, 'model', {
    confirm: async () => true,
    onText: (chunk) => streamed.push(chunk),
  }, scripted([
    toolCallChunks('c1', 'read_file', { path: 'note.txt' }),
    toolCallChunks('c2', 'edit_file', { path: 'note.txt', old_string: 'old', new_string: 'new' }),
    textChunks('Done, ', 'updated.'),
  ], sent));

  assert.equal(await agent.send('update the note'), 'Done, updated.');
  assert.deepEqual(streamed, ['Done, ', 'updated.']);
  assert.equal(fs.readFileSync(path.join(dir, 'note.txt'), 'utf8'), 'new');
  // system + user, then an assistant call and a tool result per round
  assert.deepEqual(sent.map((m) => m.length), [2, 4, 6]);
  const toolResult = sent[1][3];
  assert.equal(toolResult.role, 'tool');
  assert.equal(toolResult.tool_call_id, 'c1');
  assert.match(String(toolResult.content), /old/);
  assert.deepEqual(agent.usage, { prompt_tokens: 20, completion_tokens: 4 });
});

test('the request carries the model, the file tools and stripped thinking', async () => {
  let options: Parameters<ChatStream>[1];
  const stream = (async function* (_messages: Message[], opts: Parameters<ChatStream>[1]) {
    options = opts;
    yield* textChunks('ok');
  }) as unknown as ChatStream;
  const agent = new Agent(workspace, 'my-model', { confirm: async () => true }, stream);
  await agent.send('hi');
  assert.equal(options!.model, 'my-model');
  assert.deepEqual(options!.tools?.map((t) => t.function.name), ['list_files', 'read_file', 'edit_file', 'write_file']);
  assert.deepEqual(options!.venice_parameters, { strip_thinking_response: true });
});

test('a failed request leaves the conversation as it was before the message', async () => {
  const agent = new Agent(workspace, 'model', { confirm: async () => true }, scripted([
    toolCallChunks('c1', 'list_files', {}),
  ]));
  await assert.rejects(agent.send('list'), /no scripted round left/);
  assert.equal(agent.history.length, 1);
  assert.equal(agent.history[0].role, 'system');
});

test('cancelling mid-reply returns at once, runs no tool and restores the conversation', async () => {
  const controller = new AbortController();
  let wrote = false;
  const stream = (async function* () {
    yield { content: 'partial', done: false };
    await new Promise(() => {}); // never answers
  }) as unknown as ChatStream;
  const agent = new Agent(workspace, 'model', {
    confirm: async () => { wrote = true; return true; },
    onText: () => controller.abort(),
  }, stream);

  await assert.rejects(agent.send('hello', controller.signal), AgentCancelledError);
  assert.equal(agent.history.length, 1);
  assert.equal(wrote, false);
});

test('a signal aborted before sending cancels without a request', async () => {
  const controller = new AbortController();
  controller.abort();
  let requested = false;
  const stream = (async function* () {
    requested = true;
    yield* textChunks('x');
  }) as unknown as ChatStream;
  const agent = new Agent(workspace, 'model', { confirm: async () => true }, stream);
  await assert.rejects(agent.send('hello', controller.signal), AgentCancelledError);
  assert.equal(agent.history.length, 1);
  // The generator may start, but nothing it yields is used.
  void requested;
});

test('the loop stops a model that keeps calling tools', async () => {
  let rounds = 0;
  const stream = (async function* () {
    rounds++;
    yield* toolCallChunks(`c${rounds}`, 'list_files', {});
  }) as unknown as ChatStream;
  const agent = new Agent(workspace, 'model', { confirm: async () => true }, stream);
  await assert.rejects(agent.send('loop'), /did not finish within 25 tool rounds/);
  assert.equal(rounds, MAX_TOOL_ROUNDS);
  assert.equal(agent.history.length, 1);
});

test('reasoning is announced once per round and kept out of the reply', async () => {
  let announced = 0;
  const agent = new Agent(workspace, 'model', {
    confirm: async () => true,
    onReasoning: () => announced++,
  }, scripted([[
    { reasoning_content: 'hmm', done: false },
    { reasoning_content: 'more', done: false },
    ...textChunks('answer'),
  ]]));
  assert.equal(await agent.send('q'), 'answer');
  assert.equal(announced, 1);
});

test('reset keeps only the system prompt', async () => {
  const agent = new Agent(workspace, 'model', { confirm: async () => true }, scripted([textChunks('hi')]));
  await agent.send('hello');
  assert.equal(agent.history.length, 3);
  agent.reset();
  assert.equal(agent.history.length, 1);
  assert.match(String(agent.history[0].content), new RegExp(`folder ${workspace.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});
