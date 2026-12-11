/**
 * What the model may do in the interactive session: the permission mode
 * (ask, auto-edit or plan) and the folder's allow/deny rules.
 *
 * The model only asks for a tool call; this code decides. That makes the
 * rules hold for every model, whether or not it follows the instructions.
 * The rules sit on top of the workspace's fixed limits (folder boundary,
 * secrets, .git, node_modules), which no mode or rule can lift.
 *
 * Rules live in ~/.venice/permissions.json, per folder, and never in the
 * folder itself: a cloned repository must not be able to grant itself access.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import { ensureConfigDir, getConfigDir } from './config.js';
import { writeFileAtomic } from './safe-write.js';

export const PERMISSION_MODES = ['ask', 'auto-edit', 'plan'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const PERMISSION_MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  ask: 'Every write and command asks for approval',
  'auto-edit': 'Writes inside the folder are applied without asking (/undo reverts them); commands still ask',
  plan: 'Read only: the model can look at files and plan, but not write or run commands',
};

export function isPermissionMode(value: string): value is PermissionMode {
  return (PERMISSION_MODES as readonly string[]).includes(value);
}

export function parsePermissionMode(value: string): PermissionMode {
  const mode = value.trim().toLowerCase();
  if (mode === 'auto' || mode === 'autoedit' || mode === 'accept-edits') return 'auto-edit';
  if (mode === 'default') return 'ask';
  if (isPermissionMode(mode)) return mode;
  throw new Error(`Unknown mode "${value}". Use one of: ${PERMISSION_MODES.join(', ')}`);
}

/** The mode after `mode` in the Shift+Tab cycle. */
export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  return PERMISSION_MODES[(PERMISSION_MODES.indexOf(mode) + 1) % PERMISSION_MODES.length];
}

export type RuleAction = 'allow' | 'deny';
export type RuleTarget = 'read' | 'write' | 'run';

export interface PermissionRule {
  action: RuleAction;
  target: RuleTarget;
  /**
   * For read and write: a path pattern relative to the folder, such as
   * src/**, *.md or docs/private. For run: a command, where * stands for
   * anything, such as "git status" or "git *".
   */
  pattern: string;
}

/** A command pattern cleaned up for storage: spaces collapsed. */
export function normalizeCommandPattern(pattern: string): string {
  const value = pattern.trim().replace(/\s+/g, ' ');
  if (value === '' || value.includes('\0')) throw new Error('Give a command pattern, e.g. git status or "npm run *"');
  return value;
}

/**
 * Whether `command` (spaces collapsed) matches a run pattern. A pattern
 * covers the command and the same command with more arguments ("git" covers
 * "git status", "npm test" covers "npm test -- --watch"); * stands for
 * anything; everything else is literal.
 */
export function matchesCommand(pattern: string, command: string): boolean {
  let source = pattern.split('*').map(escapeRegExp).join('.*');
  // "git *" also covers a bare "git".
  if (source.endsWith(' .*')) source = source.slice(0, -3);
  return new RegExp(`^${source}(?: .*)?$`).test(command);
}

/** One simple command of a line; `piped` when it reads the output of the one before it. */
export interface CommandPart {
  text: string;
  piped: boolean;
}

/**
 * The redirection at `index` (a ">" or "&>") when it cannot write a file:
 * "2>&1", ">&2", ">/dev/null", "2>>/dev/null", "&>/dev/null". Returns the
 * index after it, or undefined.
 */
function harmlessRedirection(command: string, index: number): number | undefined {
  let at = index;
  if (command[at] === '&') at++;
  if (command[at] !== '>') return undefined;
  at++;
  if (command[at] === '>') at++;
  if (command[index] !== '&' && command[at] === '&' && /[0-9-]/.test(command[at + 1] ?? '')) return at + 2;
  while (command[at] === ' ') at++;
  if (command.startsWith('/dev/null', at) && /^[\s;&|]?$/.test(command[at + 9] ?? '')) return at + 9;
  return undefined;
}

