/**
 * The interactive session's slash commands: their names and help, parsing a
 * typed line, and the suggestions shown under the prompt and used by Tab.
 */

import { PERMISSION_MODE_DESCRIPTIONS, PERMISSION_MODES } from './permissions.js';
import { REASONING_EFFORTS } from './structured-output.js';

export interface SlashCommandInfo {
  name: string;
  aliases?: string[];
  /** Argument hint shown after the name, such as "[id]". */
  args?: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandInfo[] = [
  { name: 'help', aliases: ['?'], description: 'Show the commands' },
  { name: 'new', aliases: ['clear'], description: 'Start a new conversation' },
  { name: 'resume', aliases: ['continue'], args: '[n|id]', description: "List this folder's saved sessions, or continue one" },
  { name: 'compact', args: '[focus]', description: 'Replace the conversation with a summary to free context' },
  { name: 'model', args: '[id]', description: 'Show the models, or change the model for this session' },
  { name: 'effort', args: '[level]', description: 'Show or set the reasoning effort' },
  { name: 'status', description: 'Model, context, API key, balance and rate limits' },
  { name: 'permissions', aliases: ['perms'], args: '[args]', description: 'Show or change the permission mode and rules' },
  { name: 'undo', description: "Revert the files changed in the model's last turn" },
  { name: 'jobs', args: '[n]', description: 'Shell commands in the background, or the output of one' },
  { name: 'kill', args: '<n>', description: 'Stop a shell command running in the background' },
  { name: 'settings', aliases: ['config'], args: '[key value]', description: 'Show or change saved settings' },
  { name: 'usage', description: 'Tokens used in this session' },
  { name: 'exit', aliases: ['quit'], description: 'Quit (or Ctrl+D)' },
];

export const SETTING_KEYS = ['model', 'effort', 'mode', 'statusline', 'autosave', 'shellreply'] as const;

const SETTING_DESCRIPTIONS: Record<(typeof SETTING_KEYS)[number], string> = {
  model: 'Default model for new sessions',
  effort: 'Default reasoning effort',
  mode: 'Permission mode new sessions start in (ask|auto-edit|plan)',
  statusline: 'Status bar under the prompt (on|off)',
  shellreply: 'After !command the model reads the output and replies (on|off)',
  autosave: 'Save the conversation after every reply (on|off)',
};

const EFFORT_VALUES = [...REASONING_EFFORTS, 'default'];

function helpText(): string {
  const rows = SLASH_COMMANDS.map((command) => {
    const usage = `/${command.name}${command.args ? ` ${command.args}` : ''}`;
    const aliases = command.aliases?.filter((alias) => alias !== '?').map((alias) => `/${alias}`) ?? [];
    return `  ${usage.padEnd(23)}${command.description}${aliases.length ? ` (alias ${aliases.join(', ')})` : ''}`;
  });
  return [
    'Commands:',
    ...rows,
    '',
    'Type / to see the commands as you write; Tab completes the highlighted one.',
    `Effort levels: ${EFFORT_VALUES.join(', ')}.`,
    'Attach a file or image by writing @path, e.g. "summarise @report.pdf".',
    '!command runs a shell command in the folder, e.g. "!npm test"; the model reads',
    'its output and replies (/settings shellreply off: only with your next message).',
    'While it runs, Ctrl+B sends it to the background (/jobs, /kill); so does a trailing &.',
    'sudo asks for the password in a dialog.',
    'The model can list and read files in the folder. In ask mode every write is',
    'shown as a diff and needs your approval; Shift+Tab switches between ask,',
    'auto-edit and plan (read only). Ctrl+C cancels the current reply.',
  ].join('\n');
}

export const SESSION_HELP = helpText();

export type SlashCommand =
  | { kind: 'help' }
  | { kind: 'new' }
  | { kind: 'model'; id?: string }
  | { kind: 'usage' }
  | { kind: 'resume'; target?: string }
  | { kind: 'compact'; focus?: string }
  | { kind: 'effort'; level?: string }
  | { kind: 'status' }
  | { kind: 'settings'; key?: string; value?: string }
  | { kind: 'permissions'; args?: string }
  | { kind: 'undo' }
  | { kind: 'jobs'; id?: string }
  | { kind: 'kill'; id?: string }
  | { kind: 'exit' }
  | { kind: 'unknown'; name: string };

/** The command a typed name means: a name, an alias, or the unique start of one. */
export function resolveCommandName(typed: string): string | undefined {
  const name = typed.toLowerCase();
  const exact = SLASH_COMMANDS.find((command) => command.name === name || command.aliases?.includes(name));
  if (exact) return exact.name;
  if (name === '') return undefined;
  const matches = SLASH_COMMANDS.filter((command) =>
    command.name.startsWith(name) || command.aliases?.some((alias) => alias.startsWith(name)));
  return matches.length === 1 ? matches[0].name : undefined;
}

/** The slash command in `line`, or undefined when the line is a message. */
export function parseSlashCommand(line: string): SlashCommand | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return undefined;
  const [typed = '', ...rest] = trimmed.slice(1).split(/\s+/);
  const remainder = rest.join(' ').trim() || undefined;
  switch (resolveCommandName(typed)) {
    case 'help':
      return { kind: 'help' };
    case 'new':
      return { kind: 'new' };
    case 'model':
      return { kind: 'model', id: rest[0] };
    case 'usage':
      return { kind: 'usage' };
    case 'resume':
      return { kind: 'resume', target: rest[0] };
    case 'compact':
      return { kind: 'compact', focus: remainder };
    case 'effort':
      return { kind: 'effort', level: rest[0]?.toLowerCase() };
    case 'status':
      return { kind: 'status' };
    case 'settings':
      return { kind: 'settings', key: rest[0]?.toLowerCase(), value: rest.slice(1).join(' ').trim() || undefined };
    case 'permissions':
      return { kind: 'permissions', args: remainder };
    case 'undo':
      return { kind: 'undo' };
    case 'jobs':
      return { kind: 'jobs', id: rest[0] };
    case 'kill':
      return { kind: 'kill', id: rest[0] };
    case 'exit':
      return { kind: 'exit' };
    default:
      return { kind: 'unknown', name: typed };
  }
}

