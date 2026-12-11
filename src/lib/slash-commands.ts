/**
 * The interactive session's slash commands: their names and help, parsing a
 * typed line, and the suggestions shown under the prompt and used by Tab.
 */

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
  { name: 'settings', aliases: ['config'], args: '[key value]', description: 'Show or change saved settings' },
  { name: 'usage', description: 'Tokens used in this session' },
  { name: 'exit', aliases: ['quit'], description: 'Quit (or Ctrl+D)' },
];

export const SETTING_KEYS = ['model', 'effort', 'statusline', 'autosave'] as const;

const SETTING_DESCRIPTIONS: Record<(typeof SETTING_KEYS)[number], string> = {
  model: 'Default model for new sessions',
  effort: 'Default reasoning effort',
  statusline: 'Status bar under the prompt (on|off)',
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
    'The model can list and read files in the folder; every write is shown as a',
    'diff and needs your approval. Ctrl+C cancels the current reply.',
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
}

export interface SuggestionContext {
  models?: readonly string[];
  /** Recent sessions of the folder, as /resume numbers them. */
  sessions?: readonly { title: string }[];
}

export const MAX_SUGGESTIONS = 10;

function valueSuggestions(prefix: string, typed: string, values: readonly { value: string; description?: string }[]): Suggestion[] {
  const lower = typed.toLowerCase();
  const starts = values.filter((item) => item.value.toLowerCase().startsWith(lower));
  const contains = lower
    ? values.filter((item) => !item.value.toLowerCase().startsWith(lower) && item.value.toLowerCase().includes(lower))
    : [];
  return [...starts, ...contains].map((item) => ({ value: `${prefix}${item.value}`, label: item.value, description: item.description }));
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
      }));
  }

  const name = resolveCommandName(typed);
  const models = (context.models ?? []).map((value) => ({ value }));
  const efforts = EFFORT_VALUES.map((value) => ({ value }));
  const switches = [{ value: 'on' }, { value: 'off' }];
  const words = rest.split(/\s+/);
  let result: Suggestion[] = [];
  if (name === 'model' && words.length === 1) result = valueSuggestions(`/${typed} `, words[0], models);
  else if (name === 'effort' && words.length === 1) result = valueSuggestions(`/${typed} `, words[0], efforts);
  else if (name === 'resume' && words.length === 1) {
    const sessions = (context.sessions ?? []).map((session, index) => ({ value: String(index + 1), description: session.title }));
    result = valueSuggestions(`/${typed} `, words[0], sessions);
  } else if (name === 'settings') {
    if (words.length === 1) {
      result = valueSuggestions(`/${typed} `, words[0], SETTING_KEYS.map((key) => ({ value: key, description: SETTING_DESCRIPTIONS[key] })))
        .map((suggestion) => ({ ...suggestion, value: `${suggestion.value} ` }));
    } else if (words.length === 2) {
      const key = words[0].toLowerCase();
      const values = key === 'model' ? models : key === 'effort' ? efforts : key === 'statusline' || key === 'autosave' ? switches : [];
      result = valueSuggestions(`/${typed} ${words[0]} `, words[1], values);
    }
  }
  return result.slice(0, MAX_SUGGESTIONS);
}

/**
 * readline's completer: Tab replaces the line with the first suggestion, the
 * one the menu highlights. It never returns several, so readline does not
 * print its own list under the menu.
 */
export function completeSlashLine(line: string, context: SuggestionContext = {}): [string[], string] {
  const [first] = slashSuggestions(line, context);
  return [first && first.value !== line ? [first.value] : [], line];
}
