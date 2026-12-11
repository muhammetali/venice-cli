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
import { setTimeout as delay } from 'node:timers/promises';
import { Command } from 'commander';
import type { ApiKeyRateLimits } from '../lib/account-api.js';
import { Agent, AgentCancelledError, COMPACT_ACKNOWLEDGEMENT, COMPACT_SUMMARY_PREFIX } from '../lib/agent.js';
import { listModels } from '../lib/api.js';
import { buildUserMessageContent, type ChatAttachments } from '../lib/chat-attachments.js';
import { getDefaultModel, requireApiKey, setConfigValue } from '../lib/config.js';
import type { DiffLine } from '../lib/diff.js';
import { getChalk, terminalFilter, terminalSafe } from '../lib/output.js';
import { promptUnavailableReason } from '../lib/prompt.js';
import {
  findSession,
  listSessions,
  loadSession,
  loadSessionSettings,
  newSessionId,
  saveSession,
  saveSessionSettings,
  sessionTitle,
  type SessionRecord,
  type SessionSettings,
} from '../lib/session-store.js';
import {
  DISABLE_BRACKETED_PASTE,
  ENABLE_BRACKETED_PASTE,
  PasteCollector,
  pasteInsertion,
  PasteStore,
} from '../lib/paste.js';
import {
  backgroundNote,
  commandBackgroundResult,
  finishedNote,
  formatElapsed,
  formatJobs,
  jobResultsMessage,
  leftRunning,
  readProcesses,
  repliesWhenDone,
  ShellJobs,
  tailLines,
  type BackgroundReason,
  type ShellJob,
} from '../lib/shell-jobs.js';
import {
  describeResult,
  parseShellLine,
  runShellCommand,
  shellNote,
  startShellCommand,
  commandResult,
  type CommandRequest,
  type ShellResult,
  SudoDialog,
  TOUCH_ID_TIP,
  touchIdForSudo,
  usesSudo,
} from '../lib/shell-command.js';
import { BottomPanel, promptRule, SilentOutput } from '../lib/bottom-panel.js';
import { commandName, FORK_COMMAND } from '../lib/self-update.js';
import { readForkVersion } from '../lib/fork-version.js';
import {
  apiKeyHint,
  balancesOf,
  contextPercent,
  displayWidth,
  fetchAccountLimits,
  formatStatusBar,
  formatTokens,
  limitsForModel,
  parseRateLimitHeaders,
  readGitInfo,
  type Painter,
  type RateLimitSnapshot,
} from '../lib/status-line.js';
import { PassThrough } from 'node:stream';
import {
  argumentHint,
  completeSlashLine,
  MAX_SUGGESTIONS,
  menuKey,
  menuWindow,
  newMenuState,
  parseSlashCommand,
  pickerSelection,
  pickerStart,
  SESSION_HELP,
  SETTING_KEYS,
  slashSuggestions,
  type MenuKey,
  type SettingKey,
  type SlashCommand,
  type SuggestionContext,
} from '../lib/slash-commands.js';
import {
  formatRule,
  loadPermissionRules,
  nextPermissionMode,
  parsePermissionMode,
  parsePermissionsCommand,
  PERMISSION_MODE_DESCRIPTIONS,
  PermissionPolicy,
  PERMISSIONS_USAGE,
  savePermissionRules,
  type PermissionMode,
  type PermissionRule,
} from '../lib/permissions.js';
import { REASONING_EFFORTS, type ReasoningEffort } from '../lib/structured-output.js';
import { describeUndo, UndoJournal } from '../lib/undo.js';
import { isDeniedName, Workspace, type WorkspaceToolEvent } from '../lib/workspace.js';
import type { MessageContent, Model } from '../types/index.js';

const MAX_DIFF_LINES = 80;
const SESSION_FLAGS = new Set(['-c', '--continue', '-r', '--resume', '-d', '--dir', '-m', '--model']);
const EXIT_CONFIRM_WINDOW_MS = 2000;

const TOOL_LABELS: Record<string, string> = {
  plan_blocked: 'Blocked in plan mode:',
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

const RESUME_LIST_LENGTH = 10;
const MODEL_LIST_LENGTH = 30;
const GIT_INFO_TTL_MS = 5000;
const MENU_LABEL_WIDTH = 24;
/** Lines of a background job's output /jobs <n> shows. */
const JOB_TAIL_LINES = 40;
/** How long output may stay open after the shell exited before the command counts as left running. */
const LEFT_RUNNING_GRACE_MS = 500;
/** How often a running command's process group is checked for a process it left running. */
const LEFT_RUNNING_CHECK_MS = 1000;
/** Checks in a row that must find one before the command goes to the background. */
const LEFT_RUNNING_CHECKS = 2;

export { parseSlashCommand, SESSION_HELP, type SlashCommand } from '../lib/slash-commands.js';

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

/** `level` as a reasoning effort; "default" (or "off") leaves it to the model. */
export function parseEffort(level: string): ReasoningEffort | undefined {
  const value = level.trim().toLowerCase();
  if (value === 'default' || value === 'off' || value === 'auto') return undefined;
  if (REASONING_EFFORTS.includes(value as ReasoningEffort)) return value as ReasoningEffort;
  throw new Error(`Unknown effort "${level}". Use one of: ${REASONING_EFFORTS.join(', ')}, default`);
}

function parseSwitch(value: string, key: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (['on', 'true', 'yes', '1'].includes(normalized)) return true;
  if (['off', 'false', 'no', '0'].includes(normalized)) return false;
  throw new Error(`Use on or off for ${key}.`);
}

export type SettingChange =
  | { key: 'model'; value: string }
  | { key: 'effort'; value: ReasoningEffort | undefined }
  | { key: 'mode'; value: PermissionMode }
  | { key: 'statusline' | 'autosave' | 'shellreply'; value: boolean };

/** The change `/settings <key> <value>` asks for. */
export function parseSettingChange(key: string, value: string | undefined): SettingChange {
  if (!(SETTING_KEYS as readonly string[]).includes(key)) {
    throw new Error(`Unknown setting "${key}". Settings: ${SETTING_KEYS.join(', ')}`);
  }
  if (value === undefined || value.trim() === '') throw new Error(`Give a value: /settings ${key} <value>`);
  switch (key) {
    case 'model':
      return { key, value: value.trim() };
    case 'effort':
      return { key, value: parseEffort(value) };
    case 'mode':
      return { key, value: parsePermissionMode(value) };
    default:
      return { key: key as 'statusline' | 'autosave' | 'shellreply', value: parseSwitch(value, key) };
  }
}

/** The line under the prompt while auto-edit or plan is on, as in other AI CLIs. */
export function modeHint(mode: PermissionMode, columns: number, paint: Painter = getChalk() as unknown as Painter): string {
  const text = mode === 'auto-edit' ? '⏵⏵ auto-edit on' : mode === 'plan' ? '⏸ plan mode on (read only)' : 'ask mode';
  const tone = mode === 'auto-edit' ? paint.yellow : mode === 'plan' ? paint.magenta : paint.dim;
  const hint = ' (shift+tab to cycle)';
  // Cut the plain text, never a coloured one: a cut escape code would leak.
  return displayWidth(text + hint) <= columns ? `${tone(text)}${paint.dim(hint)}` : tone(cutToWidth(text, columns));
}

/** "just now", "5m ago", "3h ago", "2d ago", or the date for anything older than a week. */
export function relativeTime(iso: string, now = Date.now()): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return 'unknown time';
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return iso.slice(0, 10);
}

/** "5m ago, 3 messages, 1a2b3c4d": how old and how long a saved session is. */
export function sessionDetail(session: SessionRecord, now = Date.now()): string {
  const count = session.messages.filter((message) => message.role === 'user').length;
  const plural = count === 1 ? 'message' : 'messages';
  return `${relativeTime(session.updatedAt, now)}, ${count} ${plural}, ${session.id.slice(0, 8)}`;
}