/**
 * The simple commands of a command line, split at ;, &&, ||, |, & and new
 * lines outside quotes, or undefined when the line has something a pattern
 * cannot judge: command substitution, a redirection that can touch a file,
 * subshells or an open quote. Harmless redirections such as 2>&1 are left
 * out of the parts.
 */
export function commandParts(command: string): CommandPart[] | undefined {
  const parts: CommandPart[] = [];
  let current = '';
  let piped = false;
  let quote: "'" | '"' | undefined;
  const finish = (nextPiped: boolean) => {
    parts.push({ text: current, piped });
    current = '';
    piped = nextPiped;
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const next = command[index + 1];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      current += char;
      continue;
    }
    if (char === '\\') {
      if (next === undefined) return undefined;
      current += char + next;
      index++;
      continue;
    }
    if (char === '`' || (char === '$' && (next === '(' || next === '{'))) return undefined;
    if (quote === '"') {
      if (char === '"') quote = undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '>' || (char === '&' && next === '>')) {
      const after = harmlessRedirection(command, index);
      if (after === undefined) return undefined;
      // A file descriptor written before it ("2>&1") belongs to the redirection.
      current = current.replace(/(^|\s)\d$/, '$1');
      index = after - 1;
      continue;
    }
    if ('<(){}'.includes(char)) return undefined;
    if (char === ';' || char === '|' || char === '&' || char === '\n') {
      const double = (char === '|' || char === '&') && next === char;
      finish(char === '|' && !double);
      if (double) index++;
      continue;
    }
    current += char;
  }
  if (quote) return undefined;
  finish(false);
  const cleaned = parts.map((part) => ({ ...part, text: part.text.trim().replace(/\s+/g, ' ') }));
  // A trailing & (background) leaves an empty last part; any other empty part is a syntax error.
  if (cleaned.length > 1 && cleaned[cleaned.length - 1].text === '' && /&\s*$/.test(command) && !/&&\s*$/.test(command)) cleaned.pop();
  return cleaned.every((part) => part.text !== '') ? cleaned : undefined;
}

/** The simple commands of a line as text (see commandParts). */
export function simpleCommands(command: string): string[] | undefined {
  return commandParts(command)?.map((part) => part.text);
}

/** The words of a simple command, quotes kept on the words they surround. */
function words(text: string): string[] {
  return text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
}

/** Commands that only print what they are given. */
const PRINTERS = new Set(['echo', 'printf', 'true', 'false', 'pwd', 'date']);
/** Filters harmless at the end of a pipe, and how many non-option arguments each may have (numbers do not count). */
const FILTERS: Record<string, number> = { head: 0, tail: 0, wc: 0, sort: 0, uniq: 0, cut: 0, tr: 2, grep: 1 };

/**
 * Whether a part is harmless without a rule: a printer, or a filter reading
 * a pipe without naming a file. Nothing with a $ (it could print a secret
 * from the environment, such as the API key).
 */
export function isHarmlessPart(part: CommandPart): boolean {
  if (part.text.includes('$')) return false;
  const [name, ...args] = words(part.text);
  if (PRINTERS.has(name)) return true;
  const allowed = FILTERS[name];
  if (allowed === undefined || !part.piped) return false;
  if (args.some((arg) => /^-(f|-file)/.test(arg) && name === 'grep')) return false;
  return args.filter((arg) => !arg.startsWith('-') && !/^\d+$/.test(arg)).length <= allowed;
}

/** Programs whose next word says what runs ("bash tools/x.sh", "node build.js"). */
const RUNNERS = new Set(['bash', 'sh', 'zsh', 'node', 'python', 'python3', 'deno', 'bun', 'ruby', 'perl']);

/**
 * The run rule to offer for a part that no rule covers, such as "git status"
 * for "git status --short", "bash tools/x.sh" for a script, "ls" for "ls -la";
 * undefined when no narrow rule fits (an inline script, a variable, an
 * environment assignment).
 */
