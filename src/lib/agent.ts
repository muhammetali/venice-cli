/**
 * The conversation loop of the interactive session: sends the conversation,
 * streams the reply, runs the file tools the model asks for and sends their
 * results back until the model answers without a tool call.
 */

import { chatCompletionStream } from './api.js';
import type { PermissionMode } from './permissions.js';
import { parseCommandRequest, RUN_COMMAND_TOOL, type CommandRequest } from './shell-command.js';
import { reconstructStreamToolCalls, type StreamToolCallDelta } from './stream-tool-calls.js';
import type { ReasoningEffort } from './structured-output.js';
import {
  executeWorkspaceTool,
  WORKSPACE_TOOLS,
  type ConfirmWrite,
  type Workspace,
  type WorkspaceToolEvent,
} from './workspace.js';
import { messageContentToText, type Message, type MessageContent } from '../types/index.js';

/** The tools that can change things (files, or anything a command does); plan mode does not offer them. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(['edit_file', 'write_file', 'run_command']);

/** The tools the model is offered in `mode`; run_command only when the session can run commands. */
export function toolsForMode(mode: PermissionMode, commands = false) {
  const tools = commands ? [...WORKSPACE_TOOLS, RUN_COMMAND_TOOL] : WORKSPACE_TOOLS;
  return mode === 'plan' ? tools.filter((tool) => !WRITE_TOOLS.has(tool.function.name)) : tools;
}

/** The tool event for a write tool a model called in plan mode anyway; its path is the tool's name. */
export const PLAN_BLOCKED_EVENT = 'plan_blocked';

/** What the model is told when the permission mode changes. */
export const MODE_NOTES: Record<PermissionMode, string> = {
  ask: 'Permission mode: ask. The user approves each write and command.',
  'auto-edit': 'Permission mode: auto-edit. Writes inside the folder are applied without asking, and the user can undo them; commands still need approval. Still say which files you changed.',
  plan: 'Permission mode: plan (read only). You can list and read files, but you cannot write or run commands; those tools are not available. Investigate and propose a plan, and do not claim to have changed any file.',
};

/** Tool rounds allowed for one user message before the loop stops. */
export const MAX_TOOL_ROUNDS = 25;

export type ChatStream = typeof chatCompletionStream;

export type Usage = { prompt_tokens: number; completion_tokens: number };

/** Characters of one tool result kept in the transcript /compact summarises. */
const COMPACT_TOOL_RESULT_CHARS = 2000;
/** The most recent characters of the conversation /compact sends. */
const COMPACT_TRANSCRIPT_CHARS = 200_000;

export const COMPACT_SUMMARY_PREFIX = 'Summary of our conversation so far:';
/** The reply that follows the summary, so the conversation keeps alternating. */
export const COMPACT_ACKNOWLEDGEMENT = 'Understood. I will continue from this summary.';

const COMPACT_SYSTEM_PROMPT = [
  'You summarise a conversation between a user and a coding assistant that works on files in a folder.',
  'Write a summary the assistant can continue from: the goals, decisions made, files read or changed and what changed in them,',
  'open questions and the next steps. Keep file paths, names and exact values. Write in the language the user used.',
  'Answer with the summary only.',
].join(' ');

export class AgentCancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'AgentCancelledError';
  }
}

export interface AgentHooks {
  confirm: ConfirmWrite;
  /** Reply text as it streams in. */
  onText?: (chunk: string) => void;
  /** Called once a round when the model starts reasoning before it answers. */
  onReasoning?: () => void;
  onToolEvent?: (event: WorkspaceToolEvent) => void;
  /** Headers of each successful chat response, which carry rate limits and the balance. */
  onResponseHeaders?: (headers: Headers) => void;
  /**
   * Whether `model` accepts a reasoning effort. When it returns false the
   * effort is kept but not sent, so switching back to a model that has it
   * brings it back. Without the hook the effort is always sent.
   */
  supportsEffort?: (model: string) => boolean;
  /**
   * Runs a command the model asked for (after the session's approval) and
   * returns the tool result. Without it the model is not offered run_command.
   */
  runCommand?: (request: CommandRequest, signal: AbortSignal | undefined) => Promise<string>;
}

