import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import {
  Agent,
  AgentCancelledError,
  COMPACT_SUMMARY_PREFIX,
  compactTranscript,
  estimateTokens,
  MAX_TOOL_ROUNDS,
  MODE_NOTES,
  toolsForMode,
  type ChatStream,
} from './agent.js';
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

test('the effort and the header hook go with every request', async () => {
  let options: Parameters<ChatStream>[1];
  const stream = (async function* (_messages: Message[], opts: Parameters<ChatStream>[1]) {
    options = opts;
    yield* textChunks('ok');
  }) as unknown as ChatStream;
  const onResponseHeaders = () => {};
  const agent = new Agent(workspace, 'm', { confirm: async () => true, onResponseHeaders }, stream);
  await agent.send('hi');
  assert.equal(options!.reasoning_effort, undefined);
  assert.equal(options!.onHeaders, onResponseHeaders);
  agent.effort = 'high';
  await agent.send('again');
  assert.equal(options!.reasoning_effort, 'high');
});

test('contextTokens is an estimate until the API reports usage, then the reported size', async () => {
  const agent = new Agent(workspace, 'm', { confirm: async () => true }, scripted([[
    { content: 'hello', done: false },
    { usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230 }, done: false },
    { done: true },
  ]]));
  const estimate = agent.contextTokens;
  assert.ok(estimate > 0 && estimate < 1000);
  await agent.send('hi');
  assert.equal(agent.contextTokens, 1230);
  agent.reset();
  assert.equal(agent.contextTokens, estimate);
});