/** The numbered list /resume prints. */
export function formatSessionList(sessions: readonly SessionRecord[], now = Date.now()): string[] {
  return sessions.map((session, index) => `${String(index + 1).padStart(2)}. ${session.title}  (${sessionDetail(session, now)})`);
}

/** "ctx 256k, effort, vision": what /model shows next to a model. */
export function modelNotes(model: Model): string {
  const context = modelContext(model);
  return [
    context ? `ctx ${formatTokens(context)}` : undefined,
    supportsEffort(model) ? 'effort' : undefined,
    model.model_spec?.capabilities?.supportsVision ? 'vision' : undefined,
  ].filter(Boolean).join(', ');
}

function cutToWidth(text: string, width: number): string {
  if (displayWidth(text) <= width) return text;
  let cut = '';
  for (const char of text) {
    if (displayWidth(cut + char) > width - 1) break;
    cut += char;
  }
  return `${cut}…`;
}

/**
 * The menu under the prompt: the highlighted entry marked, descriptions
 * dimmed, every line within `columns`. A list longer than `rows` shows the
 * part around the highlight and a line saying where it is.
 */
export function formatMenu(
  suggestions: readonly { label: string; description?: string }[],
  columns: number,
  paint: Pick<Painter, 'cyan' | 'dim'>,
  selected = 0,
  rows = MAX_SUGGESTIONS
): string[] {
  const { start, end } = menuWindow(suggestions.length, selected, rows);
  const shownItems = suggestions.slice(start, end);
  const labelWidth = Math.min(MENU_LABEL_WIDTH, Math.max(0, ...shownItems.map((item) => displayWidth(item.label))));
  const lines = shownItems.map((item, offset) => {
    const index = start + offset;
    const label = cutToWidth(item.label, Math.max(1, Math.min(labelWidth, columns - 2)));
    const padded = label + ' '.repeat(Math.max(0, labelWidth - displayWidth(label)));
    const room = columns - 2 - labelWidth - 2;
    const description = item.description && room >= 8 ? cutToWidth(item.description, room) : '';
    const highlighted = index === Math.min(selected, suggestions.length - 1);
    const shown = highlighted ? paint.cyan(padded) : padded;
    return `${highlighted ? paint.cyan('❯ ') : '  '}${shown}${description ? `  ${paint.dim(description)}` : ''}`;
  });
  if (suggestions.length > shownItems.length) {
    const position = Math.min(selected, suggestions.length - 1) + 1;
    lines.push(paint.dim(cutToWidth(`  ${position}/${suggestions.length} · ↑↓ more · type to filter`, columns)));
  }
  return lines;
}

/** The last reply of a resumed conversation (or its summary, after /compact), shortened to a few lines. */
export function lastReplyPreview(session: SessionRecord, maxLines = 4): string | undefined {
  const last = [...session.messages].reverse().find((message) => message.role === 'assistant' && String(message.content).trim());
  if (!last) return undefined;
  let text = String(last.content).trim();
  if (text === COMPACT_ACKNOWLEDGEMENT) {
    const summary = session.messages.find((message) => String(message.content).startsWith(COMPACT_SUMMARY_PREFIX));
    if (summary) text = String(summary.content).trim();
  }
  const lines = text.split('\n');
  return lines.length > maxLines ? `${lines.slice(0, maxLines).join('\n')}\n...` : lines.join('\n');
}