export function agentSystemPrompt(root: string, commands = false): string {
  return [
    `You are an assistant working in the folder ${root} through the Venice CLI.`,
    'Use list_files and read_file to see files; never guess what a file contains.',
    'Read a file before changing it. Use edit_file for small changes and write_file for new files or full rewrites.',
    ...(commands
      ? ['Use run_command to run shell commands yourself (git, builds, tests, scripts); do not ask the user to run a command you can run.',
          'Prefer the file tools for reading and changing files. run_command returns stdout and stderr together, so 2>&1 is not needed.',
          'Run one simple command per call where you can: the user allows commands by name, and chained or redirected lines need their approval.',
          'Start servers, emulators, watchers and other commands that keep running with background set to true, and never pipe them into tail or head: the pipe would wait for them to end.',
          'A command in the background sends you its result in a message of its own when it ends; do not wait, sleep or poll for it.']
      : []),
    `By default the user approves every write${commands ? ' and command' : ''}. If one is declined or refused, do not retry it; ask what they want instead.`,
    'The permission mode can change during the conversation; a [Session note] in the user message says so.',
    'Paths are relative to the folder. .env files, keys, credentials, .git and node_modules are not accessible;',
    'do not suggest ways around these limits, such as copying or renaming a blocked file.',
    "Reply in the user's language. Be brief, and say which files you changed.",
  ].join('\n');
}

