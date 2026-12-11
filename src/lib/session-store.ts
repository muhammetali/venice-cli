/**
 * Saved interactive sessions (for /resume and `venice --continue`) and the
 * session's own settings. Sessions live in ~/.venice/sessions/<id>.json,
 * settings in ~/.venice/session-settings.json, both readable only by the user.
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureConfigDir, getConfigDir } from './config.js';
import { writeFileAtomic } from './safe-write.js';
import { REASONING_EFFORTS, type ReasoningEffort } from './structured-output.js';
import { isPermissionMode, type PermissionMode } from './permissions.js';
import { messageContentToText, type Message } from '../types/index.js';

/** Saved sessions kept on disk; the oldest are removed past this. */
export const MAX_SAVED_SESSIONS = 100;

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TITLE_LENGTH = 60;

export interface SessionUsage {
  prompt_tokens: number;
  completion_tokens: number;
}

export interface SessionRecord {
  id: string;
  /** The folder the session worked in. */
  root: string;
  model: string;
  effort?: ReasoningEffort;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** The conversation without the system prompt, which is rebuilt on resume. */
  messages: Message[];
  usage: SessionUsage;
}

export interface SessionSettings {
  /** Reasoning effort for new sessions; undefined leaves it to the model. */
  effort?: ReasoningEffort;
  /** Permission mode new sessions start in; undefined is ask. */
  mode?: PermissionMode;
  /** Show the status bar. */
  statusline: boolean;
  /** Save the conversation after every reply. */
  autosave: boolean;
  /** After a !command the model reads the output and replies at once; undefined is on. */
  shellreply?: boolean;
}

export const DEFAULT_SESSION_SETTINGS: SessionSettings = { statusline: true, autosave: true };

export function newSessionId(): string {
  return randomUUID();
}

export function isSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value);
}

function sessionsDir(baseDir: string): string {
  return path.join(baseDir, 'sessions');
}

