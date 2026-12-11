/**
 * The folder the interactive session works in, and the file tools the model
 * gets for it.
 *
 * - Paths stay inside the folder, including through symbolic links.
 * - Secrets (.env files, private keys, credentials) and .git / node_modules
 *   cannot be read, listed or written.
 * - A write changes nothing on disk until `confirm` approves the diff
 *   (the session's permission mode and rules decide whether it asks).
 *
 * Tool arguments come from the model and are treated as untrusted input.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition } from '../types/index.js';
import { lineDiff, type DiffLine } from './diff.js';
import { writeFileAtomic } from './safe-write.js';

export class WorkspaceAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceAccessError';
  }
}

const DENIED_DIRECTORIES = new Set(['.git', 'node_modules']);
export const MAX_READ_BYTES = 256 * 1024;
export const MAX_WRITE_BYTES = 1024 * 1024;
export const MAX_LIST_ENTRIES = 500;
export const DEFAULT_READ_LINES = 2000;

/** Whether a file or folder name is kept away from the model. */
export function isDeniedName(name: string): boolean {
  if (DENIED_DIRECTORIES.has(name)) return true;
  if (/^\.env(\..+)?$/i.test(name) && name.toLowerCase() !== '.env.example') return true;
  if (/\.(pem|key|p12|pfx)$/i.test(name)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/i.test(name)) return true;
  if (/^\.credentials/i.test(name)) return true;
  return false;
}

export type WriteRequest = { path: string; isNew: boolean; diff: DiffLine[] };
/** true writes, false means the user declined, and `refused` gives the model a reason (a mode or a rule). */
export type WriteAnswer = boolean | { refused: string };
export type ConfirmWrite = (request: WriteRequest) => Promise<WriteAnswer>;

/** A write that happened, with what the file held before (null: it did not exist), for /undo. */
export interface FileChange {
  /** Path relative to the folder, with forward slashes. */
  path: string;
  before: { text: string; mode: number } | null;
  after: string;
  /** Folders the write created, outermost first. */
  createdDirs: string[];
}

export class Workspace {
  readonly root: string;
  /**
   * Extra paths kept from the model (the folder's deny read rules): returns
   * the reason for a path relative to the folder, or undefined. Hidden paths
   * are left out of listings and cannot be read or written.
   */
  hidden?: (rel: string) => string | undefined;
  /** Called after every write, for /undo. */
  onWrite?: (change: FileChange) => void;

  private constructor(root: string) {
    this.root = root;
  }

  static open(dir: string): Workspace {
    let root: string;
    try {
      root = fs.realpathSync(path.resolve(dir));
    } catch {
      throw new Error(`Folder not found: ${dir}`);
    }
    if (!fs.statSync(root).isDirectory()) throw new Error(`Not a folder: ${dir}`);
    return new Workspace(root);
  }

