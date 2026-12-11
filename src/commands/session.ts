/**
 * Interactive session: `venice` with no command (on a terminal) or
 * `venice session`. Keeps one conversation open, works on the files of the
 * current folder with approval for every write, and attaches files named
 * with @path.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { Command } from 'commander';
import { Agent, AgentCancelledError } from '../lib/agent.js';
import { buildUserMessageContent, type ChatAttachments } from '../lib/chat-attachments.js';
import { getDefaultModel, requireApiKey } from '../lib/config.js';
import type { DiffLine } from '../lib/diff.js';
import { getChalk, terminalFilter, terminalSafe } from '../lib/output.js';
import { promptUnavailableReason } from '../lib/prompt.js';
import { isDeniedName, Workspace, type WorkspaceToolEvent } from '../lib/workspace.js';
import type { MessageContent } from '../types/index.js';

const MAX_DIFF_LINES = 80;
const EXIT_CONFIRM_WINDOW_MS = 2000;

const TOOL_LABELS: Record<string, string> = {
  list_files: 'List',
  read_file: 'Read',
  edit_file: 'Edit',
  write_file: 'Write',
};

const ATTACHMENT_KINDS: Record<string, keyof ChatAttachments> = {
  '.png': 'images', '.jpg': 'images', '.jpeg': 'images', '.webp': 'images', '.gif': 'images',
  '.mp3': 'audio', '.wav': 'audio', '.m4a': 'audio', '.flac': 'audio', '.ogg': 'audio', '.aac': 'audio', '.opus': 'audio',
  '.mp4': 'videos', '.mov': 'videos', '.webm': 'videos', '.mkv': 'videos',
};

export const SESSION_HELP = `Commands:
  /help              Show this help
  /new               Start a new conversation (alias /clear)
  /model [id]        Show or change the model for this session
  /usage             Tokens used in this session
  /exit              Quit (alias /quit, or Ctrl+D)

Attach a file or image by writing @path, e.g. "summarise @report.pdf".
The model can list and read files in the folder; every write is shown as a
diff and needs your approval. Ctrl+C cancels the current reply.`;

export type SlashCommand =
  | { kind: 'help' }
  | { kind: 'new' }
  | { kind: 'model'; id?: string }
  | { kind: 'usage' }
  | { kind: 'exit' }
  | { kind: 'unknown'; name: string };

/** The slash command in `line`, or undefined when the line is a message. */
export function parseSlashCommand(line: string): SlashCommand | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return undefined;
  const [name = '', ...rest] = trimmed.slice(1).split(/\s+/);
  switch (name.toLowerCase()) {
    case 'help':
    case '?':
      return { kind: 'help' };
    case 'new':
    case 'clear':
      return { kind: 'new' };
    case 'model':
      return { kind: 'model', id: rest[0] };
    case 'usage':
      return { kind: 'usage' };
    case 'exit':
    case 'quit':
      return { kind: 'exit' };
    default:
      return { kind: 'unknown', name };
  }
}

export type MentionResult = { attachments: ChatAttachments; skipped: string[] };

/**
 * Files named as @path in a message. A mention is only a word that starts
 * with @ (so e-mail addresses are not), and only when the file exists; other
 * mentions stay plain text. Secrets are never attached.
 */
export function collectMentions(
  message: string,
  cwd: string,
  exists: (file: string) => boolean = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true
): MentionResult {
  const attachments: ChatAttachments = { images: [], files: [], audio: [], videos: [] };
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const match of message.matchAll(/(?:^|\s)@(\S+)/g)) {
    const raw = match[1].replace(/[.,;:!?)]+$/, '');
    const expanded = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    const file = path.resolve(cwd, expanded);
    if (seen.has(file) || !exists(file)) continue;
    seen.add(file);
    if (file.split(path.sep).some(isDeniedName)) {
      skipped.push(raw);
      continue;
    }
    attachments[ATTACHMENT_KINDS[path.extname(file).toLowerCase()] ?? 'files'].push(file);
  }
  return { attachments, skipped };
}

function attachmentCount(attachments: ChatAttachments): number {
  return attachments.images.length + attachments.files.length + attachments.audio.length + attachments.videos.length;
}

function ask(rl: readline.Interface, prompt: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const onClose = () => reject(new Error('Input ended'));
    rl.once('close', onClose);
    const done = (answer: string) => {
      rl.off('close', onClose);
      resolve(answer);
    };
    if (signal) {
      if (signal.aborted) {
        rl.off('close', onClose);
        reject(new AgentCancelledError());
        return;
      }
      signal.addEventListener('abort', () => {
        rl.off('close', onClose);
        reject(new AgentCancelledError());
      }, { once: true });
      rl.question(prompt, { signal }, done);
    } else {
      rl.question(prompt, done);
    }
  });
}

function printDiff(diff: DiffLine[]): void {
  const c = getChalk();
  for (const line of diff.slice(0, MAX_DIFF_LINES)) {
    const text = terminalSafe(line.text);
    if (line.type === 'add') console.log(c.green(`+ ${text}`));
    else if (line.type === 'del') console.log(c.red(`- ${text}`));
    else console.log(c.dim(`  ${text}`));
  }
  if (diff.length > MAX_DIFF_LINES) console.log(c.dim(`  ... ${diff.length - MAX_DIFF_LINES} more diff lines`));
}