function ensureDir(dir: string): void {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  else if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Not a directory: ${dir}`);
}

function prepareBaseDir(baseDir: string | undefined): string {
  if (baseDir !== undefined) {
    ensureDir(baseDir);
    return baseDir;
  }
  ensureConfigDir();
  return getConfigDir();
}

/** The first line of the first user message, shortened: the session's name in /resume. */
export function sessionTitle(messages: readonly Message[]): string {
  const first = messages.find((message) => message.role === 'user');
  if (!first) return '(empty)';
  const text = messageContentToText(first.content).replace(/\s+/g, ' ').trim();
  if (text.length === 0) return '(attachment)';
  return text.length > TITLE_LENGTH ? `${text.slice(0, TITLE_LENGTH - 1)}…` : text;
}

/**
 * Attachments are saved as placeholders such as [image]: a resumed session
 * keeps the conversation, not the bytes of every file that was attached.
 */
export function messagesForStorage(messages: readonly Message[]): Message[] {
  return messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({ ...message, content: messageContentToText(message.content) }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMessage(value: unknown): value is Message {
  return isRecord(value) &&
    typeof value.role === 'string' &&
    ['user', 'assistant', 'tool'].includes(value.role) &&
    typeof value.content === 'string';
}

function parseRecord(value: unknown): SessionRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { id, root, model, effort, title, createdAt, updatedAt, messages, usage } = value;
  if (typeof id !== 'string' || !isSessionId(id)) return undefined;
  if (typeof root !== 'string' || typeof model !== 'string' || typeof title !== 'string') return undefined;
  if (typeof createdAt !== 'string' || typeof updatedAt !== 'string') return undefined;
  if (!Array.isArray(messages) || !messages.every(isMessage)) return undefined;
  if (effort !== undefined && !REASONING_EFFORTS.includes(effort as ReasoningEffort)) return undefined;
  const counts = isRecord(usage) ? usage : {};
  const count = (field: unknown) => (Number.isSafeInteger(field) && (field as number) >= 0 ? field as number : 0);
  return {
    id,
    root,
    model,
    ...(effort !== undefined ? { effort: effort as ReasoningEffort } : {}),
    title,
    createdAt,
    updatedAt,
    messages,
    usage: { prompt_tokens: count(counts.prompt_tokens), completion_tokens: count(counts.completion_tokens) },
  };
}

function readJson(file: string): unknown {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Not a regular file: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

export function saveSession(record: SessionRecord, baseDir?: string): void {
  if (!isSessionId(record.id)) throw new Error(`Invalid session id: ${record.id}`);
  const dir = sessionsDir(prepareBaseDir(baseDir));
  ensureDir(dir);
  const stored: SessionRecord = { ...record, messages: messagesForStorage(record.messages) };
  writeFileAtomic(path.join(dir, `${record.id}.json`), JSON.stringify(stored, null, 2), { mode: 0o600 });
  pruneSessions(dir);
}

export function loadSession(id: string, baseDir?: string): SessionRecord | undefined {
  if (!isSessionId(id)) return undefined;
  const file = path.join(sessionsDir(prepareBaseDir(baseDir)), `${id}.json`);
  try {
    return parseRecord(readJson(file));
  } catch {
    return undefined;
  }
}

/** Saved sessions, most recently updated first; only those of `root` when given. Unreadable files are skipped. */
export function listSessions(options: { root?: string; baseDir?: string } = {}): SessionRecord[] {
  const dir = sessionsDir(prepareBaseDir(options.baseDir));
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const records: SessionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || !isSessionId(name.slice(0, -5))) continue;
    let record: SessionRecord | undefined;
    try {
      record = parseRecord(readJson(path.join(dir, name)));
    } catch {
      continue;
    }
    if (record && (options.root === undefined || record.root === options.root)) records.push(record);
  }
  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * The session `target` names in `sessions`: a 1-based number from the list
 * /resume prints, or the start of an id (at least 4 characters, and unique).
 */
export function findSession(sessions: readonly SessionRecord[], target: string): SessionRecord | undefined {
  const trimmed = target.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) return sessions[Number(trimmed) - 1];
  if (trimmed.length < 4) return undefined;
  const matches = sessions.filter((session) => session.id.startsWith(trimmed));
  return matches.length === 1 ? matches[0] : undefined;
}

function pruneSessions(dir: string): void {
  let entries: { file: string; mtime: number }[];
  try {
    entries = fs.readdirSync(dir)
      .filter((name) => name.endsWith('.json') && isSessionId(name.slice(0, -5)))
      .map((name) => {
        const file = path.join(dir, name);
        return { file, mtime: fs.statSync(file).mtimeMs };
      });
  } catch {
    return;
  }
  if (entries.length <= MAX_SAVED_SESSIONS) return;
  entries.sort((a, b) => b.mtime - a.mtime);
  for (const { file } of entries.slice(MAX_SAVED_SESSIONS)) fs.rmSync(file, { force: true });
}

function settingsFile(baseDir: string): string {
  return path.join(baseDir, 'session-settings.json');
}

/** The saved settings; a missing or unreadable file gives the defaults. */
export function loadSessionSettings(baseDir?: string): SessionSettings {
  let parsed: unknown;
  try {
    parsed = readJson(settingsFile(prepareBaseDir(baseDir)));
  } catch {
    return { ...DEFAULT_SESSION_SETTINGS };
  }
  const settings = { ...DEFAULT_SESSION_SETTINGS };
  if (!isRecord(parsed)) return settings;
  if (typeof parsed.statusline === 'boolean') settings.statusline = parsed.statusline;
  if (typeof parsed.autosave === 'boolean') settings.autosave = parsed.autosave;
  if (typeof parsed.shellreply === 'boolean') settings.shellreply = parsed.shellreply;
  if (typeof parsed.mode === 'string' && isPermissionMode(parsed.mode)) settings.mode = parsed.mode;
  if (typeof parsed.effort === 'string' && REASONING_EFFORTS.includes(parsed.effort as ReasoningEffort)) {
    settings.effort = parsed.effort as ReasoningEffort;
  }
  return settings;
}

export function saveSessionSettings(settings: SessionSettings, baseDir?: string): void {
  const file = settingsFile(prepareBaseDir(baseDir));
  writeFileAtomic(file, JSON.stringify(settings, null, 2), { mode: 0o600 });
}