export interface Suggestion {
  /** The whole line after choosing it, e.g. "/model kimi-k3". */
  value: string;
  /** What the menu shows, e.g. "/resume [n|id]". */
  label: string;
  description?: string;
  /**
   * Enter runs the line right away (a command, whose arguments are all
   * optional, or a complete value); otherwise it is put in the line to finish.
   */
  submit: boolean;
}

export interface SuggestionContext {
  models?: readonly string[];
  /** Recent sessions of the folder, as /resume numbers them. */
  sessions?: readonly { title: string }[];
  /** false when the current model has no reasoning effort: /effort then offers no levels. */
  effortSupported?: boolean;
}

export const MAX_SUGGESTIONS = 14;

const MODE_VALUES = PERMISSION_MODES.map((value) => ({ value, description: PERMISSION_MODE_DESCRIPTIONS[value] }));
const PERMISSION_OPTIONS = [
  { value: 'mode', description: 'Show or change the permission mode' },
  { value: 'allow', description: 'allow write|run <pattern>: write or run without asking' },
  { value: 'deny', description: 'deny read|write|run <pattern>: keep the model out' },
  { value: 'remove', description: 'remove <n>: remove a rule' },
];

function valueSuggestions(prefix: string, typed: string, values: readonly { value: string; description?: string }[]): Suggestion[] {
  const lower = typed.toLowerCase();
  const starts = values.filter((item) => item.value.toLowerCase().startsWith(lower));
  const contains = lower
    ? values.filter((item) => !item.value.toLowerCase().startsWith(lower) && item.value.toLowerCase().includes(lower))
    : [];
  return [...starts, ...contains].map((item) => ({ value: `${prefix}${item.value}`, label: item.value, description: item.description, submit: true }));
}

/**
 * What to offer for the line being typed: commands while the name is typed,
 * then models, effort levels, setting names and values, or saved sessions.
 * Empty for ordinary messages.
 */
export function slashSuggestions(line: string, context: SuggestionContext = {}): Suggestion[] {
  if (!line.startsWith('/') || line.startsWith('//')) return [];
  const match = /^\/(\S*)(?:(\s+)(.*))?$/s.exec(line);
  if (!match) return [];
  const [, typed, space, rest = ''] = match;

  if (space === undefined) {
    const lower = typed.toLowerCase();
    return SLASH_COMMANDS
      .filter((command) => command.name.startsWith(lower) || command.aliases?.some((alias) => alias.startsWith(lower)))
      .slice(0, MAX_SUGGESTIONS)
      .map((command) => ({
        value: `/${command.name}${command.args ? ' ' : ''}`,
        label: `/${command.name}${command.args ? ` ${command.args}` : ''}`,
        description: command.description,
        submit: true,
      }));
  }

  const name = resolveCommandName(typed);
  const models = (context.models ?? []).map((value) => ({ value }));
  const efforts = EFFORT_VALUES.map((value) => ({ value }));
  const switches = [{ value: 'on' }, { value: 'off' }];
  const words = rest.split(/\s+/);
  let result: Suggestion[] = [];
  if (name === 'model' && words.length === 1) result = valueSuggestions(`/${typed} `, words[0], models);
  else if (name === 'effort' && words.length === 1 && context.effortSupported !== false) {
    result = valueSuggestions(`/${typed} `, words[0], efforts);
  }
  else if (name === 'resume' && words.length === 1) {
    const sessions = (context.sessions ?? []).map((session, index) => ({ value: String(index + 1), description: session.title }));
    result = valueSuggestions(`/${typed} `, words[0], sessions);
  } else if (name === 'permissions') {
    const first = words[0].toLowerCase();
    if (words.length === 1) {
      result = valueSuggestions(`/${typed} `, words[0], PERMISSION_OPTIONS)
        .map((suggestion) => ({ ...suggestion, value: `${suggestion.value} `, submit: suggestion.label === 'mode' }));
    } else if (words.length === 2 && first === 'mode') {
      result = valueSuggestions(`/${typed} ${words[0]} `, words[1], MODE_VALUES);
    } else if (words.length === 2 && (first === 'allow' || first === 'deny')) {
      const targets = first === 'allow' ? [{ value: 'write' }, { value: 'run' }] : [{ value: 'read' }, { value: 'write' }, { value: 'run' }];
      result = valueSuggestions(`/${typed} ${words[0]} `, words[1], targets)
        .map((suggestion) => ({ ...suggestion, value: `${suggestion.value} `, submit: false }));
    }
  } else if (name === 'settings') {
    if (words.length === 1) {
      result = valueSuggestions(`/${typed} `, words[0], SETTING_KEYS.map((key) => ({ value: key, description: SETTING_DESCRIPTIONS[key] })))
        .map((suggestion) => ({ ...suggestion, value: `${suggestion.value} `, submit: false }));
    } else if (words.length === 2) {
      const key = words[0].toLowerCase();
      const values = key === 'model' ? models
        : key === 'effort' ? efforts
          : key === 'mode' ? MODE_VALUES
            : key === 'statusline' || key === 'autosave' || key === 'shellreply' ? switches : [];
      result = valueSuggestions(`/${typed} ${words[0]} `, words[1], values);
    }
  }
  return result.slice(0, MAX_SUGGESTIONS);
}