export async function runSession(options: { dir?: string; model?: string }): Promise<void> {
  const unavailable = promptUnavailableReason();
  if (unavailable) throw new Error(`The interactive session needs a terminal, but ${unavailable}.`);
  requireApiKey();

  const c = getChalk();
  const workspace = Workspace.open(options.dir ?? process.cwd());
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 200 });

  let current: AbortController | undefined;
  let lastInterrupt = 0;
  let writing = false;
  const out = { filter: terminalFilter(process.stdout) };

  const agent = new Agent(workspace, options.model ?? getDefaultModel(), {
    onText: (chunk) => {
      if (!writing) {
        readline.clearLine(process.stdout, 0);
        readline.cursorTo(process.stdout, 0);
        process.stdout.write(`${c.cyan('●')} `);
        writing = true;
      }
      process.stdout.write(out.filter(chunk));
    },
    onReasoning: () => {
      if (!writing) process.stdout.write(c.dim('  thinking...'));
    },
    onToolEvent: (event: WorkspaceToolEvent) => {
      if (writing) process.stdout.write('\n');
      else {
        readline.clearLine(process.stdout, 0);
        readline.cursorTo(process.stdout, 0);
      }
      writing = false;
      console.log(c.dim(`  ${TOOL_LABELS[event.tool] ?? event.tool} ${terminalSafe(event.path)}`));
    },
    confirm: async ({ path: file, isNew, diff }) => {
      console.log(c.bold(`\n${isNew ? 'New file' : 'Change'}: ${terminalSafe(file)}`));
      printDiff(diff);
      const answer = (await ask(rl, c.bold('Apply this change? (y/n) '), current?.signal)).trim().toLowerCase();
      const approved = answer === 'y' || answer === 'yes';
      console.log(approved ? c.green('  applied') : c.red('  declined'));
      return approved;
    },
  });

  rl.on('SIGINT', () => {
    if (current) {
      current.abort();
      return;
    }
    if (rl.line.length > 0) {
      rl.write(null, { ctrl: true, name: 'u' });
      return;
    }
    const now = Date.now();
    if (now - lastInterrupt < EXIT_CONFIRM_WINDOW_MS) {
      rl.close();
      return;
    }
    lastInterrupt = now;
    process.stdout.write(c.dim('\n(Press Ctrl+C again or type /exit to quit)\n'));
    rl.prompt();
  });

  console.log(`${c.bold('Venice')}  ${c.dim('folder')} ${terminalSafe(workspace.root)}  ${c.dim('model')} ${agent.model}`);
  console.log(c.dim('Type a message, /help for commands. Every file write asks for your approval.\n'));

  for (;;) {
    let line: string;
    try {
      line = (await ask(rl, c.bold('> '))).trim();
    } catch {
      break; // Ctrl+D or closed
    }
    if (line === '') continue;

    const command = parseSlashCommand(line);
    if (command) {
      if (command.kind === 'exit') break;
      if (command.kind === 'help') console.log(SESSION_HELP);
      if (command.kind === 'new') {
        agent.reset();
        console.log(c.dim('Started a new conversation.'));
      }
      if (command.kind === 'model') {
        if (command.id) agent.model = command.id;
        console.log(c.dim(`Model: ${agent.model}`));
      }
      if (command.kind === 'usage') {
        console.log(c.dim(`Tokens this session: ${agent.usage.prompt_tokens} in, ${agent.usage.completion_tokens} out`));
      }
      if (command.kind === 'unknown') console.log(c.yellow(`Unknown command /${terminalSafe(command.name)}. Type /help.`));
      continue;
    }

    current = new AbortController();
    writing = false;
    out.filter = terminalFilter(process.stdout);
    try {
      const { attachments, skipped } = collectMentions(line, workspace.root);
      for (const name of skipped) console.log(c.yellow(`  Not attached (blocked file): ${terminalSafe(name)}`));
      const content: MessageContent = attachmentCount(attachments) > 0
        ? await buildUserMessageContent(line, attachments)
        : line;
      for (const kind of ['images', 'files', 'audio', 'videos'] as const) {
        for (const file of attachments[kind]) console.log(c.dim(`  Attached ${terminalSafe(workspace.display(file))}`));
      }
      await agent.send(content, current.signal);
      process.stdout.write('\n\n');
    } catch (error) {
      if (writing) process.stdout.write('\n');
      if (error instanceof AgentCancelledError) console.log(c.dim('  (cancelled)\n'));
      else console.log(c.red(`  Error: ${terminalSafe(error instanceof Error ? error.message : String(error))}\n`));
    } finally {
      current = undefined;
    }
  }

  rl.close();
}

/**
 * `venice` alone on a terminal opens the interactive session, like other AI
 * CLIs. Without a terminal (scripts, pipes) it keeps printing the help.
 */
export function argvWithDefaultCommand(
  argv: readonly string[],
  isTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY)
): string[] {
  return argv.length <= 2 && isTerminal ? [...argv, 'session'] : [...argv];
}

export function registerSessionCommand(program: Command): void {
  program
    .command('session')
    .description('Start an interactive session in the current folder (also: venice with no command)')
    .option('-d, --dir <path>', 'Folder the session works in (default: current folder)')
    .option('-m, --model <id>', 'Model to use (default: the configured default model)')
    .action(async (options: { dir?: string; model?: string }) => {
      await runSession(options);
      process.exit(0);
    });
}
