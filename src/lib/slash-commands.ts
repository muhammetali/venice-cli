/**
 * The interactive session's slash commands: their names and help, parsing a
 * typed line, and the suggestions shown under the prompt and used by Tab.
 */

import { PERMISSION_MODE_DESCRIPTIONS, PERMISSION_MODES } from './permissions.js';
import { REASONING_EFFORTS } from './structured-output.js';

/** One value an argument can take. */
export interface Choice {
  value: string;
  description?: string;
  /** Another word follows it, so choosing it fills it in instead of running the line. */
  more?: boolean;
  /** The value in use now; a picker starts on it. */
  current?: boolean;
}

/** What the next word of a command can be: one of some choices, free text, or nothing more. */
export type ArgumentStep =
  | { kind: 'choices'; choices: Choice[] }
  | { kind: 'text'; hint: string }
  | { kind: 'none' };

/** What the session knows that the choices depend on. */
export interface SuggestionContext {
  /** Model ids that can use tools. */
  models?: readonly string[];
  /** A short note per model id, such as "ctx 256k, effort, vision". */
  modelNotes?: Readonly<Record<string, string>>;
  /** The sessions /resume numbers, in that order. */
  sessions?: readonly { title: string; detail?: string }[];
  /** false when the current model has no reasoning effort: /effort then offers no levels. */
  effortSupported?: boolean;
  /** Current values, marked in the choices. */
  current?: { model?: string; effort?: string; mode?: string; settings?: Readonly<Partial<Record<SettingKey, string>>> };
  /** The folder's permission rules as /permissions numbers them, e.g. "allow run git *". */
  rules?: readonly string[];
  /** Background shell commands. */
  jobs?: readonly { id: number; command: string; running: boolean }[];
}

export interface SlashCommandInfo {
  name: string;
  aliases?: string[];
  /** Argument hint shown after the name, such as "[id]". */
  args?: string;
  description: string;
  /** The next word after `words`: the one source for the menu while typing and for the picker. */
  choices?: (words: readonly string[], context: SuggestionContext) => ArgumentStep;
  /**
   * Run without arguments on a terminal, the command opens a picker of its
   * first argument: 'instead' of what it prints, or 'after' it (an overview
   * worth keeping, such as the settings and their values).
   */
  picker?: 'instead' | 'after';
}

const NONE: ArgumentStep = { kind: 'none' };

function choices(list: Choice[]): ArgumentStep {
  return list.length > 0 ? { kind: 'choices', choices: list } : NONE;
}

/** `list` with the current value marked. */
function markCurrent(list: Choice[], current: string | undefined): Choice[] {
  return list.map((choice) => choice.value === current
    ? { ...choice, current: true, description: choice.description ? `${choice.description} · current` : 'current' }
    : choice);
}

function modelChoices(context: SuggestionContext, current: string | undefined): Choice[] {
  return markCurrent((context.models ?? []).map((value) => ({ value, description: context.modelNotes?.[value] })), current);
}

function effortChoices(current: string | undefined): Choice[] {
  return markCurrent(EFFORT_VALUES.map((value) => ({ value })), current ?? 'default');
}

function modeChoices(current: string | undefined): Choice[] {
  return markCurrent(PERMISSION_MODES.map((value) => ({ value, description: PERMISSION_MODE_DESCRIPTIONS[value] })), current);
}

/** The values of a setting, or undefined for an unknown setting. */
function settingChoices(key: string, context: SuggestionContext): Choice[] | undefined {
  const current = context.current?.settings?.[key as SettingKey];
  switch (key) {
    case 'model':
      return modelChoices(context, current);
    case 'effort':
      return effortChoices(current);
    case 'mode':
      return modeChoices(current);
    case 'statusline':
    case 'autosave':
    case 'shellreply':
      return markCurrent([{ value: 'on' }, { value: 'off' }], current);
    default:
      return undefined;
  }
}

/** The rule targets of an action, with what a rule of each kind does. */
const RULE_TARGETS: Record<'allow' | 'deny', Choice[]> = {
  allow: [
    { value: 'write', description: 'Write matching files without asking', more: true },
    { value: 'run', description: 'Run matching commands without asking', more: true },
  ],
  deny: [
    { value: 'read', description: "Hide matching files from the model's file tools", more: true },
    { value: 'write', description: 'Never write matching files', more: true },
    { value: 'run', description: 'Never run matching commands', more: true },
  ],
};

const RULE_PATTERN_HINTS: Record<string, string> = {
  read: 'Type a path pattern to hide, e.g. docs/private or *.secret',
  write: 'Type a path pattern, e.g. src/** or *.md',
  run: 'Type a command; it covers the same command with any arguments, e.g. git or npm test',
};