export function suggestRunRule(part: string): string | undefined {
  if (part.includes('$') || part.includes('*')) return undefined;
  const [first, second] = words(part);
  if (!first || first.includes('=') || /["']/.test(first) || needsElevation(first)) return undefined;
  if (RUNNERS.has(first)) return second && !second.startsWith('-') && !/["']/.test(second) ? `${first} ${second}` : undefined;
  if (second && /^[a-z][\w:-]*$/.test(second)) {
    const third = words(part)[2];
    // "npm run build", not every npm script.
    if (second === 'run' && third && /^[\w:.-]+$/.test(third)) return `${first} ${second} ${third}`;
    return `${first} ${second}`;
  }
  return first;
}

/** sudo, doas and su always ask, whatever the rules say. */
export function needsElevation(command: string): boolean {
  return /(^|[\s;&|(`])(sudo|doas|su|pkexec)(\s|$)/.test(command);
}

export function formatRule(rule: PermissionRule): string {
  return `${rule.action} ${rule.target} ${rule.pattern}`;
}

/**
 * `pattern` cleaned up for storage: forward slashes, no leading "./" or
 * trailing "/". Absolute paths and ".." are refused, because rules only
 * ever describe paths inside the folder.
 */
export function normalizePattern(pattern: string): string {
  let value = pattern.trim().replace(/\\/g, '/');
  if (value === '' || value.includes('\0')) throw new Error('Give a path pattern, e.g. src/** or *.md');
  if (value.startsWith('/') || /^[a-z]:/i.test(value) || value.startsWith('~')) {
    throw new Error('Use a path relative to the folder, e.g. src/**');
  }
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/\/+$/, '').replace(/\/{2,}/g, '/');
  if (value === '' || value === '.') return '**';
  if (value.split('/').includes('..')) throw new Error('A pattern cannot contain ".."');
  return value;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/** The regular expression for a normalized pattern; `**` crosses folders, `*` and `?` do not. A trailing `/**` covers the folder itself too. */
export function patternRegExp(pattern: string): RegExp {
  let source = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '/' && pattern.slice(index + 1) === '**') {
      // "src/**" also covers the folder itself.
      source += '(?:/.*)?';
      break;
    }
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index++;
        if (pattern[index + 1] === '/') {
          index++;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`^${source}$`);
}

/**
 * Whether `rel` (a path relative to the folder, with forward slashes) falls
 * under `pattern`. A pattern without a slash matches a name in any folder,
 * as in .gitignore. A pattern also covers everything inside a folder it
 * matches, so "docs/private" covers "docs/private/plan.md".
 */
export function matchesPattern(pattern: string, rel: string): boolean {
  const regexp = patternRegExp(pattern);
  const parts = rel.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0) return pattern === '**';
  const anchored = pattern.includes('/');
  for (let end = 1; end <= parts.length; end++) {
    if (regexp.test(parts.slice(0, end).join('/'))) return true;
    if (!anchored && regexp.test(parts[end - 1])) return true;
  }
  return false;
}

export type WriteDecision =
  | { decision: 'allow'; reason: string }
  | { decision: 'ask'; reason?: string; suggest?: string[] }
  | { decision: 'deny'; reason: string };

/** The mode, the folder's rules and this session's "always" answers, and the decisions they give. */
export class PermissionPolicy {
  mode: PermissionMode;
  rules: PermissionRule[];
  /** Files answered "always" at the approval prompt, for this session only. */
  readonly allowedThisSession = new Set<string>();
  /** Commands answered "always" at the approval prompt, for this session only. */
  readonly commandsThisSession = new Set<string>();

  constructor(mode: PermissionMode = 'ask', rules: PermissionRule[] = []) {
    this.mode = mode;
    this.rules = rules;
  }

  private matching(rel: string, action: RuleAction, target: RuleTarget): PermissionRule | undefined {
    return this.rules.find((rule) => rule.action === action && rule.target === target && matchesPattern(rule.pattern, rel));
  }

  /** The deny rule that hides `rel` from the model (for list, read and write), if any. */
  readDenial(rel: string): PermissionRule | undefined {
    return this.matching(rel, 'deny', 'read');
  }

  /**
   * Whether a write to `rel` goes ahead, needs the user, or is refused.
   * Deny rules win over everything, then plan mode, then allow rules, then
   * auto-edit, then the session's "always" answers.
   */
  decideWrite(rel: string): WriteDecision {
    const denied = this.readDenial(rel) ?? this.matching(rel, 'deny', 'write');
    if (denied) return { decision: 'deny', reason: `blocked by the permission rule "${formatRule(denied)}"` };
    if (this.mode === 'plan') return { decision: 'deny', reason: 'the session is in plan mode (read only)' };
    const allowed = this.matching(rel, 'allow', 'write');
    if (allowed) return { decision: 'allow', reason: `rule "${formatRule(allowed)}"` };
    if (this.mode === 'auto-edit') return { decision: 'allow', reason: 'auto-edit' };
    if (this.allowedThisSession.has(rel)) return { decision: 'allow', reason: 'allowed for this session' };
    return { decision: 'ask' };
  }

  /**
   * Whether the model may run `command`. Deny rules win (any part of the
   * line), then plan mode; sudo always asks; allow rules apply only when
   * every part of the line matches one; then the session's "always"
   * answers. auto-edit does not cover commands.
   */
  decideCommand(command: string): WriteDecision {
    const line = command.trim().replace(/\s+/g, ' ');
    const parts = commandParts(line);
    const texts = parts?.map((part) => part.text) ?? [];
    const denied = this.rules.find((rule) => rule.action === 'deny' && rule.target === 'run'
      && (matchesCommand(rule.pattern, line) || texts.some((text) => matchesCommand(rule.pattern, text))));
    if (denied) return { decision: 'deny', reason: `blocked by the permission rule "${formatRule(denied)}"` };
    if (this.mode === 'plan') return { decision: 'deny', reason: 'the session is in plan mode (read only)' };
    if (needsElevation(line)) return { decision: 'ask', reason: 'sudo always asks' };
    if (this.commandsThisSession.has(line)) return { decision: 'allow', reason: 'allowed for this session' };
    if (!parts) {
      return { decision: 'ask', reason: 'rules cannot judge this line ($(…), backticks, a redirection to a file, a subshell or an open quote)' };
    }
    const reasons: string[] = [];
    const uncovered: string[] = [];
    for (const part of parts) {
      const rule = this.rules.find((candidate) => candidate.action === 'allow' && candidate.target === 'run' && matchesCommand(candidate.pattern, part.text));
      if (rule) {
        const reason = `rule "${formatRule(rule)}"`;
        if (!reasons.includes(reason)) reasons.push(reason);
      } else if (isHarmlessPart(part)) {
        if (!reasons.includes('harmless output commands')) reasons.push('harmless output commands');
      } else if (!uncovered.includes(part.text)) {
        uncovered.push(part.text);
      }
    }
    if (uncovered.length === 0) return { decision: 'allow', reason: reasons.join(', ') };
    const suggestions = uncovered.map(suggestRunRule);
    return {
      decision: 'ask',
      reason: `no run rule covers ${uncovered.map((text) => `"${text.length > 60 ? `${text.slice(0, 59)}…` : text}"`).join(', ')}`,
      ...(suggestions.every((rule) => rule !== undefined) ? { suggest: [...new Set(suggestions as string[])] } : {}),
    };
  }
}

export type PermissionsCommand =
  | { kind: 'list' }
  | { kind: 'add'; rule: PermissionRule }
  | { kind: 'remove'; index: number }
  | { kind: 'mode'; mode?: PermissionMode };

export const PERMISSIONS_USAGE = [
  '/permissions                         show the mode and the rules',
  '/permissions mode [ask|auto-edit|plan]',
  '/permissions add                     pick a new rule step by step',
  '/permissions allow write <pattern>   write without asking, e.g. src/**',
  '/permissions deny write <pattern>    never write there',
  '/permissions deny read <pattern>     hide from the model entirely',
  '/permissions allow run <command>     run it, with any arguments, without asking, e.g. git',
  '/permissions deny run <command>      never run it, e.g. git push *',
  '/permissions remove <n>              remove rule n',
].join('\n');

/** What `/permissions <args>` asks for. */
export function parsePermissionsCommand(args: string | undefined): PermissionsCommand {
  let words = (args ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { kind: 'list' };
  // "add allow run git *" is the long form of "allow run git *".
  if (words[0].toLowerCase() === 'add') {
    words = words.slice(1);
    const action = words[0]?.toLowerCase();
    if (action !== 'allow' && action !== 'deny') throw new Error('Say allow or deny: /permissions add allow run git *');
  }
  const [first, second, ...rest] = words;
  switch (first.toLowerCase()) {
    case 'mode':
      return second === undefined ? { kind: 'mode' } : { kind: 'mode', mode: parsePermissionMode(second) };
    case 'remove':
    case 'rm':
    case 'delete': {
      const index = Number(second);
      if (!Number.isInteger(index) || index < 1) throw new Error('Give the number of the rule: /permissions remove <n>');
      return { kind: 'remove', index };
    }
    case 'allow':
    case 'deny': {
      const target = second?.toLowerCase();
      if (target !== 'read' && target !== 'write' && target !== 'run') {
        throw new Error(`Use read, write or run: /permissions ${first.toLowerCase()} write <pattern>`);
      }
      if (first.toLowerCase() === 'allow' && target === 'read') {
        throw new Error('Reading inside the folder is already allowed; only deny read rules exist.');
      }
      const misplaced = rest[0]?.toLowerCase();
      if (rest.length > 1 && (misplaced === 'run' || misplaced === 'read' || misplaced === 'write')) {
        // "allow write run git" names two targets; the second was meant.
        throw new Error(`Give one target: /permissions ${first.toLowerCase()} ${misplaced} ${rest.slice(1).join(' ')}`);
      }
      const pattern = target === 'run' ? normalizeCommandPattern(rest.join(' ')) : normalizePattern(rest.join(' '));
      return { kind: 'add', rule: { action: first.toLowerCase() as RuleAction, target, pattern } };
    }
    default:
      throw new Error(`Unknown /permissions option "${first}".\n${PERMISSIONS_USAGE}`);
  }
}

const MAX_RULES = 200;

function isRule(value: unknown): value is PermissionRule {
  if (typeof value !== 'object' || value === null) return false;
  const rule = value as Record<string, unknown>;
  return (rule.action === 'allow' || rule.action === 'deny')
    && (rule.target === 'read' || rule.target === 'write' || rule.target === 'run')
    && typeof rule.pattern === 'string';
}

function permissionsFile(baseDir: string | undefined): string {
  if (baseDir === undefined) {
    ensureConfigDir();
    return path.join(getConfigDir(), 'permissions.json');
  }
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  return path.join(baseDir, 'permissions.json');
}

type PermissionsFile = { folders: Record<string, PermissionRule[]> };

function readFile(file: string): PermissionsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { folders: {} };
  }
  const folders = (parsed as { folders?: unknown } | null)?.folders;
  if (typeof folders !== 'object' || folders === null || Array.isArray(folders)) return { folders: {} };
  return { folders: folders as Record<string, PermissionRule[]> };
}

/** The saved rules of `root`; broken entries are skipped, never fatal. */
export function loadPermissionRules(root: string, baseDir?: string): PermissionRule[] {
  const rules = readFile(permissionsFile(baseDir)).folders[root];
  if (!Array.isArray(rules)) return [];
  const valid: PermissionRule[] = [];
  for (const rule of rules.slice(0, MAX_RULES)) {
    if (!isRule(rule)) continue;
    if (rule.action === 'allow' && rule.target === 'read') continue;
    try {
      const pattern = rule.target === 'run' ? normalizeCommandPattern(rule.pattern) : normalizePattern(rule.pattern);
      valid.push({ action: rule.action, target: rule.target, pattern });
    } catch {
      // A hand-edited pattern that is not valid any more.
    }
  }
  return valid;
}

/** Saves the rules of `root`, keeping other folders' rules. The file is readable only by the user. */
export function savePermissionRules(root: string, rules: readonly PermissionRule[], baseDir?: string): void {
  if (rules.length > MAX_RULES) throw new Error(`At most ${MAX_RULES} rules per folder.`);
  const file = permissionsFile(baseDir);
  const data = readFile(file);
  if (rules.length === 0) delete data.folders[root];
  else data.folders[root] = rules.map((rule) => ({ ...rule }));
  writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}
