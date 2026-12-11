/**
 * /undo: puts back the files the model changed in its last turn.
 *
 * Every write in the session is recorded with what the file held before.
 * Undo walks the last turn's writes backwards. A file that changed again
 * since (by you or another program) is left alone, so undo never throws
 * away work it did not make. Paths are checked against the workspace again
 * before anything is written.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomic } from './safe-write.js';
import type { FileChange, Workspace } from './workspace.js';

/** Turns kept for /undo; older ones are forgotten. */
export const MAX_UNDO_TURNS = 20;

export interface UndoResult {
  restored: string[];
  deleted: string[];
  skipped: { path: string; reason: string }[];
}

export class UndoJournal {
  private turns: FileChange[][] = [];
  private current: FileChange[] | undefined;

  constructor(private readonly workspace: Workspace) {}

  /** Starts recording a new turn (one user message and the model's work on it). */
  beginTurn(): void {
    this.current = [];
    this.turns.push(this.current);
    if (this.turns.length > MAX_UNDO_TURNS) this.turns.shift();
  }

  record(change: FileChange): void {
    if (this.current === undefined) this.beginTurn();
    this.current!.push(change);
  }

  /** Turns that changed files and can still be undone. */
  get available(): number {
    return this.turns.filter((turn) => turn.length > 0).length;
  }

  /** Reverts the most recent turn that changed files; undefined when there is none. */
  undo(): UndoResult | undefined {
    while (this.turns.length > 0 && this.turns[this.turns.length - 1].length === 0) this.turns.pop();
    const turn = this.turns.pop();
    if (this.current === turn) this.current = undefined;
    if (turn === undefined) return undefined;
    const result: UndoResult = { restored: [], deleted: [], skipped: [] };
    for (const change of [...turn].reverse()) this.revert(change, result);
    // A file written twice in one turn is reported once.
    result.restored = [...new Set(result.restored)].filter((file) => !result.deleted.includes(file));
    return result;
  }

  private revert(change: FileChange, result: UndoResult): void {
    let absolute: string;
    try {
      absolute = this.workspace.resolve(change.path);
    } catch (error) {
      result.skipped.push({ path: change.path, reason: error instanceof Error ? error.message : String(error) });
      return;
    }
    let now: string | null;
    try {
      const info = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if (info !== undefined && !info.isFile()) throw new Error('it is not a file any more');
      now = info === undefined ? null : fs.readFileSync(absolute, 'utf8');
    } catch (error) {
      result.skipped.push({ path: change.path, reason: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (now !== change.after) {
      result.skipped.push({ path: change.path, reason: now === null ? 'it was deleted since' : 'it was changed since' });
      return;
    }
    if (change.before === null) {
      fs.rmSync(absolute, { force: true });
      for (const dir of [...change.createdDirs].reverse()) {
        try {
          fs.rmdirSync(path.join(this.workspace.root, ...dir.split('/')));
        } catch {
          break; // Not empty: something else lives there now.
        }
      }
      result.deleted.push(change.path);
    } else {
      writeFileAtomic(absolute, change.before.text, { mode: change.before.mode });
      result.restored.push(change.path);
    }
  }
}

/** One line per file, for the session and for the note the model gets. */
export function describeUndo(result: UndoResult): string[] {
  return [
    ...result.restored.map((file) => `restored ${file}`),
    ...result.deleted.map((file) => `deleted ${file} (it was new)`),
    ...result.skipped.map((item) => `kept ${item.path}: ${item.reason}`),
  ];
}