function permissionChoices(words: readonly string[], context: SuggestionContext): ArgumentStep {
  const lower = words.map((word) => word.toLowerCase());
  if (lower.length === 0) {
    const rules = context.rules ?? [];
    return choices([
      { value: 'mode', description: 'Change the permission mode', more: true },
      { value: 'add', description: 'New rule: allow or deny writes, commands or reads', more: true },
      ...(rules.length > 0 ? [{ value: 'remove', description: 'Remove a rule', more: true }] : []),
    ]);
  }
  const [first] = lower;
  if (first === 'mode') return lower.length === 1 ? choices(modeChoices(context.current?.mode)) : NONE;
  if (first === 'remove' || first === 'rm' || first === 'delete') {
    return lower.length === 1 ? choices((context.rules ?? []).map((rule, index) => ({ value: String(index + 1), description: rule }))) : NONE;
  }
  // "add allow run <pattern>" and the short "allow run <pattern>" are the same rule.
  const rule = first === 'add' ? lower.slice(1) : lower;
  if (first === 'add' && rule.length === 0) {
    return choices([
      { value: 'allow', description: 'Let the model do something without asking', more: true },
      { value: 'deny', description: 'Never let the model do something', more: true },
    ]);
  }
  const action = rule[0];
  if (action !== 'allow' && action !== 'deny') return NONE;
  if (rule.length === 1) return choices(RULE_TARGETS[action]);
  if (rule.length === 2 && RULE_TARGETS[action].some((target) => target.value === rule[1])) {
    return { kind: 'text', hint: RULE_PATTERN_HINTS[rule[1]] };
  }
  return NONE;
}

export const SLASH_COMMANDS: readonly SlashCommandInfo[] = [
  { name: 'help', aliases: ['?'], description: 'Show the commands' },
  { name: 'new', aliases: ['clear'], description: 'Start a new conversation' },
  {
    name: 'resume',
    aliases: ['continue'],
    args: '[n|id]',
    description: "Pick one of this folder's saved sessions to continue",
    picker: 'instead',
    choices: (words, context) => (words.length > 0 ? NONE : choices((context.sessions ?? []).map((session, index) => ({
      value: String(index + 1),
      description: session.detail ? `${session.title} · ${session.detail}` : session.title,
    })))),
  },
  {
    name: 'compact',
    args: '[focus]',
    description: 'Replace the conversation with a summary to free context',
    choices: (words) => (words.length > 0 ? NONE : { kind: 'text', hint: 'Optionally say what the summary should keep, then press Enter' }),
  },
  {
    name: 'model',
    args: '[id]',
    description: 'Pick the model for this session',
    picker: 'instead',
    choices: (words, context) => (words.length > 0 ? NONE : choices(modelChoices(context, context.current?.model))),
  },
  {
    name: 'effort',
    args: '[level]',
    description: 'Pick the reasoning effort',
    picker: 'instead',
    choices: (words, context) => (words.length > 0 || context.effortSupported === false ? NONE : choices(effortChoices(context.current?.effort))),
  },
  { name: 'status', description: 'Model, context, API key, balance and rate limits' },
  {
    name: 'permissions',
    aliases: ['perms'],
    args: '[args]',
    description: 'Show the permission mode and rules; change the mode, add or remove rules',
    picker: 'after',
    choices: permissionChoices,
  },
  { name: 'undo', description: "Revert the files changed in the model's last turn" },
  {
    name: 'jobs',
    args: '[n]',
    description: 'Shell commands in the background, or the output of one',
    picker: 'instead',
    choices: (words, context) => (words.length > 0 ? NONE : choices((context.jobs ?? []).map((job) => ({
      value: String(job.id),
      description: `${job.running ? 'running' : 'ended'} · ${job.command}`,
    })))),
  },
  {
    name: 'kill',
    args: '<n>',
    description: 'Stop a shell command running in the background',
    picker: 'instead',
    choices: (words, context) => (words.length > 0 ? NONE : choices((context.jobs ?? [])
      .filter((job) => job.running)
      .map((job) => ({ value: String(job.id), description: job.command })))),
  },
  {
    name: 'settings',
    aliases: ['config'],
    args: '[key value]',
    description: 'Show the saved settings and change one',
    picker: 'after',
    choices: (words, context) => {
      if (words.length === 0) {
        return choices(SETTING_KEYS.map((key) => {
          const now = context.current?.settings?.[key];
          return { value: key, description: `${SETTING_DESCRIPTIONS[key]}${now ? ` · now ${now}` : ''}`, more: true };
        }));
      }
      if (words.length > 1) return NONE;
      const values = settingChoices(words[0].toLowerCase(), context);
      if (!values) return NONE;
      return words[0].toLowerCase() === 'model' && values.length === 0 ? { kind: 'text', hint: 'Type a model id' } : choices(values);
    },
  },
  { name: 'usage', description: 'Tokens used in this session' },
  { name: 'exit', aliases: ['quit'], description: 'Quit (or Ctrl+D)' },
];

/** The command `name` (as resolved), if it exists. */
export function commandInfo(name: string | undefined): SlashCommandInfo | undefined {
  return SLASH_COMMANDS.find((command) => command.name === name);
}

