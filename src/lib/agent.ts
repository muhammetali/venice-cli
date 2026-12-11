/**
 * The conversation loop of the interactive session: sends the conversation,
 * streams the reply, runs the file tools the model asks for and sends their
 * results back until the model answers without a tool call.
 */

import { chatCompletionStream } from './api.js';
import { reconstructStreamToolCalls, type StreamToolCallDelta } from './stream-tool-calls.js';
import {
  executeWorkspaceTool,
  WORKSPACE_TOOLS,
  type ConfirmWrite,
  type Workspace,
  type WorkspaceToolEvent,
} from './workspace.js';
import type { Message, MessageContent } from '../types/index.js';

/** Tool rounds allowed for one user message before the loop stops. */
export const MAX_TOOL_ROUNDS = 25;

export type ChatStream = typeof chatCompletionStream;

export type Usage = { prompt_tokens: number; completion_tokens: number };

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
}

export function agentSystemPrompt(root: string): string {
  return [
    `You are an assistant working in the folder ${root} through the Venice CLI.`,
    'Use list_files and read_file to see files; never guess what a file contains.',
    'Read a file before changing it. Use edit_file for small changes and write_file for new files or full rewrites.',
    'The user approves every write. If a write is declined, do not retry it; ask what they want instead.',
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

export class Agent {
  model: string;
  private messages: Message[];
  private readonly workspace: Workspace;
  private readonly hooks: AgentHooks;
  private readonly stream: ChatStream;
  readonly usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };

  constructor(workspace: Workspace, model: string, hooks: AgentHooks, stream: ChatStream = chatCompletionStream) {
    this.workspace = workspace;
    this.model = model;
    this.hooks = hooks;
    this.stream = stream;
    this.messages = [{ role: 'system', content: agentSystemPrompt(workspace.root) }];
  }

  get history(): readonly Message[] {
    return this.messages;
  }

  reset(): void {
    this.messages = this.messages.slice(0, 1);
  }

  /**
   * Sends one user message and returns the final reply. On an error or a
   * cancel the conversation goes back to how it was before the message, so
   * an unanswered tool call never reaches the next request.
   */
  async send(content: MessageContent, signal?: AbortSignal): Promise<string> {
    const checkpoint = this.messages.length;
    this.messages.push({ role: 'user', content });
    const aborted = abortPromise(signal);
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const { text, toolCalls } = await this.streamRound(aborted.promise);
        this.messages.push({
          role: 'assistant',
          content: text,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
        if (toolCalls.length === 0) return text;

        // One at a time, so approval prompts never overlap.
        for (const call of toolCalls) {
          if (signal?.aborted) throw new AgentCancelledError();
          const result = await executeWorkspaceTool(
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

  private async streamRound(aborted: Promise<never> | undefined) {
    const iterator = this.stream(this.messages, {
      model: this.model,
      tools: WORKSPACE_TOOLS,
      venice_parameters: { strip_thinking_response: true },
    });
    let text = '';
    let reasoningShown = false;
    const deltas: StreamToolCallDelta[] = [];
    try {
      for (;;) {
        const next = aborted ? await Promise.race([iterator.next(), aborted]) : await iterator.next();
        if (next.done) break;
        const chunk = next.value;
        if (chunk.reasoning_content && !reasoningShown) {
          reasoningShown = true;
          this.hooks.onReasoning?.();
        }
        if (chunk.content) {
          text += chunk.content;
          this.hooks.onText?.(chunk.content);
        }
        if (chunk.tool_calls) deltas.push(...(chunk.tool_calls as StreamToolCallDelta[]));
        if (chunk.usage) {
          this.usage.prompt_tokens += chunk.usage.prompt_tokens ?? 0;
          this.usage.completion_tokens += chunk.usage.completion_tokens ?? 0;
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