function abortPromise(signal: AbortSignal | undefined): { promise: Promise<never> | undefined; dispose: () => void } {
  if (signal === undefined) return { promise: undefined, dispose: () => {} };
  let onAbort = () => {};
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new AgentCancelledError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  // Nobody may be waiting when the signal fires; that must not be an unhandled rejection.
  promise.catch(() => {});
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more characters]` : text;
}

/** The conversation as plain text for /compact; tool results are shortened. */
export function compactTranscript(messages: readonly Message[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const text = messageContentToText(message.content);
    if (message.role === 'user') lines.push(`User: ${text}`);
    else if (message.role === 'tool') lines.push(`Tool result: ${truncate(text, COMPACT_TOOL_RESULT_CHARS)}`);
    else {
      if (text) lines.push(`Assistant: ${text}`);
      for (const call of message.tool_calls ?? []) {
        lines.push(`Assistant called ${call.function.name}(${truncate(call.function.arguments, 300)})`);
      }
    }
  }
  const transcript = lines.join('\n\n');
  return transcript.length > COMPACT_TRANSCRIPT_CHARS
    ? `[earlier conversation left out]\n${transcript.slice(-COMPACT_TRANSCRIPT_CHARS)}`
    : transcript;
}

/** A rough token count (four characters a token) for when the API has not reported one yet. */
export function estimateTokens(messages: readonly Message[]): number {
  let characters = 0;
  for (const message of messages) {
    characters += messageContentToText(message.content).length;
    for (const call of message.tool_calls ?? []) characters += call.function.name.length + call.function.arguments.length;
  }
  return Math.ceil(characters / 4);
}

export class Agent {
  model: string;
  /** Reasoning effort sent with every request; undefined leaves it to the model. */
  effort?: ReasoningEffort;
  /** Plan mode takes the write tools away; the other modes are applied by the session's confirm. */
  permissionMode: PermissionMode = 'ask';
  /** The mode the model was last told about (the system prompt describes ask). */
  private toldMode: PermissionMode = 'ask';
  /** Notes for the model, sent with the next user message (e.g. after /undo). */
  private notes: string[] = [];
  private messages: Message[];
  /** Tokens of the last request plus its reply: the size of the context as the API counted it. */
  private reportedContext: number | undefined;
  private readonly workspace: Workspace;
  private readonly hooks: AgentHooks;
  private readonly stream: ChatStream;
  readonly usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };

  constructor(workspace: Workspace, model: string, hooks: AgentHooks, stream: ChatStream = chatCompletionStream) {
    this.workspace = workspace;
    this.model = model;
    this.hooks = hooks;
    this.stream = stream;
    this.messages = [{ role: 'system', content: agentSystemPrompt(workspace.root, hooks.runCommand !== undefined) }];
  }

  get history(): readonly Message[] {
    return this.messages;
  }

  /** The conversation without the system prompt, as saved for /resume. */
  get conversation(): Message[] {
    return this.messages.slice(1);
  }

  /** The effort that goes with a request: none when the model does not support one. */
  get sentEffort(): ReasoningEffort | undefined {
    if (!this.effort) return undefined;
    return this.hooks.supportsEffort?.(this.model) === false ? undefined : this.effort;
  }

  /** Tokens the conversation takes: the API's count after a reply, an estimate before one. */
  get contextTokens(): number {
    return this.reportedContext ?? estimateTokens(this.messages);
  }

  reset(): void {
    this.messages = this.messages.slice(0, 1);
    this.reportedContext = undefined;
    this.toldMode = 'ask';
    this.notes = [];
  }

  /** Adds a note the model reads with the next user message. */
  note(text: string): void {
    this.notes.push(text);
  }

  /** `content` with the pending notes (and a mode change) in front. */
  private withNotes(content: MessageContent): MessageContent {
    const notes = [...this.notes];
    if (this.permissionMode !== this.toldMode) notes.unshift(MODE_NOTES[this.permissionMode]);
    if (notes.length === 0) return content;
    const prefix = notes.map((note) => `[Session note: ${note}]`).join('\n');
    return typeof content === 'string'
      ? `${prefix}\n\n${content}`
      : [{ type: 'text', text: prefix }, ...content];
  }

  /** Continues a saved conversation (without its system prompt) and its token totals. */
  load(conversation: readonly Message[], usage?: Usage): void {
    this.messages = [this.messages[0], ...conversation.filter((message) => message.role !== 'system')];
    this.reportedContext = undefined;
    this.toldMode = 'ask';
    if (usage) {
      this.usage.prompt_tokens = usage.prompt_tokens;
      this.usage.completion_tokens = usage.completion_tokens;
    }
  }

  /**
   * Replaces the conversation with a summary the model writes, so long
   * sessions stop resending every file they read. On an error or a cancel the
   * conversation stays as it was. Returns the summary.
   */
  async compact(signal?: AbortSignal, focus?: string): Promise<string> {
    if (this.messages.length <= 1) throw new Error('There is no conversation to compact yet.');
    if (signal?.aborted) throw new AgentCancelledError();
    const instructions = focus?.trim() ? `\n\nFocus the summary on: ${focus.trim()}` : '';
    const request: Message[] = [
      { role: 'system', content: COMPACT_SYSTEM_PROMPT },
      { role: 'user', content: `${compactTranscript(this.messages)}${instructions}` },
    ];
    const aborted = abortPromise(signal);
    try {
      const { text } = await this.streamRound(aborted.promise, request, false);
      const summary = text.trim();
      if (!summary) throw new Error('The model returned an empty summary; the conversation was kept.');
      this.messages = [
        this.messages[0],
        { role: 'user', content: `${COMPACT_SUMMARY_PREFIX}\n\n${summary}` },
        { role: 'assistant', content: COMPACT_ACKNOWLEDGEMENT },
      ];
      this.reportedContext = undefined;
      return summary;
    } finally {
      aborted.dispose();
    }
  }

  /**
   * Sends one user message and returns the final reply. On an error or a
   * cancel the conversation goes back to how it was before the message, so
   * an unanswered tool call never reaches the next request.
   */
  async send(content: MessageContent, signal?: AbortSignal): Promise<string> {
    const checkpoint = this.messages.length;
    const told = { mode: this.permissionMode, notes: this.notes.length };
    this.messages.push({ role: 'user', content: this.withNotes(content) });
    const aborted = abortPromise(signal);
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const { text, toolCalls } = await this.streamRound(aborted.promise, this.messages, true);
        this.messages.push({
          role: 'assistant',
          content: text,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
        if (toolCalls.length === 0) {
          // Only now are the notes delivered: a failed turn is rolled back with them.
          this.toldMode = told.mode;
          this.notes.splice(0, told.notes);
          return text;
        }

        // One at a time, so approval prompts never overlap.
        for (const call of toolCalls) {
          if (signal?.aborted) throw new AgentCancelledError();
          // A model may still call a tool it was not offered; plan mode holds anyway.
          const blocked = this.permissionMode === 'plan' && WRITE_TOOLS.has(call.function.name);
          if (blocked) this.hooks.onToolEvent?.({ tool: PLAN_BLOCKED_EVENT, path: call.function.name });
          const runCommand = this.hooks.runCommand;
          let request: CommandRequest | string | undefined;
          if (!blocked && runCommand && call.function.name === RUN_COMMAND_TOOL.function.name) request = parseCommandRequest(call.function.arguments);
          const result = blocked
            ? `ERROR: ${call.function.name} is not available in plan mode (read only). Propose the change instead.`
            : request !== undefined && runCommand
              ? typeof request === 'string' ? request : await runCommand(request, signal)
              : await executeWorkspaceTool(
            this.workspace,
            call.function.name,
            call.function.arguments,
            this.hooks.confirm,
            this.hooks.onToolEvent
          );
          this.messages.push({ role: 'tool', tool_call_id: call.id, content: result });
        }
      }
      throw new Error(`The model did not finish within ${MAX_TOOL_ROUNDS} tool rounds; split the request into smaller steps.`);
    } catch (error) {
      this.messages.length = checkpoint;
      throw error;
    } finally {
      aborted.dispose();
    }
  }

  /** One request. A conversation round streams its reply and may call tools; a summary round does neither. */
  private async streamRound(aborted: Promise<never> | undefined, messages: Message[], conversation: boolean) {
    const iterator = this.stream(messages, {
      model: this.model,
      ...(conversation ? { tools: toolsForMode(this.permissionMode, this.hooks.runCommand !== undefined) } : {}),
      venice_parameters: { strip_thinking_response: true },
      ...(this.sentEffort ? { reasoning_effort: this.sentEffort } : {}),
      ...(this.hooks.onResponseHeaders ? { onHeaders: this.hooks.onResponseHeaders } : {}),
    });
    let text = '';
    let reasoningShown = false;
    const deltas: StreamToolCallDelta[] = [];
    try {
      for (;;) {
        const next = aborted ? await Promise.race([iterator.next(), aborted]) : await iterator.next();
        if (next.done) break;
        const chunk = next.value;
        if (conversation && chunk.reasoning_content && !reasoningShown) {
          reasoningShown = true;
          this.hooks.onReasoning?.();
        }
        if (chunk.content) {
          text += chunk.content;
          if (conversation) this.hooks.onText?.(chunk.content);
        }
        if (conversation && chunk.tool_calls) deltas.push(...(chunk.tool_calls as StreamToolCallDelta[]));
        if (chunk.usage) {
          const prompt = chunk.usage.prompt_tokens ?? 0;
          const completion = chunk.usage.completion_tokens ?? 0;
          this.usage.prompt_tokens += prompt;
          this.usage.completion_tokens += completion;
          if (conversation) this.reportedContext = prompt + completion;
        }
        if (chunk.done) break;
      }
    } catch (error) {
      // Closes the HTTP stream once its pending read settles; not awaited so a cancel returns at once.
      void iterator.return(undefined).catch(() => {});
      throw error;
    }
    return { text, toolCalls: reconstructStreamToolCalls(deltas) };
  }
}