export const SETTING_KEYS = ['model', 'effort', 'mode', 'statusline', 'autosave', 'shellreply'] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

const SETTING_DESCRIPTIONS: Record<SettingKey, string> = {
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
    'Run /resume, /model, /effort, /settings or /permissions alone to pick with the arrow keys.',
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
  /** The value in use now. */
  current?: boolean;
}

/** The longest the menu gets on screen; longer lists scroll with the highlight. */
export const MAX_SUGGESTIONS = 10;

function valueSuggestions(prefix: string, typed: string, values: readonly Choice[]): Suggestion[] {
  const lower = typed.toLowerCase();
  const starts = values.filter((item) => item.value.toLowerCase().startsWith(lower));
  const contains = lower
    ? values.filter((item) => !item.value.toLowerCase().startsWith(lower)
      // Three letters and more also find a description, such as a session's title.
      && (item.value.toLowerCase().includes(lower) || (lower.length >= 3 && (item.description ?? '').toLowerCase().includes(lower))))
    : [];
  return [...starts, ...contains].map((item) => ({
    value: `${prefix}${item.value}${item.more ? ' ' : ''}`,
    label: item.value,
    description: item.description,
    submit: !item.more,
    ...(item.current ? { current: true } : {}),
  }));
}

/** Where a picker's highlight starts: on the value in use, else on the first entry. */
export function pickerSelection(items: readonly Suggestion[]): number {
  return Math.max(0, items.findIndex((item) => item.current));
}

/** The line split into the command, the words already finished and the word being typed. */
function splitLine(line: string): { typed: string; done: string[]; last: string; spaced: boolean } | undefined {
  if (!line.startsWith('/') || line.startsWith('//')) return undefined;
  const match = /^\/(\S*)(?:(\s+)(.*))?$/s.exec(line);
  if (!match) return undefined;
  const [, typed, space, rest = ''] = match;
  const words = rest.split(/\s+/);
  return { typed, done: words.slice(0, -1).filter(Boolean), last: words[words.length - 1], spaced: space !== undefined };
}

/** The step after the finished words of `line`, from the command's own choices. */
export function argumentStep(line: string, context: SuggestionContext = {}): ArgumentStep {
  const parts = splitLine(line);
  if (!parts?.spaced) return NONE;
  return commandInfo(resolveCommandName(parts.typed))?.choices?.(parts.done, context) ?? NONE;
}

/** What to type when the next word is free text, e.g. "Type a path pattern, e.g. src/**". */
export function argumentHint(line: string, context: SuggestionContext = {}): string | undefined {
  const step = argumentStep(line, context);
  return step.kind === 'text' ? step.hint : undefined;
}

/**
 * What to offer for the line being typed: commands while the name is typed,
 * then the choices the command gives for the word being typed. Empty for
 * ordinary messages and free-text words. Not cut to a length; the menu
 * scrolls.
 */
export function slashSuggestions(line: string, context: SuggestionContext = {}): Suggestion[] {
  const parts = splitLine(line);
  if (!parts) return [];
  if (!parts.spaced) {
    const lower = parts.typed.toLowerCase();
    return SLASH_COMMANDS
      .filter((command) => command.name.startsWith(lower) || command.aliases?.some((alias) => alias.startsWith(lower)))
      .map((command) => ({
        value: `/${command.name}${command.args ? ' ' : ''}`,
        label: `/${command.name}${command.args ? ` ${command.args}` : ''}`,
        description: command.description,
        submit: true,
      }));
  }
  const step = argumentStep(line, context);
  if (step.kind !== 'choices') return [];
  const prefix = `/${parts.typed} ${parts.done.map((word) => `${word} `).join('')}`;
  return valueSuggestions(prefix, parts.last, step.choices);
}

/**
 * The line a picker starts from when `line` runs a command alone, such as
 * "/resume " for "/resume", or undefined when it does not open one (it has
 * arguments, no picker, or nothing to pick).
 */
export function pickerStart(line: string, context: SuggestionContext = {}): { line: string; mode: 'instead' | 'after' } | undefined {
  const match = /^\/(\S+)$/.exec(line.trim());
  if (!match) return undefined;
  const info = commandInfo(resolveCommandName(match[1]));
  if (!info?.picker) return undefined;
  const start = `/${match[1]} `;
  const step = argumentStep(start, context);
  return step.kind === 'choices' ? { line: start, mode: info.picker } : undefined;
}

/** The first and last (exclusive) entries shown of `count`, so `selected` stays in view. */
export function menuWindow(count: number, selected: number, size = MAX_SUGGESTIONS): { start: number; end: number } {
  if (count <= size) return { start: 0, end: count };
  const current = Math.max(0, Math.min(selected, count - 1));
  const start = Math.max(0, Math.min(current - Math.floor(size / 2), count - size));
  return { start, end: start + size };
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