function ask(rl: readline.Interface, prompt: string, signal?: AbortSignal, onSubmit?: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const onClose = () => reject(new Error('Input ended'));
    rl.once('close', onClose);
    const done = (answer: string) => {
      rl.off('close', onClose);
      onSubmit?.();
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

export interface SessionOptions {
  dir?: string;
  model?: string;
  /** Continue the most recent saved session of the folder. */
  continue?: boolean;
  /** Continue the saved session with this id (or start of an id). */
  resume?: string;
}

function modelContext(model: Model | undefined): number | undefined {
  const value = model?.model_spec?.availableContextTokens;
  return typeof value === 'number' && value > 0 ? value : undefined;
}

function supportsEffort(model: Model | undefined): boolean {
  return model?.model_spec?.capabilities?.supportsReasoningEffort === true;
}

/** Whether the catalog says a model takes a reasoning effort; unknown when the catalog did not load or lacks it. */
export type EffortSupport = 'yes' | 'no' | 'unknown';

export function effortSupport(model: Model | undefined): EffortSupport {
  if (!model) return 'unknown';
  return supportsEffort(model) ? 'yes' : 'no';
}

/**
 * What /effort prints: the effort in use and, depending on what the catalog
 * says about the model, the levels or why there are none. The first line is
 * the headline, the rest are hints.
 */
export function describeEffort(input: {
  model: string;
  effort: ReasoningEffort | undefined;
  support: EffortSupport;
  /** Other models in the catalog that take an effort. */
  supporting: readonly string[];
}): string[] {
  const levels = `Levels: ${REASONING_EFFORTS.join(', ')}, default. Set it with /effort <level>.`;
  if (input.support === 'no') {
    const kept = input.effort ? ` Your choice (${input.effort}) is kept and comes back with a model that has it.` : '';
    const others = input.supporting.length > 0
      ? `Models with reasoning effort: ${input.supporting.slice(0, 5).join(', ')}${input.supporting.length > 5 ? ', ...' : ''}.`
      : undefined;
    return [
      'Effort: n/a',
      `${input.model} does not support reasoning effort (from the model list), so none is sent.${kept}`,
      ...(others ? [others] : []),
    ];
  }
  if (input.support === 'unknown') {
    return [
      `Effort: ${input.effort ?? 'default'}`,
      levels,
      `Whether ${input.model} supports it is unknown (the model list is not available); the level is sent as chosen.`,
    ];
  }
  return [
    `Effort: ${input.effort ?? 'default'}`,
    levels,
    `${input.model} supports reasoning effort; how much each level changes is up to the model.`,
  ];
}

export async function runSession(options: SessionOptions): Promise<void> {
  const unavailable = promptUnavailableReason();
  if (unavailable) throw new Error(`The interactive session needs a terminal, but ${unavailable}.`);
  const apiKey = requireApiKey();

  const c = getChalk();
  const settings: SessionSettings = loadSessionSettings();

  let resumed: SessionRecord | undefined;
  if (options.resume) {
    resumed = loadSession(options.resume) ?? findSession(listSessions(), options.resume);
    if (!resumed) throw new Error(`No saved session "${options.resume}". Open a session and type /resume to list them.`);
  }
  const workspace = Workspace.open(options.dir ?? resumed?.root ?? process.cwd());
  let continueNote: string | undefined;
  if (options.continue && !resumed) {
    resumed = listSessions({ root: workspace.root })[0];
    if (!resumed) continueNote = 'No saved session in this folder yet; starting a new one.';
  }

  let catalog: Model[] | undefined;
  let recentSessions: SessionRecord[] | undefined;
  /** The sessions /resume lists and numbers: the folder's newest, without this one. Cached while the prompt is open. */
  const resumableSessions = (): SessionRecord[] => {
    recentSessions ??= listSessions({ root: workspace.root })
      .filter((session) => session.id !== sessionId)
      .slice(0, RESUME_LIST_LENGTH);
    return recentSessions;
  };
  const usableModels = () => (catalog ?? []).filter((model) => model.model_spec?.capabilities?.supportsFunctionCalling !== false);
  /** The saved settings as /settings shows them: the one source for its list and its picker. */
  function settingValues(): Record<SettingKey, string> {
    return {
      model: getDefaultModel(),
      effort: settings.effort ?? 'default',
      mode: settings.mode ?? 'ask',
      statusline: settings.statusline ? 'on' : 'off',
      autosave: settings.autosave ? 'on' : 'off',
      shellreply: settings.shellreply === false ? 'off' : 'on',
    };
  }
  /** Everything the menu and the pickers offer comes from here and from the command table. */
  const suggestionContext = (): SuggestionContext => ({
    models: usableModels().map((model) => model.id),
    get modelNotes() {
      return Object.fromEntries(usableModels().map((model) => [model.id, modelNotes(model)]));
    },
    get sessions() {
      const now = Date.now();
      return resumableSessions().map((session) => ({ title: session.title, detail: sessionDetail(session, now) }));
    },
    effortSupported: effortSupport(modelInfo(agent.model)) !== 'no',
    current: { model: agent.model, effort: agent.effort ?? 'default', mode: policy.mode, settings: settingValues() },
    rules: policy.rules.map(formatRule),
    jobs: jobs.background().map((job) => ({ id: job.id, command: job.command, running: job.result === undefined })),
  });

  // Keys reach readline through this stream, so the menu can take Up, Down,
  // Tab, Enter and Escape for itself while it is open.
  const keys = new PassThrough({ encoding: 'utf8' });
  // On a terminal the bottom panel draws the line; readline only edits it.
  const tty = Boolean(process.stdout.isTTY);
  let panel: BottomPanel | undefined;
  /** A question (the main prompt or an approval) is open. */
  let questionOpen = false;
  /** The !command running in the foreground: Ctrl+C stops it, Ctrl+B sends it to the background. */
  let foreground: { stop: () => void; background: () => void; startedAt: number; backgroundAt?: number } | undefined;
  /** Results of the model's background commands that the model has not had yet. */
  const jobReplies: string[] = [];
  /** Aborts the empty main prompt, so a job result can go to the model at once. */
  let idlePrompt: AbortController | undefined;
  const jobs = new ShellJobs();
  let inputPrompt = '> ';
  const rl = readline.createInterface({
    input: keys,
    output: tty ? new SilentOutput(process.stdout) : process.stdout,
    terminal: true,
    historySize: 200,
    completer: (line: string) => completeSlashLine(line, suggestionContext()),
  });
  const menu = newMenuState();
  let menuActive = false;
  /** A picker is open: the line was started for the user, Enter takes the highlighted choice and Escape clears it. */
  let picking = false;
  /** The line the next prompt starts with (a picker). */
  let startLine: string | undefined;
  const clearLine = () => {
    rl.write(null, { ctrl: true, name: 'e' });
    rl.write(null, { ctrl: true, name: 'u' });
  };
  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  // Bracketed paste: a pasted newline must not submit the prompt.
  const pastes = new PasteStore();
  const collector = new PasteCollector();
  const disablePaste = () => {
    if (process.stdout.isTTY) process.stdout.write(DISABLE_BRACKETED_PASTE);
  };
  if (process.stdout.isTTY) process.stdout.write(ENABLE_BRACKETED_PASTE);
  process.on('exit', disablePaste);
  const onStdinKey = (text: string | undefined, key: MenuKey & { sequence?: string } | undefined) => {
    const sequence = key?.sequence ?? text;
    if (sequence === undefined) return;
    // The terminal's answer to the panel's cursor position question.
    const report = /^\x1b\[(\d+);(\d+)R$/.exec(sequence);
    if (report && panel?.cursorReport(Number(report[1]), Number(report[2]))) return;
    if (foreground) {
      if (key?.ctrl && key.name === 'c') foreground.stop();
      else if (key?.ctrl && key.name === 'b') foreground.background();
      return; // the command has no keyboard; nothing else is typed while it runs
    }
    // While a reply is written only Ctrl+C counts (it stops the reply).
    if (panel && !questionOpen && !(key?.ctrl && key.name === 'c')) return;
    const pasted = collector.key(key?.name, sequence);
    if (pasted === 'taken') return;
    if (pasted) {
      // Several lines become a placeholder at the main prompt, expanded on submit.
      const insert = pasteInsertion(pasted.text, menuActive ? pastes : undefined);
      if (insert) rl.write(insert);
      panel?.render();
      return;
    }
    if (menuActive && key?.name === 'tab' && key.shift) {
      setMode(nextPermissionMode(policy.mode));
      panel?.render();
      return;
    }
    if (picking && key?.name === 'escape') {
      // Leaving a picker leaves nothing behind.
      picking = false;
      Object.assign(menu, newMenuState());
      clearLine();
      panel?.render();
      return;
    }
    const items = menuActive ? slashSuggestions(rl.line, suggestionContext()) : [];
    const action = menuActive ? menuKey(menu, key ?? {}, rl.line, items) : { type: 'pass' as const };
    // In a picker Enter always takes the highlighted choice, also after typing to filter or after a step.
    const keepPicking = () => {
      if (picking) menu.moved = true;
    };
    // A new step of a picker starts on the value in use.
    const startStep = () => {
      if (picking) menu.selected = pickerSelection(slashSuggestions(rl.line, suggestionContext()));
    };
    if (action.type === 'pass') {
      keys.write(sequence);
      keepPicking();
      return;
    }
    if (action.type === 'fill' || action.type === 'submit') {
      clearLine();
      rl.write(action.line);
    }
    if (action.type === 'submit') rl.write(null, { name: 'return' });
    else {
      if (action.type === 'fill') {
        keepPicking();
        startStep();
      }
      panel?.render();
    }
  };
  process.stdin.on('keypress', onStdinKey);
  process.stdin.resume();

  let current: AbortController | undefined;
  let lastInterrupt = 0;
  let writing = false;
  const out = { filter: terminalFilter(process.stdout) };

  let limits: RateLimitSnapshot = {};
  const keyHint = apiKeyHint(apiKey);
  const keySource = process.env.VENICE_API_KEY ? 'the VENICE_API_KEY environment variable' : '~/.venice/config.json';

  // Fetched behind the prompt; the status line fills in when they arrive.
  const catalogReady = listModels({ showSpinner: false, type: 'text' })
    .then((models) => { catalog = models; })
    .catch(() => {});
  void fetchAccountLimits()
    .then((account) => { limits = { ...balancesOf(account), ...limits }; })
    .catch(() => {});
  const modelInfo = (id: string) => catalog?.find((model) => model.id === id);

  /** Ends the reply being written (or the "thinking..." line) before something else is printed. */
  const endReplyLine = () => {
    if (writing) process.stdout.write('\n');
    else {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
    }
    writing = false;
  };

  const agent = new Agent(workspace, options.model ?? resumed?.model ?? getDefaultModel(), {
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
      endReplyLine();
      console.log(c.dim(`  ${TOOL_LABELS[event.tool] ?? event.tool} ${terminalSafe(event.path)}`));
    },
    onResponseHeaders: (headers) => {
      limits = { ...limits, ...parseRateLimitHeaders(headers) };
    },
    supportsEffort: (id) => effortSupport(modelInfo(id)) !== 'no',
    runCommand: (request, signal) => runModelCommand(request, signal),
    confirm: async ({ path: file, isNew, diff }) => {
      const verdict = policy.decideWrite(file);
      if (verdict.decision === 'deny') {
        console.log(c.yellow(`  Not written: ${terminalSafe(file)} (${verdict.reason})`));
        return { refused: verdict.reason };
      }
      console.log(c.bold(`\n${isNew ? 'New file' : 'Change'}: ${terminalSafe(file)}`));
      printDiff(diff);
      if (verdict.decision === 'allow') {
        console.log(c.green(`  applied (${verdict.reason}; /undo reverts it)`));
        return true;
      }
      const answer = (await question('Apply this change? (y)es, (n)o, (a)lways for this file ', current?.signal)).trim().toLowerCase();
      if (answer === 'a' || answer === 'always') {
        policy.allowedThisSession.add(file);
        console.log(c.green('  applied; this file will not ask again in this session'));
        return true;
      }
      const approved = answer === 'y' || answer === 'yes';
      console.log(approved ? c.green('  applied') : c.red('  declined'));
      return approved;
    },
  });
  agent.effort = resumed ? resumed.effort : settings.effort;

  // What the model may do: the mode (Shift+Tab), the folder's saved rules and
  // this session's "always" answers. /undo reverts a turn's writes.
  const policy = new PermissionPolicy(settings.mode ?? 'ask', loadPermissionRules(workspace.root));
  const setMode = (mode: PermissionMode) => {
    policy.mode = mode;
    agent.permissionMode = mode;
  };
  setMode(policy.mode);
  workspace.hidden = (rel) => {
    const rule = policy.readDenial(rel);
    return rule ? `the permission rule "${formatRule(rule)}"` : undefined;
  };
  const journal = new UndoJournal(workspace);
  workspace.onWrite = (change) => journal.record(change);

  let git: { branch?: string; dirty?: boolean } = {};
  let gitReadAt = 0;
  const paint = c as unknown as Painter;
  const statusLines = (columns: number) => formatStatusBar({
    model: agent.model,
    contextTokens: agent.contextTokens,
    contextLimit: modelContext(modelInfo(agent.model)),
    effort: agent.effort,
    effortSupported: effortSupport(modelInfo(agent.model)) !== 'no',
    mode: policy.mode,
    keyHint,
    limits,
    folder: path.basename(workspace.root),
    ...git,
  }, columns, paint);
  // The prompt box, the menu and the status bar stay on the bottom rows;
  // the conversation scrolls above them.
  const shellHint = () => (settings.shellreply === false
    ? ' · runs in this folder; the model reads the output with your next message'
    : ' · runs in this folder; the model reads the output and replies');
  if (tty) {
    panel = new BottomPanel(process.stdout, {
      input: () => (questionOpen ? { prompt: inputPrompt, line: rl.line, cursor: rl.cursor } : { prompt: '> ', line: '', cursor: 0 }),
      parts: (columns, active) => {
        const extra: string[] = [];
        if (active && menuActive) {
          const typed = rl.line;
          const items = menu.dismissed ? [] : slashSuggestions(typed, suggestionContext());
          const hint = items.length === 0 ? argumentHint(typed, suggestionContext()) : undefined;
          if (items.length > 0) {
            extra.push(...formatMenu(items, columns, paint, menu.selected));
            if (picking) extra.push(c.dim(cutToWidth('  enter picks · esc cancels', columns)));
          } else if (hint) extra.push(cutToWidth(c.cyan(hint) + c.dim(picking ? ' · esc cancels' : ''), columns));
          else if (typed.trimStart().startsWith('!')) extra.push(cutToWidth(c.cyan('! shell command') + c.dim(shellHint()), columns));
          else if (policy.mode !== 'ask') extra.push(modeHint(policy.mode, columns));
        } else if (!active && foreground) {
          const now = Date.now();
          const until = foreground.backgroundAt === undefined
            ? ''
            : ` · background in ${formatElapsed(Math.max(0, foreground.backgroundAt - now) + 999)}`;
          extra.push(cutToWidth(
            c.cyan(`running ${formatElapsed(now - foreground.startedAt)}`) +
              c.dim(`${until} · ctrl+c stops it · ctrl+b sends it to the background`),
            columns
          ));
        }
        return { extra, status: settings.statusline ? statusLines(columns) : [] };
      },
      paint: {
        prompt: (text, active) => (active ? c.bold(text) : c.dim(text)),
        rule: (width) => promptRule(width, c.dim),
      },
    });
    // After readline has handled a key, the line it holds is drawn again.
    keys.on('keypress', () => panel?.render());
  }

  /** Asks in the box; the answer is echoed into the conversation. */
  const question = async (prompt: string, signal?: AbortSignal, echo = true, initial?: string): Promise<string> => {
    inputPrompt = prompt;
    questionOpen = true;
    panel?.beginInput();
    try {
      const asked = ask(rl, panel ? prompt : c.bold(prompt), signal);
      if (initial) {
        rl.write(initial);
        menu.selected = pickerSelection(slashSuggestions(initial, suggestionContext()));
        panel?.render();
      }
      const answer = await asked;
      questionOpen = false;
      if (panel) panel.endInput(echo ? `${c.bold(prompt)}${terminalSafe(answer)}` : undefined);
      return answer;
    } catch (error) {
      questionOpen = false;
      panel?.endInput();
      throw error;
    }
  };

  let sessionId = resumed?.id ?? newSessionId();
  let createdAt = resumed?.createdAt ?? new Date().toISOString();
  let title = resumed?.title;
  let saveWarned = false;
  if (resumed) agent.load(resumed.messages, resumed.usage);

  const save = () => {
    if (!settings.autosave || agent.conversation.length === 0) return;
    title ??= sessionTitle(agent.conversation);
    try {
      saveSession({
        id: sessionId,
        root: workspace.root,
        model: agent.model,
        ...(agent.effort ? { effort: agent.effort } : {}),
        title,
        createdAt,
        updatedAt: new Date().toISOString(),
        messages: agent.conversation,
        usage: { ...agent.usage },
      });
    } catch (error) {
      if (!saveWarned) {
        saveWarned = true;
        console.log(c.yellow(`  Could not save the session: ${terminalSafe(error instanceof Error ? error.message : String(error))}`));
      }
    }
  };

  const open = (record: SessionRecord) => {
    agent.load(record.messages, record.usage);
    agent.model = record.model;
    agent.effort = record.effort;
    sessionId = record.id;
    createdAt = record.createdAt;
    title = record.title;
    const preview = lastReplyPreview(record);
    const count = record.messages.filter((message) => message.role === 'user').length;
    console.log(c.dim(`Resumed "${terminalSafe(record.title)}" (${count} ${count === 1 ? 'message' : 'messages'}, model ${record.model}).`));
    if (preview) console.log(c.dim(`${terminalSafe(preview).replace(/^/gm, '  ')}`));
  };

  /** Switches the session's model; false (with the reason printed) when it cannot. */
  const switchModel = async (id: string): Promise<boolean> => {
    await catalogReady;
    const info = modelInfo(id);
    if (catalog && catalog.length > 0 && !info) {
      console.log(c.yellow(`Unknown model "${terminalSafe(id)}". Type /model to list the models.`));
      return false;
    }
    agent.model = id;
    if (info?.model_spec?.capabilities?.supportsFunctionCalling === false) {
      console.log(c.yellow(`  ${id} does not support tools: it cannot list, read or change files.`));
    }
    if (agent.effort && effortSupport(info) === 'no') {
      console.log(c.dim(`  ${id} does not support reasoning effort; ${agent.effort} is not sent while you use it.`));
    }
    return true;
  };

  const printStatus = async () => {
    await catalogReady;
    const info = modelInfo(agent.model);
    const contextLimit = modelContext(info);
    const percent = contextPercent(agent.contextTokens, contextLimit);
    const row = (label: string, value: string) => console.log(`  ${c.dim(label.padEnd(10))} ${value}`);
    row('Folder', terminalSafe(workspace.root));
    row('Session', `${sessionId.slice(0, 8)}${settings.autosave ? '' : c.dim(' (autosave off)')}`);
    row('Model', agent.model);
    row('Context', contextLimit
      ? `${formatTokens(agent.contextTokens)} / ${formatTokens(contextLimit)} tokens (${percent}%)`
      : `${formatTokens(agent.contextTokens)} tokens`);
    row('Effort', effortSupport(info) === 'no'
      ? `n/a ${c.dim(`(not supported by this model${agent.effort ? `; ${agent.effort} kept for models that have it` : ''})`)}`
      : agent.effort ?? 'default');
    row('Mode', `${policy.mode} ${c.dim(`(${policy.rules.length} rule${policy.rules.length === 1 ? '' : 's'}; /permissions)`)}`);
    row('API key', `${keyHint ?? '(none)'} ${c.dim(`from ${keySource}`)}`);
    row('Tokens', `${agent.usage.prompt_tokens} in, ${agent.usage.completion_tokens} out this session`);
    let account: ApiKeyRateLimits | undefined;
    try {
      account = await fetchAccountLimits();
    } catch (error) {
      row('Account', c.yellow(`could not fetch (${terminalSafe(error instanceof Error ? error.message : String(error))})`));
    }
    if (account) {
      limits = { ...limits, ...balancesOf(account) };
      row('Tier', account.apiTier?.id ?? 'unknown');
      const balances = [
        limits.balanceDiem !== undefined ? `${limits.balanceDiem.toFixed(2)} DIEM` : undefined,
        limits.balanceUsd !== undefined ? `$${limits.balanceUsd.toFixed(2)}` : undefined,
      ].filter(Boolean).join(', ');
      row('Balance', balances || 'none');
      const modelLimits = limitsForModel(account.rateLimits, agent.model);
      if (modelLimits.length > 0) row('Limits', modelLimits.join(', '));
      if (account.nextEpochBegins) row('Resets', `${account.nextEpochBegins} (next epoch)`);
      if (account.keyExpiration) row('Key ends', account.keyExpiration);
    }
    if (limits.remainingRequests !== undefined && limits.limitRequests !== undefined) {
      row('Requests', `${limits.remainingRequests} of ${limits.limitRequests} left in this window`);
    }
    if (limits.remainingTokens !== undefined && limits.limitTokens !== undefined) {
      row('Rate', `${formatTokens(limits.remainingTokens)} of ${formatTokens(limits.limitTokens)} tokens left in this window`);
    }
  };

  const printModels = async () => {
    const info = modelInfo(agent.model);
    console.log(`Model: ${agent.model}${modelContext(info) ? c.dim(` (context ${formatTokens(modelContext(info)!)})`) : ''}`);
    await catalogReady;
    if (!catalog || catalog.length === 0) {
      console.log(c.dim('The model list is not available. Change the model with /model <id>.'));
      return;
    }
    const usable = usableModels();
    for (const model of usable.slice(0, MODEL_LIST_LENGTH)) {
      const notes = modelNotes(model);
      const marker = model.id === agent.model ? c.cyan('*') : ' ';
      console.log(`${marker} ${model.id}${notes ? c.dim(`  ${notes}`) : ''}`);
    }
    if (usable.length > MODEL_LIST_LENGTH) console.log(c.dim(`  ... ${usable.length - MODEL_LIST_LENGTH} more`));
    console.log(c.dim('Change it with /model <id>. Models without tool support are not listed.'));
  };

  const permissions = (args: string | undefined) => {
    const request = parsePermissionsCommand(args);
    switch (request.kind) {
      case 'mode':
        if (request.mode) setMode(request.mode);
        console.log(`Mode: ${c.bold(policy.mode)} ${c.dim(`- ${PERMISSION_MODE_DESCRIPTIONS[policy.mode]}`)}`);
        if (!request.mode) console.log(c.dim('Shift+Tab cycles ask → auto-edit → plan. /settings mode <mode> sets the default.'));
        return;
      case 'add': {
        const rule = formatRule(request.rule);
        if (policy.rules.some((existing) => formatRule(existing) === rule)) {
          console.log(c.dim(`Already a rule: ${terminalSafe(rule)}`));
          return;
        }
        savePermissionRules(workspace.root, [...policy.rules, request.rule]);
        policy.rules.push(request.rule);
        console.log(c.dim(`Rule ${policy.rules.length} added: ${terminalSafe(rule)} (saved for this folder).`));
        return;
      }
      case 'remove': {
        const removed = policy.rules[request.index - 1];
        if (!removed) throw new Error(`There is no rule ${request.index}. /permissions lists them.`);
        const rest = policy.rules.filter((_, index) => index !== request.index - 1);
        savePermissionRules(workspace.root, rest);
        policy.rules = rest;
        console.log(c.dim(`Removed: ${terminalSafe(formatRule(removed))}`));
        return;
      }
      case 'list':
        console.log(`Mode: ${c.bold(policy.mode)} ${c.dim(`- ${PERMISSION_MODE_DESCRIPTIONS[policy.mode]}`)}`);
        if (policy.rules.length === 0) console.log(c.dim('No rules for this folder.'));
        else policy.rules.forEach((rule, index) => console.log(`  ${String(index + 1).padStart(2)}  ${terminalSafe(formatRule(rule))}`));
        if (policy.allowedThisSession.size > 0) {
          console.log(c.dim(`Allowed for this session: ${[...policy.allowedThisSession].map((file) => terminalSafe(file)).join(', ')}`));
        }
        if (policy.commandsThisSession.size > 0) {
          console.log(c.dim(`Commands allowed for this session: ${[...policy.commandsThisSession].map((line) => terminalSafe(line)).join(', ')}`));
        }
        console.log(c.dim('Blocked always for the file tools: .env files, keys, credentials, .git, node_modules and paths outside the folder.'));
        console.log(c.dim('Commands ask unless a run rule allows every part of the line; sudo always asks.'));
        console.log(c.dim(PERMISSIONS_USAGE));
        return;
    }
  };

  const undo = () => {
    const result = journal.undo();
    if (!result) {
      console.log(c.dim('Nothing to undo: the model has not changed any file in this session.'));
      return;
    }
    const lines = describeUndo(result);
    for (const line of lines) console.log(line.startsWith('kept') ? c.yellow(`  ${terminalSafe(line)}`) : c.green(`  ${terminalSafe(line)}`));
    if (result.restored.length + result.deleted.length > 0) {
      agent.note(`The user ran /undo and reverted file changes you made: ${lines.join('; ')}. Read files again before you change them.`);
    }
    if (journal.available > 0) console.log(c.dim(`  /undo again reverts the turn before (${journal.available} left).`));
  };

  // `!command`: the terminal is handed to the command while it runs (so it
  // can read the keyboard and sudo can ask), then taken back.
  let sudoDialog: SudoDialog | undefined | null = null;
  let touchIdTipShown = false;
  const disposeSudoDialog = () => sudoDialog?.dispose();
  process.on('exit', disposeSudoDialog);
  const ensureSudoDialog = () => {
    if (sudoDialog === null) {
      try {
        sudoDialog = SudoDialog.create();
      } catch {
        sudoDialog = undefined;
      }
    }
    return sudoDialog;
  };

  /** Hands a finished background job of the model to it: at once when the prompt is empty, else with the next message. */
  const deliverJobResult = (note: string) => {
    jobReplies.push(note);
    if (idlePrompt && rl.line === '') idlePrompt.abort();
  };

  /** Resolves once the command's group holds a process it left running, checked until `finished()`. */
  const watchLeftRunning = async (group: number | undefined, finished: () => boolean, found: () => void) => {
    if (group === undefined) return;
    let seen = 0;
    while (!finished()) {
      await delay(LEFT_RUNNING_CHECK_MS);
      if (finished()) return;
      const processes = await readProcesses();
      if (!processes || finished()) return;
      seen = leftRunning(processes, group, process.pid) ? seen + 1 : 0;
      if (seen >= LEFT_RUNNING_CHECKS) {
        found();
        return;
      }
    }
  };

  /**
   * Runs a command in its own process group with its output on screen until
   * it ends, or until it goes to the background: Ctrl+B, `timeoutMs`, a
   * command that left a process running (`emulator &`, also behind a pipe
   * such as `| tail`), or `background` from the start.
   */
  const runJob = async (
    shellCommand: string,
    env: NodeJS.ProcessEnv,
    show: (chunk: string) => void,
    options: { timeoutMs?: number; background?: boolean; byModel?: boolean } = {}
  ): Promise<{ kind: 'done'; result: ShellResult } | { kind: 'background'; job: ShellJob }> => {
    let job: ShellJob | undefined;
    const handle = startShellCommand(shellCommand, {
      cwd: workspace.root,
      env,
      onOutput: (chunk) => {
        if (job?.foreground !== false) show(chunk);
      },
    });
    job = jobs.add(shellCommand, handle);
    const started = job;
    let stops = 0;
    let settled = false;
    let toBackground: (reason: BackgroundReason) => void = () => {};
    const backgrounded = new Promise<BackgroundReason>((resolve) => {
      toBackground = resolve;
    });
    if (options.background) toBackground('asked');
    foreground = {
      // A second Ctrl+C does not ask.
      stop: () => handle.stop(stops++ === 0 ? 'SIGINT' : 'SIGKILL'),
      background: () => toBackground('ctrl-b'),
      startedAt: started.startedAt,
      ...(options.timeoutMs ? { backgroundAt: started.startedAt + options.timeoutMs } : {}),
    };
    // The shell ended but something it started still holds the output ("emulator &").
    void handle.exited.then(() => setTimeout(() => {
      if (started.result === undefined) toBackground('left-running');
    }, LEFT_RUNNING_GRACE_MS));
    // The same behind a pipe: "start-emulator.sh | tail" waits for tail, which waits for the emulator.
    void watchLeftRunning(handle.pid, () => settled || started.result !== undefined, () => toBackground('left-running'));
    const timer = options.timeoutMs ? setTimeout(() => toBackground('timeout'), options.timeoutMs) : undefined;
    const ticker = setInterval(() => panel?.render(), 1000);
    panel?.render();
    const outcome = await Promise.race([handle.done, backgrounded]);
    settled = true;
    if (timer) clearTimeout(timer);
    clearInterval(ticker);
    foreground = undefined;
    panel?.render();
    if (typeof outcome !== 'string') return { kind: 'done', result: outcome };
    started.foreground = false;
    started.reason = outcome;
    const how = `/jobs ${started.id} shows its output · /kill ${started.id} stops it`;
    const why = outcome === 'left-running'
      ? 'left a process running, so it goes on in the background'
      : outcome === 'timeout'
        ? `still runs after ${formatElapsed(options.timeoutMs ?? 0)}, so it goes on in the background`
        : 'runs in the background';
    console.log(c.dim(`  [${started.id}] ${why} · ${how}`));
    void handle.done.then((result) => {
      const line = `${(result.code === 0 ? c.dim : c.yellow)(`  [${started.id}] ended (${describeResult(result)}): ${terminalSafe(started.command)}`)}\n`;
      if (panel) panel.print(line);
      else process.stdout.write(line);
      const note = finishedNote(started, result);
      if (options.byModel && repliesWhenDone(started) && settings.shellreply !== false) deliverJobResult(note);
      else agent.note(note);
    });
    return { kind: 'background', job: started };
  };

  /** Output as it comes, colours kept but cleaned, remembering whether it ended mid-line. */
  const outputWriter = () => {
    const filter = terminalFilter(process.stdout);
    let last = '';
    return {
      show: (chunk: string) => {
        last = chunk;
        process.stdout.write(filter(chunk));
      },
      last: () => last,
      endLine: () => {
        if (last && !last.endsWith('\n')) process.stdout.write('\n');
      },
    };
  };

  const runShell = async (shellCommand: string): Promise<string> => {
    const dialog = ensureSudoDialog();
    if (usesSudo(shellCommand) && process.platform === 'darwin' && dialog && !touchIdTipShown && !touchIdForSudo()) {
      touchIdTipShown = true;
      console.log(c.dim(TOUCH_ID_TIP));
    }
    const writer = outputWriter();
    const env = dialog ? dialog.env() : process.env;
    // sudo without a dialog has to ask in the terminal: hand the terminal over.
    if (usesSudo(shellCommand) && !dialog) return runInTerminal(shellCommand, env, writer.show, writer.last);

    const outcome = await runJob(shellCommand, env, writer.show);
    writer.endLine();
    if (outcome.kind === 'background') return backgroundNote(outcome.job, outcome.job.handle.output());
    const later = settings.shellreply === false ? ' · the model reads this with your next message' : '';
    console.log((outcome.result.code === 0 ? c.dim : c.yellow)(`  (${describeResult(outcome.result)}${later})`));
    return shellNote(shellCommand, outcome.result);
  };

  /** A command the model asked for: the policy decides, or the user approves, then it runs like a !command. */
  const runModelCommand = async (request: CommandRequest, signal: AbortSignal | undefined): Promise<string> => {
    endReplyLine();
    const line = request.command.trim().replace(/\s+/g, ' ');
    console.log(`${c.bold('\nRun:')} ${terminalSafe(request.command)}${request.background ? c.dim(' (in the background)') : ''}`);
    const verdict = policy.decideCommand(request.command);
    if (verdict.decision === 'deny') {
      console.log(c.yellow(`  Not run (${verdict.reason})`));
      return `ERROR: the command was not run: ${verdict.reason}. Do not retry it.`;
    }
    if (verdict.decision === 'ask') {
      if (verdict.reason) console.log(c.dim(`  asks because ${terminalSafe(verdict.reason)}`));
      const suggested = verdict.suggest ?? [];
      if (suggested.length > 0) {
        console.log(c.dim(`  r also saves for this folder: ${suggested.map((rule) => `allow run ${terminalSafe(rule)}`).join(' · ')}`));
      }
      const choices = `(y)es, (n)o, (a)lways this command in this session${suggested.length > 0 ? ', (r)ule' : ''} `;
      const answer = (await question(`Run this command? ${choices}`, signal)).trim().toLowerCase();
      if (answer === 'a' || answer === 'always') policy.commandsThisSession.add(line);
      else if ((answer === 'r' || answer === 'rule') && suggested.length > 0) {
        const added = suggested
          .map((pattern): PermissionRule => ({ action: 'allow', target: 'run', pattern }))
          .filter((rule) => !policy.rules.some((existing) => formatRule(existing) === formatRule(rule)));
        savePermissionRules(workspace.root, [...policy.rules, ...added]);
        policy.rules.push(...added);
        console.log(c.green(`  saved: ${added.map((rule) => terminalSafe(formatRule(rule))).join(' · ') || 'already there'}`));
      } else if (answer !== 'y' && answer !== 'yes') {
        console.log(c.red('  declined'));
        return 'ERROR: the user declined to run this command. Do not retry it; ask what they want instead.';
      }
    } else {
      console.log(c.green(`  allowed (${verdict.reason})`));
    }
    const dialog = ensureSudoDialog();
    if (usesSudo(request.command) && !dialog) {
      console.log(c.yellow('  sudo cannot ask for a password here'));
      return 'ERROR: sudo cannot ask for the password in this session. Ask the user to run the command themselves with !command.';
    }
    const writer = outputWriter();
    const outcome = await runJob(request.command, dialog ? dialog.env() : process.env, writer.show, {
      timeoutMs: request.timeoutSeconds * 1000,
      background: request.background,
      byModel: true,
    });
    writer.endLine();
    if (outcome.kind === 'background') return commandBackgroundResult(outcome.job, outcome.job.handle.output());
    console.log((outcome.result.code === 0 ? c.dim : c.yellow)(`  (${describeResult(outcome.result)})`));
    return commandResult(outcome.result);
  };

  /** Runs a command that needs the terminal (sudo asking for a password there); it cannot go to the background. */
  const runInTerminal = async (
    shellCommand: string,
    env: NodeJS.ProcessEnv,
    show: (chunk: string) => void,
    last: () => string
  ): Promise<string> => {
    // The terminal sends Ctrl+C to the command and to this process alike.
    // The CLI's own SIGINT handler would exit, so it is set aside until the
    // command ends: Ctrl+C stops the command, not the session.
    const interruptHandlers = process.listeners('SIGINT');
    process.removeAllListeners('SIGINT');
    const ignoreInterrupt = () => {};
    process.on('SIGINT', ignoreInterrupt);
    if (process.stdout.isTTY) process.stdout.write(DISABLE_BRACKETED_PASTE);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    try {
      const result = await runShellCommand(shellCommand, { cwd: workspace.root, env, onOutput: show, interactive: true });
      // The terminal echoes ^C without a newline.
      if ((last() && !last().endsWith('\n')) || result.signal === 'SIGINT') process.stdout.write('\n');
      const later = settings.shellreply === false ? ' · the model reads this with your next message' : '';
      console.log((result.code === 0 ? c.dim : c.yellow)(`  (${describeResult(result)}${later})`));
      return shellNote(shellCommand, result);
    } finally {
      process.off('SIGINT', ignoreInterrupt);
      for (const handler of interruptHandlers) process.on('SIGINT', handler as NodeJS.SignalsListener);
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      process.stdin.resume();
      if (process.stdout.isTTY) process.stdout.write(ENABLE_BRACKETED_PASTE);
    }
  };

  const stopJobs = () => jobs.stopAll('SIGTERM');
  process.on('exit', stopJobs);
  // Jobs run in process groups of their own, so closing the terminal does not reach them: stop them here.
  process.once('SIGHUP', () => process.exit(129));

  const printSettings = () => {
    const values = settingValues();
    const notes: Partial<Record<SettingKey, string>> = { model: '(default for new sessions)', mode: '(permission mode for new sessions)' };
    for (const key of SETTING_KEYS) console.log(`  ${c.cyan(key.padEnd(11))} ${values[key]}${notes[key] ? ` ${c.dim(notes[key])}` : ''}`);
    console.log(c.dim(panel ? 'Pick one below, or type /settings <key> <value>.' : 'Change one with /settings <key> <value>, e.g. /settings effort high'));
  };

  const changeSetting = async (key: string, value: string | undefined) => {
    const change = parseSettingChange(key, value);
    switch (change.key) {
      case 'model':
        if (!(await switchModel(change.value))) return;
        setConfigValue('default_model', change.value);
        console.log(c.dim(`Default model: ${change.value} (this session uses it too).`));
        break;
      case 'effort':
        settings.effort = change.value;
        agent.effort = change.value;
        console.log(c.dim(`Effort: ${change.value ?? 'default'} (saved, and used in this session).`));
        break;
      case 'mode':
        settings.mode = change.value;
        setMode(change.value);
        console.log(c.dim(`Permission mode: ${change.value} (saved, and used in this session).`));
        break;
      case 'statusline':
        settings.statusline = change.value;
        panel?.render();
        console.log(c.dim(`Status line ${change.value ? 'on' : 'off'}.`));
        break;
      case 'autosave':
        settings.autosave = change.value;
        console.log(c.dim(`Autosave ${change.value ? 'on' : 'off'}.`));
        break;
      case 'shellreply':
        settings.shellreply = change.value;
        console.log(c.dim(change.value
          ? 'After !command the model reads the output and replies.'
          : 'After !command the model reads the output with your next message.'));
        break;
    }
    saveSessionSettings(settings);
    save();
  };

  rl.on('SIGINT', () => {
    if (current) {
      current.abort();
      return;
    }
    if (rl.line.length > 0) {
      rl.write(null, { ctrl: true, name: 'u' });
      panel?.render();
      return;
    }
    const now = Date.now();
    if (now - lastInterrupt < EXIT_CONFIRM_WINDOW_MS) {
      rl.close();
      return;
    }
    lastInterrupt = now;
    if (panel) panel.print(`${c.dim('(Press Ctrl+C again or type /exit to quit)')}\n`);
    else {
      process.stdout.write(c.dim('\n(Press Ctrl+C again or type /exit to quit)\n'));
      rl.prompt();
    }
  });

  const fork = commandName() === FORK_COMMAND ? await readForkVersion() : undefined;
  const banner = fork ? `${c.bold(FORK_COMMAND)} ${c.dim(fork.version)}` : c.bold('Venice');
  console.log(`${banner}  ${c.dim('folder')} ${terminalSafe(workspace.root)}  ${c.dim('model')} ${agent.model}`);
  console.log(c.dim('Type a message, /help for commands. Shift+Tab switches ask / auto-edit / plan (read only).\n'));
  if (continueNote) console.log(c.dim(continueNote));
  if (resumed) {
    if (resumed.root !== workspace.root) console.log(c.yellow(`  This session was saved in ${terminalSafe(resumed.root)}.`));
    open(resumed);
    console.log();
  }

  panel?.start();

  for (;;) {
    // Results of the model's background commands go to it without waiting for the user.
    if (jobReplies.length > 0) {
      const notes = jobReplies.splice(0);
      console.log(c.dim('  sending the result of the background command to the model'));
      await sendMessage(jobResultsMessage(notes));
      continue;
    }
    if (Date.now() - gitReadAt > GIT_INFO_TTL_MS) {
      git = readGitInfo(workspace.root);
      gitReadAt = Date.now();
    }
    recentSessions = undefined;
    let line: string;
    try {
      Object.assign(menu, newMenuState());
      const initial = startLine;
      startLine = undefined;
      picking = initial !== undefined;
      menu.moved = picking;
      menuActive = true;
      // The echo keeps placeholders such as [Pasted text #1 +3 lines]; the model gets the text.
      idlePrompt = new AbortController();
      const raw = await question('> ', idlePrompt.signal, false, initial).finally(() => {
        menuActive = false;
        picking = false;
        idlePrompt = undefined;
      });
      line = pastes.expand(raw).trim();
      if (line !== '') panel?.print(`${c.bold('> ')}${terminalSafe(raw.trim())}\n`);
    } catch (error) {
      if (error instanceof AgentCancelledError && jobReplies.length > 0) continue; // a job result is waiting
      break; // Ctrl+D or closed
    }
    // The user wrote something first: the waiting results go with it.
    if (line !== '') for (const note of jobReplies.splice(0)) agent.note(note);
    if (line === '') continue; // the box stays as it is

    const shellCommand = parseShellLine(line);
    if (shellCommand !== undefined) {
      if (shellCommand === '') console.log(c.dim('Write a command after !, e.g. !git status'));
      else {
        const note = await runShell(shellCommand);
        if (settings.shellreply === false) agent.note(note);
        else await sendMessage(note);
      }
      continue;
    }

    const command = parseSlashCommand(line);
    if (command) {
      if (command.kind === 'exit') break;
      // A command run alone on a terminal opens a picker of its first argument.
      const picker = panel ? pickerStart(line, suggestionContext()) : undefined;
      if (picker) startLine = picker.line;
      if (picker?.mode === 'instead') continue;
      try {
        await runCommand(command);
      } catch (error) {
        if (error instanceof AgentCancelledError) console.log(c.dim('  (cancelled)'));
        else console.log(c.yellow(terminalSafe(error instanceof Error ? error.message : String(error))));
      } finally {
        current = undefined;
      }
      console.log();
      continue;
    }

    const { attachments, skipped } = collectMentions(line, workspace.root);
    for (const name of skipped) console.log(c.yellow(`  Not attached (blocked file): ${terminalSafe(name)}`));
    let content: MessageContent = line;
    try {
      if (attachmentCount(attachments) > 0) content = await buildUserMessageContent(line, attachments);
    } catch (error) {
      console.log(c.red(`  Error: ${terminalSafe(error instanceof Error ? error.message : String(error))}\n`));
      continue;
    }
    for (const kind of ['images', 'files', 'audio', 'videos'] as const) {
      for (const file of attachments[kind]) console.log(c.dim(`  Attached ${terminalSafe(workspace.display(file))}`));
    }
    await sendMessage(content);
  }

  /** Sends one message to the model and shows the reply; errors and Ctrl+C are reported, never thrown. */
  async function sendMessage(content: MessageContent): Promise<void> {
    current = new AbortController();
    writing = false;
    out.filter = terminalFilter(process.stdout);
    try {
      journal.beginTurn();
      await agent.send(content, current.signal);
      process.stdout.write('\n\n');
      save();
      gitReadAt = 0; // the reply may have changed files
    } catch (error) {
      if (writing) process.stdout.write('\n');
      if (error instanceof AgentCancelledError) console.log(c.dim('  (cancelled)\n'));
      else console.log(c.red(`  Error: ${terminalSafe(error instanceof Error ? error.message : String(error))}\n`));
    } finally {
      current = undefined;
    }
  }

  async function runCommand(command: Exclude<SlashCommand, { kind: 'exit' }>): Promise<void> {
    switch (command.kind) {
      case 'help':
        console.log(SESSION_HELP);
        return;
      case 'new':
        save();
        agent.load([], { prompt_tokens: 0, completion_tokens: 0 });
        sessionId = newSessionId();
        createdAt = new Date().toISOString();
        title = undefined;
        console.log(c.dim('Started a new conversation. The previous one can be continued with /resume.'));
        return;
      case 'resume': {
        const sessions = resumableSessions();
        if (!command.target) {
          if (sessions.length === 0) {
            console.log(c.dim('No other saved sessions in this folder.'));
            return;
          }
          for (const entry of formatSessionList(sessions)) console.log(terminalSafe(entry));
          console.log(c.dim('Continue one with /resume <number>.'));
          return;
        }
        const found = findSession(sessions, command.target) ?? loadSession(command.target);
        if (!found) {
          console.log(c.yellow(`No saved session "${terminalSafe(command.target)}". Type /resume to list them.`));
          return;
        }
        if (found.root !== workspace.root) {
          console.log(c.yellow(`That session belongs to ${terminalSafe(found.root)}. Open it with: ${commandName()} --resume ${found.id}`));
          return;
        }
        save();
        open(found);
        return;
      }
      case 'compact': {
        if (agent.conversation.length === 0) {
          console.log(c.dim('There is no conversation to compact yet.'));
          return;
        }
        const before = agent.contextTokens;
        console.log(c.dim('  Summarising the conversation... (Ctrl+C cancels)'));
        current = new AbortController();
        await agent.compact(current.signal, command.focus);
        save();
        console.log(c.dim(`  Compacted: about ${formatTokens(before)} → ${formatTokens(agent.contextTokens)} tokens. Files are read again when needed.`));
        return;
      }
      case 'model':
        if (!command.id) await printModels();
        else if (await switchModel(command.id)) {
          save();
          console.log(c.dim(`Model: ${agent.model}`));
        }
        return;
      case 'effort': {
        await catalogReady;
        const support = effortSupport(modelInfo(agent.model));
        if (!command.level) {
          const supporting = (catalog ?? [])
            .filter((model) => supportsEffort(model) && model.model_spec?.capabilities?.supportsFunctionCalling !== false)
            .map((model) => model.id);
          const [headline, ...hints] = describeEffort({ model: agent.model, effort: agent.effort, support, supporting });
          console.log(headline);
          for (const hint of hints) console.log(c.dim(hint));
          return;
        }
        const effort = parseEffort(command.level);
        if (effort && support === 'no') {
          console.log(c.yellow(`${agent.model} does not support reasoning effort. Type /effort to see models that do.`));
          return;
        }
        agent.effort = effort;
        save();
        console.log(c.dim(`Effort: ${effort ?? 'default'} for this session. Use /settings effort ${command.level} to keep it.`));
        return;
      }
      case 'status':
        await printStatus();
        return;
      case 'settings':
        if (!command.key) printSettings();
        else await changeSetting(command.key, command.value);
        return;
      case 'permissions':
        permissions(command.args);
        return;
      case 'undo':
        undo();
        return;
      case 'jobs': {
        const listed = jobs.background();
        if (!command.id) {
          if (listed.length === 0) {
            console.log(c.dim('No shell commands in the background. Ctrl+B sends a running !command there.'));
            return;
          }
          for (const row of formatJobs(listed)) console.log(terminalSafe(row));
          console.log(c.dim('/jobs <n> shows the output of one, /kill <n> stops it.'));
          return;
        }
        const job = jobs.get(Number(command.id));
        if (!job || job.foreground) throw new Error(`There is no background job ${command.id}. /jobs lists them.`);
        console.log(c.dim(`[${job.id}] ${terminalSafe(job.command)}`));
        const output = job.handle.output();
        console.log(output.trim() ? terminalSafe(tailLines(output, JOB_TAIL_LINES)) : c.dim('(no output yet)'));
        if (job.result) console.log(c.dim(`(${describeResult(job.result)})`));
        return;
      }
      case 'kill': {
        const job = command.id ? jobs.get(Number(command.id)) : undefined;
        if (!job || job.foreground) throw new Error(command.id ? `There is no background job ${command.id}. /jobs lists them.` : 'Give the job number: /kill <n>');
        if (job.result) {
          console.log(c.dim(`[${job.id}] has already ended (${describeResult(job.result)}).`));
          return;
        }
        job.handle.stop('SIGTERM');
        console.log(c.dim(`Stopping [${job.id}] ${terminalSafe(job.command)}`));
        return;
      }
      case 'usage':
        console.log(c.dim(`Tokens this session: ${agent.usage.prompt_tokens} in, ${agent.usage.completion_tokens} out`));
        console.log(c.dim(`Context now: about ${formatTokens(agent.contextTokens)} tokens`));
        return;
      case 'unknown':
        console.log(c.yellow(`Unknown command /${terminalSafe(command.name)}. Type /help.`));
        return;
    }
  }

  panel?.stop();
  process.off('exit', stopJobs);
  const stopped = stopJobs();
  if (stopped > 0) console.log(c.dim(`Stopped ${stopped} background command${stopped === 1 ? '' : 's'}.`));
  rl.close();
  process.stdin.off('keypress', onStdinKey);
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.off('exit', disablePaste);
  disablePaste();
  process.off('exit', disposeSudoDialog);
  disposeSudoDialog();
  process.stdin.pause();
}

/**
 * `venice` alone on a terminal opens the interactive session, like other AI
 * CLIs. Without a terminal (scripts, pipes) it keeps printing the help.
 */
export function argvWithDefaultCommand(
  argv: readonly string[],
  isTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY)
): string[] {
  if (argv.length <= 2) return isTerminal ? [...argv, 'session'] : [...argv];
  // `venice --continue`, `venice -m <id>`...: session options without the command name.
  const flag = argv[2].split('=')[0];
  return SESSION_FLAGS.has(flag) ? [argv[0], argv[1], 'session', ...argv.slice(2)] : [...argv];
}

export function registerSessionCommand(program: Command): void {
  program
    .command('session')
    .description('Start an interactive session in the current folder (also: venice with no command)')
    .option('-d, --dir <path>', 'Folder the session works in (default: current folder)')
    .option('-m, --model <id>', 'Model to use (default: the configured default model)')
    .option('-c, --continue', "Continue the folder's most recent saved session")
    .option('-r, --resume <id>', 'Continue a saved session by id (see /resume)')
    .action(async (options: SessionOptions) => {
      await runSession(options);
      process.exit(0);
    });
}