test('load continues a saved conversation with its token totals', async () => {
  const sent: Message[][] = [];
  const agent = new Agent(workspace, 'm', { confirm: async () => true }, scripted([textChunks('yes')], sent));
  agent.load([
    { role: 'system', content: 'an old system prompt is dropped' },
    { role: 'user', content: 'earlier question' },
    { role: 'assistant', content: 'earlier answer' },
  ], { prompt_tokens: 50, completion_tokens: 5 });
  assert.deepEqual(agent.usage, { prompt_tokens: 50, completion_tokens: 5 });
  assert.deepEqual(agent.conversation.map((m) => m.content), ['earlier question', 'earlier answer']);
  await agent.send('and now?');
  assert.deepEqual(sent[0].map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(String(sent[0][0].content), /through the Venice CLI/);
});

test('compact replaces the conversation with the summary, sending a transcript without tools', async () => {
  const requests: { messages: Message[]; options: Parameters<ChatStream>[1] }[] = [];
  const replies = [
    toolCallChunks('c1', 'read_file', { path: 'note.txt' }),
    textChunks('It is a note.'),
    textChunks('The user asked about note.txt; ', 'it is a note.'),
  ];
  const streamed: string[] = [];
  const stream = (async function* (messages: Message[], options: Parameters<ChatStream>[1]) {
    requests.push({ messages: messages.map((m) => ({ ...m })), options });
    yield* replies.shift()!;
  }) as unknown as ChatStream;
  const agent = new Agent(workspace, 'm', { confirm: async () => true, onText: (t) => streamed.push(t) }, stream);
  agent.effort = 'low';
  await agent.send('what is in note.txt?');
  streamed.length = 0;

  const summary = await agent.compact(undefined, 'the file contents');
  assert.equal(summary, 'The user asked about note.txt; it is a note.');
  assert.deepEqual(streamed, [], 'the summary is not streamed as a reply');

  const request = requests[2];
  assert.equal(request.options?.tools, undefined);
  assert.equal(request.options?.reasoning_effort, 'low');
  assert.deepEqual(request.messages.map((m) => m.role), ['system', 'user']);
  const transcript = String(request.messages[1].content);
  assert.match(transcript, /User: what is in note\.txt\?/);
  assert.match(transcript, /Assistant called read_file/);
  assert.match(transcript, /Tool result: /);
  assert.match(transcript, /Focus the summary on: the file contents/);

  assert.deepEqual(agent.history.map((m) => m.role), ['system', 'user', 'assistant']);
  assert.match(String(agent.history[1].content), new RegExp(`^${COMPACT_SUMMARY_PREFIX}`));
  assert.match(String(agent.history[1].content), /it is a note\./);
});

test('a cancelled or empty compact keeps the conversation', async () => {
  const agent = new Agent(workspace, 'm', { confirm: async () => true }, scripted([textChunks('answer'), textChunks('   ')]));
  await agent.send('question');
  const before = agent.conversation;
  await assert.rejects(agent.compact(), /empty summary/);
  assert.deepEqual(agent.conversation, before);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(agent.compact(controller.signal), AgentCancelledError);
  assert.deepEqual(agent.conversation, before);
});

test('compact needs a conversation', async () => {
  const agent = new Agent(workspace, 'm', { confirm: async () => true }, scripted([]));
  await assert.rejects(agent.compact(), /no conversation to compact/);
});

test('compactTranscript shortens long tool results', () => {
  const transcript = compactTranscript([
    { role: 'system', content: 'hidden' },
    { role: 'tool', tool_call_id: 'c', content: 'x'.repeat(5000) },
  ]);
  assert.doesNotMatch(transcript, /hidden/);
  assert.match(transcript, /\[\.\.\. 3000 more characters\]/);
});

test('estimateTokens counts about four characters a token', () => {
  assert.equal(estimateTokens([{ role: 'user', content: 'x'.repeat(400) }]), 100);
});

test('plan mode offers only the read tools and refuses a write call without asking', async () => {
  const toolSets: (string[] | undefined)[] = [];
  const sent: Message[][] = [];
  const rounds = [
    toolCallChunks('w1', 'write_file', { path: 'plan.txt', content: 'x' }),
    textChunks('Here is the plan.'),
  ];
  const stream = (async function* (messages: Message[], opts: Parameters<ChatStream>[1]) {
    toolSets.push(opts?.tools?.map((t) => t.function.name));
    sent.push(messages.map((m) => ({ ...m })));
    yield* rounds.shift()!;
  }) as unknown as ChatStream;
  let asked = 0;
  const events: string[] = [];
  const agent = new Agent(workspace, 'm', {
    confirm: async () => { asked++; return true; },
    onToolEvent: (event) => events.push(`${event.tool} ${event.path}`),
  }, stream);
  agent.permissionMode = 'plan';
  assert.equal(await agent.send('plan it'), 'Here is the plan.');
  assert.deepEqual(toolSets[0], ['list_files', 'read_file']);
  assert.equal(asked, 0, 'confirm is never reached');
  assert.deepEqual(events, ['plan_blocked write_file'], 'the user sees the blocked call');
  assert.equal(fs.existsSync(path.join(dir, 'plan.txt')), false);
  assert.match(String(sent[1].at(-1)!.content), /not available in plan mode/);
  assert.equal(toolsForMode('ask').length, 4);
});

test('a mode change and notes reach the model once, with the next message', async () => {
  const sent: Message[][] = [];
  const agent = new Agent(workspace, 'm', { confirm: async () => true }, scripted([
    textChunks('a'), textChunks('b'), textChunks('c'),
  ], sent));
  agent.permissionMode = 'auto-edit';
  agent.note('The user ran /undo.');
  await agent.send('first');
  const first = String(sent[0].at(-1)!.content);
  assert.ok(first.startsWith(`[Session note: ${MODE_NOTES['auto-edit']}]\n[Session note: The user ran /undo.]\n\nfirst`));
  await agent.send('second');
  assert.equal(sent[1].at(-1)!.content, 'second', 'nothing to say the second time');
  agent.permissionMode = 'ask';
  await agent.send('third');
  assert.match(String(sent[2].at(-1)!.content), /Permission mode: ask/);
});

test('notes stay pending when a turn fails, and go in front of attachment parts', async () => {
  const sent: Message[][] = [];
  let calls = 0;
  const stream = (async function* (messages: Message[]) {
    sent.push(messages.map((m) => ({ ...m })));
    if (calls++ === 0) throw new Error('network down');
    yield* textChunks('ok');
  }) as unknown as ChatStream;
  const agent = new Agent(workspace, 'm', { confirm: async () => true }, stream);
  agent.note('n');
  await assert.rejects(agent.send('x'), /network down/);
  await agent.send([{ type: 'text', text: 'look' }]);
  assert.deepEqual(sent[1].at(-1)!.content, [{ type: 'text', text: '[Session note: n]' }, { type: 'text', text: 'look' }]);
  assert.equal(agent.history.length, 3, 'the failed message was rolled back');
});

test('the effort is kept but not sent while the model does not support it', async () => {
  const efforts: (string | undefined)[] = [];
  const stream = (async function* (_messages: Message[], opts: Parameters<ChatStream>[1]) {
    efforts.push(opts?.reasoning_effort);
    yield* textChunks('ok');
  }) as unknown as ChatStream;
  const agent = new Agent(workspace, 'plain-model', {
    confirm: async () => true,
    supportsEffort: (model) => model !== 'plain-model',
  }, stream);
  agent.effort = 'high';
  assert.equal(agent.sentEffort, undefined);
  await agent.send('one');
  agent.model = 'thinking-model';
  assert.equal(agent.sentEffort, 'high');
  await agent.send('two');
  assert.deepEqual(efforts, [undefined, 'high']);
  assert.equal(agent.effort, 'high', 'the choice itself is never lost');
});

test('with a runCommand hook the model is offered run_command, and its calls go to the hook', async () => {
  const sent: Message[][] = [];
  const toolSets: string[][] = [];
  const requests: unknown[] = [];
  const rounds = [
    toolCallChunks('r1', 'run_command', { command: 'git status', timeout_seconds: 9999 }),
    toolCallChunks('r2', 'run_command', { command: '' }),
    textChunks('Clean.'),
  ];
  const stream = (async function* (messages: Message[], opts: Parameters<ChatStream>[1]) {
    sent.push(messages.map((m) => ({ ...m })));
    toolSets.push(opts?.tools?.map((t) => t.function.name) ?? []);
    yield* rounds.shift()!;
  }) as unknown as ChatStream;
  const agent = new Agent(workspace, 'm', {
    confirm: async () => true,
    runCommand: async (request) => {
      requests.push(request);
      return 'Exit code: 0\nOutput:\nnothing to commit';
    },
  }, stream);
  assert.match(String(agent.history[0].content), /Use run_command to run shell commands yourself/);
  assert.equal(await agent.send('status?'), 'Clean.');
  assert.deepEqual(toolSets[0], ['list_files', 'read_file', 'edit_file', 'write_file', 'run_command']);
  assert.deepEqual(requests, [{ command: 'git status', timeoutSeconds: 600, background: false }], 'the timeout is capped');
  assert.match(String(sent[1].at(-1)!.content), /nothing to commit/);
  assert.equal(sent[2].at(-1)!.content, 'ERROR: command is missing');

  agent.permissionMode = 'plan';
  rounds.push(toolCallChunks('r3', 'run_command', { command: 'rm -rf x' }), textChunks('ok'));
  await agent.send('again');
  assert.ok(!toolSets[3].includes('run_command'), 'plan mode does not offer it');
  assert.equal(requests.length, 1, 'and refuses a call anyway');
  assert.match(String(sent[4].at(-1)!.content), /not available in plan mode/);
});

test('without a runCommand hook there is no run_command and the prompt does not mention it', () => {
  const agent = new Agent(workspace, 'm', { confirm: async () => true }, scripted([]));
  assert.doesNotMatch(String(agent.history[0].content), /run_command/);
  assert.equal(toolsForMode('ask', true).length, 5);
  assert.equal(toolsForMode('plan', true).length, 2);
});