/** Which menu entry is highlighted, and whether the menu was dismissed with Escape. */
export interface MenuState {
  selected: number;
  /** The highlight was moved with the arrow keys. */
  moved: boolean;
  dismissed: boolean;
  /** The arrows are browsing history; they keep doing so until another key is pressed. */
  browsing: boolean;
}

export function newMenuState(): MenuState {
  return { selected: 0, moved: false, dismissed: false, browsing: false };
}

export interface MenuKey {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/** What to do with a key while the menu may be open. */
export type MenuAction =
  /** Not for the menu: readline handles it (typing, history, Ctrl+C...). */
  | { type: 'pass' }
  /** The menu changed (highlight or dismissed); the key is used up. */
  | { type: 'redraw' }
  /** Put this text in the line and keep editing. */
  | { type: 'fill'; line: string }
  /** Put this text in the line and submit it. */
  | { type: 'submit'; line: string };

/** A command name typed only in part, such as "/re", which Enter completes to the highlighted command. */
function isPartialCommandName(line: string): boolean {
  const match = /^\/(\S+)$/.exec(line);
  if (!match) return false;
  const name = match[1].toLowerCase();
  return !SLASH_COMMANDS.some((command) => command.name === name || command.aliases?.includes(name));
}

/**
 * The menu's key handling. Up and Down move the highlight (wrapping around),
 * Tab fills in the highlighted entry, Enter takes it (after the highlight was
 * moved, or while a command name is typed only in part) and Escape closes the
 * menu until the line changes. Every other key goes to readline and resets
 * the highlight, since the list follows the line. Once the arrows browse
 * history (the menu was closed), they keep browsing it even when a recalled
 * line opens the menu, until another key is pressed. Updates `state`.
 */
export function menuKey(state: MenuState, key: MenuKey, line: string, items: readonly Suggestion[]): MenuAction {
  const open = items.length > 0 && !state.dismissed;
  const plain = !key.ctrl && !key.meta;
  const arrow = plain && (key.name === 'up' || key.name === 'down');
  if (arrow && (!open || state.browsing)) {
    Object.assign(state, newMenuState(), { browsing: true });
    return { type: 'pass' };
  }
  if (open && arrow) {
    const count = items.length;
    const current = Math.min(state.selected, count - 1);
    state.selected = key.name === 'down' ? (current + 1) % count : (current - 1 + count) % count;
    state.moved = true;
    return { type: 'redraw' };
  }
  if (open && plain && key.name === 'tab') {
    const item = items[Math.min(state.selected, items.length - 1)];
    Object.assign(state, newMenuState());
    return { type: 'fill', line: item.value };
  }
  if (open && plain && key.name === 'return' && (state.moved || isPartialCommandName(line))) {
    const item = items[Math.min(state.selected, items.length - 1)];
    Object.assign(state, newMenuState());
    return item.submit ? { type: 'submit', line: item.value.trimEnd() } : { type: 'fill', line: item.value };
  }
  if (open && key.name === 'escape') {
    state.dismissed = true;
    return { type: 'redraw' };
  }
  Object.assign(state, newMenuState());
  return { type: 'pass' };
}

/**
 * readline's completer, for Tab when the menu is closed: it fills in the
 * first suggestion and never returns several, so readline does not print its
 * own list under the menu.
 */
export function completeSlashLine(line: string, context: SuggestionContext = {}): [string[], string] {
  const [first] = slashSuggestions(line, context);
  return [first && first.value !== line ? [first.value] : [], line];
}