  private within(candidate: string): boolean {
    const rel = path.relative(this.root, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  private deniedPart(candidate: string): string | undefined {
    return path.relative(this.root, candidate).split(path.sep).filter(Boolean).find(isDeniedName);
  }

  /** The absolute path for `rel`, or a WorkspaceAccessError when it may not be used. */
  resolve(rel: string): string {
    if (typeof rel !== 'string' || rel.includes('\0')) throw new WorkspaceAccessError('Invalid path');
    const absolute = path.resolve(this.root, rel);
    if (!this.within(absolute)) throw new WorkspaceAccessError(`Path is outside the working folder: ${rel}`);
    const denied = this.deniedPart(absolute);
    if (denied !== undefined) throw new WorkspaceAccessError(`Access to this path is blocked: ${denied}`);
    const hidden = this.hidden?.(this.display(absolute));
    if (hidden !== undefined) throw new WorkspaceAccessError(`Access to this path is blocked: ${hidden}`);

    // The real location of the nearest existing ancestor must also be inside,
    // and must not be a blocked file reached through a link.
    let probe = absolute;
    for (;;) {
      let real: string | undefined;
      try {
        real = fs.realpathSync(probe);
      } catch {
        real = undefined;
      }
      if (real !== undefined) {
        if (!this.within(real)) throw new WorkspaceAccessError(`A symbolic link leads outside the working folder: ${rel}`);
        const deniedTarget = this.deniedPart(real);
        if (deniedTarget !== undefined) throw new WorkspaceAccessError(`Access to this path is blocked: ${deniedTarget}`);
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    return absolute;
  }

  display(absolute: string): string {
    return path.relative(this.root, absolute).split(path.sep).join('/') || '.';
  }

  list(rel = '.', recursive = false): string {
    const start = this.resolve(rel);
    if (!fs.statSync(start, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a folder: ${rel}`);
    const out: string[] = [];
    let truncated = false;

    const walk = (dir: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name));
      for (const entry of entries) {
        if (isDeniedName(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (this.hidden?.(this.display(full)) !== undefined) continue;
        if (out.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          return;
        }
        out.push(this.display(full) + (entry.isDirectory() ? '/' : ''));
        if (recursive && entry.isDirectory()) walk(full);
      }
    };

    walk(start);
    if (out.length === 0) return '(empty folder)';
    return out.join('\n') + (truncated ? `\n... (first ${MAX_LIST_ENTRIES} entries shown)` : '');
  }

  read(rel: string, offset = 1, limit = DEFAULT_READ_LINES): string {
    const absolute = this.resolve(rel);
    const info = fs.statSync(absolute, { throwIfNoEntry: false });
    if (!info?.isFile()) throw new Error(`File not found: ${rel}`);
    if (info.size > MAX_READ_BYTES) {
      throw new Error(`File is too large (${Math.round(info.size / 1024)} KB, limit ${MAX_READ_BYTES / 1024} KB)`);
    }
    const bytes = fs.readFileSync(absolute);
    if (bytes.subarray(0, 8192).includes(0)) throw new Error(`Binary file cannot be read: ${rel}`);

    const lines = bytes.toString('utf8').split('\n');
    const from = Math.max(1, Math.floor(Number.isFinite(offset) ? offset : 1));
    const count = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : DEFAULT_READ_LINES));
    const to = Math.min(lines.length, from + count - 1);
    return `[${this.display(absolute)} | lines ${from}-${to} of ${lines.length}]\n${lines.slice(from - 1, to).join('\n')}`;
  }

  private current(absolute: string): { text: string; mode: number } | null {
    const info = fs.statSync(absolute, { throwIfNoEntry: false });
    if (info === undefined) return null;
    if (!info.isFile()) throw new Error(`Path is a folder: ${this.display(absolute)}`);
    return { text: fs.readFileSync(absolute, 'utf8'), mode: info.mode & 0o777 };
  }

  async write(rel: string, content: string, confirm: ConfirmWrite): Promise<string> {
    if (typeof content !== 'string') throw new Error('content must be a string');
    if (Buffer.byteLength(content) > MAX_WRITE_BYTES) throw new Error(`content is larger than ${MAX_WRITE_BYTES / 1024 / 1024} MB`);
    const absolute = this.resolve(rel);
    const before = this.current(absolute);
    if (before?.text === content) return 'No change: the file already has this content.';
    return this.commit(absolute, before, content, confirm);
  }

  async edit(rel: string, oldString: string, newString: string, confirm: ConfirmWrite): Promise<string> {
    if (typeof oldString !== 'string' || oldString === '') throw new Error('old_string must not be empty');
    if (typeof newString !== 'string') throw new Error('new_string must be a string');
    const absolute = this.resolve(rel);
    const before = this.current(absolute);
    if (before === null) throw new Error(`File not found: ${rel} (use write_file to create it)`);
    const count = before.text.split(oldString).length - 1;
    if (count === 0) throw new Error('old_string was not found; read the file again');
    if (count > 1) throw new Error(`old_string occurs ${count} times; include more surrounding text so it is unique`);
    const index = before.text.indexOf(oldString);
    const after = before.text.slice(0, index) + newString + before.text.slice(index + oldString.length);
    return this.commit(absolute, before, after, confirm);
  }

  private async commit(
    absolute: string,
    before: { text: string; mode: number } | null,
    after: string,
    confirm: ConfirmWrite
  ): Promise<string> {
    const shown = this.display(absolute);
    const answer = await confirm({ path: shown, isNew: before === null, diff: lineDiff(before?.text ?? '', after) });
    if (typeof answer === 'object') {
      return `The write to ${shown} was NOT made: ${answer.refused}. The file is unchanged. Do not retry it.`;
    }
    if (!answer) {
      return `The user DECLINED the write to ${shown}. The file is unchanged. Ask why, or suggest another approach.`;
    }
    // The folders are checked again: the answer may have taken a while.
    this.resolve(this.display(absolute));
    const createdDirs: string[] = [];
    for (let dir = path.dirname(absolute); this.within(dir) && dir !== this.root && !fs.existsSync(dir); dir = path.dirname(dir)) {
      createdDirs.unshift(this.display(dir));
    }
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileAtomic(absolute, after, before ? { mode: before.mode } : {});
    this.onWrite?.({ path: shown, before, after, createdDirs });
    return `${shown} ${before === null ? 'created' : 'updated'} (${after.split('\n').length} lines).`;
  }
}

export const WORKSPACE_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and folders in the working folder. Folders end with "/".',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to the working folder. Default "."' },
          recursive: { type: 'boolean', description: 'Include subfolders. Default false' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file. For large files, read in parts with offset and limit.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the working folder' },
          offset: { type: 'integer', description: 'First line to read, from 1. Default 1' },
          limit: { type: 'integer', description: `Maximum lines to read. Default ${DEFAULT_READ_LINES}` },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        'Replace one piece of text in an existing file. old_string must occur exactly once, ' +
        'matching whitespace exactly. Prefer this for small changes. The user approves each change.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string', description: 'Existing text to replace, exactly' },
          new_string: { type: 'string', description: 'Replacement text' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create a file, or replace a whole file. The user approves each write.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string', description: 'The complete new content of the file' },
        },
        required: ['path', 'content'],
      },
    },
  },
];

export type WorkspaceToolEvent = { tool: string; path: string };

/**
 * Runs one tool call. Never throws: errors come back as "ERROR: ..." text so
 * the model can see them and correct itself.
 */
export async function executeWorkspaceTool(
  workspace: Workspace,
  name: string,
  rawArguments: string,
  confirm: ConfirmWrite,
  onEvent: (event: WorkspaceToolEvent) => void = () => {}
): Promise<string> {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = rawArguments.trim() === '' ? {} : JSON.parse(rawArguments);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    args = parsed as Record<string, unknown>;
  } catch {
    return 'ERROR: the arguments are not a valid JSON object';
  }

  const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : undefined);
  const integer = (key: string) => (typeof args[key] === 'number' ? (args[key] as number) : undefined);
  const target = text('path') ?? '.';
  onEvent({ tool: name, path: target });

  try {
    switch (name) {
      case 'list_files':
        return workspace.list(target, args.recursive === true);
      case 'read_file':
        return workspace.read(target, integer('offset'), integer('limit'));
      case 'edit_file':
        return await workspace.edit(target, text('old_string') ?? '', text('new_string') ?? '', confirm);
      case 'write_file': {
        const content = text('content');
        if (content === undefined) return 'ERROR: content is missing';
        return await workspace.write(target, content, confirm);
      }
      default:
        return `ERROR: unknown tool ${name}`;
    }
  } catch (error) {
    return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
  }
}
