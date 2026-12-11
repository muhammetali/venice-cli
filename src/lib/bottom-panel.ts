/**
 * The bottom of the session screen, as in other AI CLIs: the prompt box
 * (a rule, the line being typed, a rule), the slash-command menu or a hint,
 * and the status bar. It stays on the bottom rows; the conversation scrolls
 * above it, so pressing Enter never moves the box.
 *
 * - A scroll region (DECSTBM) ends above the panel. Replies, diffs and
 *   command output are written at the cursor inside the region and scroll
 *   there; lines leaving its top go to the scrollback as usual.
 * - readline only edits the line (its output is discarded); the panel draws
 *   the line itself from `rl.line` and `rl.cursor`, wrapping long input.
 * - While output is written ("output phase") the cursor stays in the region
 *   and the panel is drawn between a cursor save and restore (ESC 7 / 8).
 *   While a question is open ("input phase") the cursor sits in the box; the
 *   position where output continues is asked from the terminal (ESC[6n) and
 *   the cursor goes back there when the line is submitted.
 * - When the panel grows (the menu opens) the rows it takes are scrolled up
 *   first, so nothing written is covered.
 */

import { Writable } from 'node:stream';
import { displayWidth } from './status-line.js';

const ESC = '\x1b';
/** IND: down one row, scrolling at the bottom of the region; unlike \n it keeps the column. */
const INDEX = `${ESC}D`;
/** RI: up one row, scrolling the region down at its top. */
const REVERSE_INDEX = `${ESC}M`;
/** Rows of the conversation kept visible, at least, above the panel. */
const MIN_REGION_ROWS = 3;
/** Rows a long input may take before it scrolls inside the box. */
export const MAX_INPUT_ROWS = 6;
/** How long to wait for the terminal to report the cursor position. */
const REPORT_TIMEOUT_MS = 500;

export interface InputView {
  /** Plain prompt text, e.g. "> " or an approval question. */
  prompt: string;
  line: string;
  /** Cursor index in `line`, as readline counts it (UTF-16 units). */
  cursor: number;
}

export interface PanelParts {
  /** Menu or hint lines under the box, each narrower than the width. */
  extra: string[];
  /** Status bar lines, each narrower than the width. */
  status: string[];
}

export interface PanelPaint {
  /** The prompt text; `active` is false in the output phase (a dimmed empty box). */
  prompt: (text: string, active: boolean) => string;
  rule: (width: number) => string;
}

/** A dim horizontal line `width` cells wide, drawn above and below the prompt. */
export function promptRule(width: number, dim: (text: string) => string = (text) => text): string {
  return dim('─'.repeat(Math.max(1, width)));
}

function printable(char: string): string {
  return /[\x00-\x1f\x7f]/.test(char) ? '?' : char;
}

/**
 * `prompt` + `line` broken into rows of `width` cells, and where the cursor
 * is. A full last row puts the cursor at the start of the next one, as a
 * terminal would. `promptRows` tells how much of the text is prompt.
 */
export function wrapInput(prompt: string, line: string, cursor: number, width: number): {
  rows: string[];
  caretRow: number;
  caretCol: number;
  /** Cells of the first row taken by the prompt (0 when the prompt does not fit on it). */
  promptCells: number;
} {
  const cells = Math.max(1, width);
  const rows: string[] = [''];
  let col = 0;
  let caret: { row: number; col: number } | undefined;
  const caretIndex = prompt.length + Math.max(0, Math.min(cursor, line.length));
  let index = 0;
  const text = prompt + line;
  for (const raw of text) {
    if (index === caretIndex) caret = { row: rows.length - 1, col };
    const char = printable(raw);
    const w = displayWidth(char);
    if (col + w > cells) {
      rows.push('');
      col = 0;
      if (index === caretIndex) caret = { row: rows.length - 1, col: 0 };
    }
    rows[rows.length - 1] += char;
    col += w;
    index += raw.length;
  }
  if (!caret) {
    if (col >= cells) {
      rows.push('');
      caret = { row: rows.length - 1, col: 0 };
    } else {
      caret = { row: rows.length - 1, col };
    }
  }
  const promptCells = displayWidth(prompt) < cells ? displayWidth(prompt) : 0;
  return { rows, caretRow: caret.row, caretCol: caret.col, promptCells };
}

export interface PanelLayout {
  rows: string[];
  height: number;
  /** Screen row (1-based) of the panel's first row. */
  top: number;
  /** Screen row and column (1-based) of the cursor in the box. */
  caret: { row: number; col: number };
}

/**
 * The panel for a screen of `screenRows` x `columns`: the box, then the
 * extra lines, then the status bar. On a short screen the extra lines go
 * first, then the status bar, then input rows, so the conversation keeps
 * a few rows.
 */
export function layoutPanel(
  screenRows: number,
  columns: number,
  input: InputView,
  parts: PanelParts,
  paint: PanelPaint,
  active: boolean
): PanelLayout {
  const width = Math.max(1, columns - 1); // one column spare: the last column makes some terminals wrap
  const wrapped = wrapInput(input.prompt, input.line, input.cursor, width);
  const budget = Math.max(3, screenRows - MIN_REGION_ROWS);
  let status = parts.status;
  let inputRows = Math.min(wrapped.rows.length, MAX_INPUT_ROWS);
  let room = budget - 2 - inputRows;
  if (room < status.length) {
    status = [];
    room = budget - 2 - inputRows;
  }
  if (room < 0) {
    inputRows = Math.max(1, inputRows + room);
    room = 0;
  }
  const extra = parts.extra.slice(0, Math.max(0, room - status.length));

  // The rows of the input around the cursor.
  const first = Math.max(0, Math.min(wrapped.caretRow - inputRows + 1, wrapped.rows.length - inputRows));
  const visible = wrapped.rows.slice(first, first + inputRows);
  const shown = visible.map((row, index) => {
    if (first + index !== 0 || wrapped.promptCells === 0) return row;
    return paint.prompt(input.prompt, active) + row.slice(input.prompt.length);
  });

  const rows = [paint.rule(width), ...shown, paint.rule(width), ...extra, ...status];
  const top = screenRows - rows.length + 1;
  return {
    rows,
    height: rows.length,
    top,
    caret: { row: top + 1 + (wrapped.caretRow - first), col: wrapped.caretCol + 1 },
  };
}

/** Writes each row at its place, clearing what was there. */
export function rowsSequence(layout: PanelLayout): string {
  return layout.rows.map((row, index) => `${ESC}[${layout.top + index};1H${ESC}[2K${row}`).join('');
}

interface PanelOutput {
  readonly isTTY?: boolean;
  readonly rows?: number;
  readonly columns?: number;
  write(chunk: string): boolean;
  on(event: 'resize', listener: () => void): unknown;
  off(event: 'resize', listener: () => void): unknown;
}

export interface BottomPanelOptions {
  input: () => InputView;
  parts: (columns: number, active: boolean) => PanelParts;
  paint: PanelPaint;
}

export class BottomPanel {
  private started = false;
  private screenRows = 0;
  private height = 0;
  private active = false;
  /** Where output continues (1-based); known in the input phase once the terminal reports it. */
  private outRow: number | undefined;
  private outCol = 1;
  private awaitingReport = false;
  private scrolledSinceQuery = 0;
  /** Rows the conversation was scrolled up to make room for a taller panel, given back when it shrinks. */
  private lift = 0;
  private reportTimer: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly onResize = () => this.resize();
  private readonly onExit = () => {
    if (this.started) this.output.write(`${ESC}[r${ESC}[?25h`);
  };

  constructor(private readonly output: PanelOutput, private readonly options: BottomPanelOptions) {}

  /** True while a question is open and the cursor is in the box. */
  get inputActive(): boolean {
    return this.active;
  }

  private get regionBottom(): number {
    return this.screenRows - this.height;
  }

  private layout(active = this.active): PanelLayout {
    const columns = this.output.columns || 80;
    return layoutPanel(this.screenRows, columns, this.options.input(), this.options.parts(columns - 1, active), this.options.paint, active);
  }

  /** Pins the panel under the text written so far. */
  start(): void {
    if (this.started || !this.output.isTTY) return;
    this.started = true;
    this.screenRows = this.output.rows || 24;
    const layout = this.layout();
    this.height = layout.height;
    // Make room under the cursor (scrolling if needed), then confine scrolling above the panel.
    this.output.write(
      `${INDEX.repeat(this.height)}${ESC}[${this.height}A${ESC}7${ESC}[1;${this.regionBottom}r${ESC}8${this.drawSequence(layout)}`
    );
    this.output.on('resize', this.onResize);
    process.on('exit', this.onExit);
    this.timer = setInterval(() => this.render(), 1000);
    this.timer.unref();
  }

  /** Redraws the panel, growing or shrinking it first when its height changed. */
  render(): void {
    if (!this.started) return;
    const layout = this.layout();
    let out = '';
    if (layout.height !== this.height) out += this.changeHeight(layout.height);
    this.output.write(out + this.drawSequence(layout));
  }

  /** Opens a question: the cursor moves into the box, and the terminal is asked where output stands. */
  beginInput(): void {
    if (!this.started) return;
    this.active = true;
    this.outRow = undefined;
    this.outCol = 1;
    this.awaitingReport = true;
    this.scrolledSinceQuery = 0;
    this.lift = 0;
    this.output.write(`${ESC}[6n`);
    if (this.reportTimer) clearTimeout(this.reportTimer);
    this.reportTimer = setTimeout(() => {
      // No answer: continue at the bottom of the region.
      if (this.awaitingReport) this.cursorReport(this.regionBottom + this.scrolledSinceQuery, 1);
    }, REPORT_TIMEOUT_MS);
    this.reportTimer.unref();
    this.render();
  }

  /**
   * The terminal's answer to ESC[6n. Returns true when it was expected (the
   * caller then drops the key); later answers are left alone.
   */
  cursorReport(row: number, col: number): boolean {
    if (!this.awaitingReport) return false;
    this.awaitingReport = false;
    if (this.reportTimer) clearTimeout(this.reportTimer);
    this.outRow = Math.max(1, Math.min(row - this.scrolledSinceQuery, this.regionBottom));
    this.outCol = Math.max(1, col);
    return true;
  }

  /** Closes the question: the cursor goes back to where output continues, and `echo` is written there. */
  endInput(echo?: string): void {
    if (!this.started) {
      if (echo !== undefined) this.output.write(`${echo}\n`);
      return;
    }
    if (!this.active) return;
    // Shrink to the idle panel first, while the output position is known,
    // so the conversation comes back down next to the box.
    const idle = this.layout(false);
    let out = idle.height !== this.height ? this.changeHeight(idle.height) : '';
    this.active = false;
    this.awaitingReport = false;
    if (this.reportTimer) clearTimeout(this.reportTimer);
    const row = this.outRow ?? this.regionBottom;
    out += `${ESC}[${row};${this.outCol}H`;
    if (this.outCol > 1) out += '\n';
    if (echo !== undefined) out += `${echo}\n`;
    this.output.write(out);
    this.render();
  }

  /** Writes `text` into the conversation, also while a question is open. */
  print(text: string): void {
    if (!this.active) {
      this.output.write(text);
      return;
    }
    this.endInput();
    this.output.write(text);
    this.beginInput();
  }

  /** Unpins the panel; the cursor ends where output continues. */
  stop(): void {
    if (!this.started) return;
    this.endInput();
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    if (this.reportTimer) clearTimeout(this.reportTimer);
    this.output.off('resize', this.onResize);
    process.off('exit', this.onExit);
    this.output.write(`${ESC}7${ESC}[r${ESC}[${this.regionBottom + 1};1H${ESC}[J${ESC}8${ESC}[?25h`);
  }

  /** The sequence that resizes the panel to `height` rows; also updates the state. */
  private changeHeight(height: number): string {
    const oldBottom = this.regionBottom;
    const newBottom = this.screenRows - height;
    let out = '';
    if (height > this.height) {
      const grow = height - this.height;
      if (this.active) {
        // Scroll the region up as far as the output would be covered.
        const known = this.outRow !== undefined;
        const scroll = (this.outRow ?? oldBottom) - newBottom;
        if (scroll > 0) {
          out += `${ESC}[${oldBottom};1H${INDEX.repeat(scroll)}`;
          if (known) this.outRow! -= scroll;
          else this.scrolledSinceQuery += scroll;
          this.lift += scroll;
        }
        out += `${ESC}[1;${newBottom}r`;
      } else {
        // The cursor is where output continues: make room under it, then set the region.
        out += `${INDEX.repeat(grow)}${ESC}[${grow}A${ESC}7${ESC}[1;${newBottom}r${ESC}8`;
      }
    } else {
      // The freed rows join the conversation, empty.
      let clear = '';
      for (let row = oldBottom + 1; row <= newBottom; row++) clear += `${ESC}[${row};1H${ESC}[2K`;
      if (this.active) {
        // Scroll the conversation back down by what the panel pushed up
        // (RI at the top of the region), so it rests on the box again.
        const back = Math.min(this.lift, newBottom - oldBottom);
        out += `${ESC}[1;${newBottom}r${clear}`;
        if (back > 0) {
          out += `${ESC}[1;1H${REVERSE_INDEX.repeat(back)}`;
          this.lift -= back;
          if (this.outRow !== undefined) this.outRow += back;
          else this.scrolledSinceQuery -= back;
        }
      } else {
        out += `${ESC}7${ESC}[1;${newBottom}r${clear}${ESC}8`;
      }
    }
    this.height = height;
    return out;
  }

  private drawSequence(layout: PanelLayout): string {
    const rows = rowsSequence(layout);
    return this.active
      ? `${ESC}[?25l${rows}${ESC}[${layout.caret.row};${layout.caret.col}H${ESC}[?25h`
      : `${ESC}[?25l${ESC}7${rows}${ESC}8${ESC}[?25h`;
  }

  private resize(): void {
    if (!this.started) return;
    this.screenRows = this.output.rows || this.screenRows;
    const layout = this.layout();
    this.height = layout.height;
    let out = `${ESC}7${ESC}[r${ESC}8`;
    if (this.active) {
      // The terminal reflowed the screen; keep the output position inside
      // the region and wipe whatever the old panel left under it.
      if (this.outRow !== undefined) this.outRow = Math.max(1, Math.min(this.outRow, this.regionBottom));
      out += `${ESC}[${(this.outRow ?? this.regionBottom) + 1};1H${ESC}[J${ESC}[1;${this.regionBottom}r`;
    } else {
      // Output is written at the end of the screen: what follows the cursor is the old panel.
      out += `${ESC}[J${INDEX.repeat(this.height)}${ESC}[${this.height}A${ESC}7${ESC}[1;${this.regionBottom}r${ESC}8`;
    }
    this.output.write(out + this.drawSequence(layout));
  }
}

/**
 * Where readline writes while the panel draws the line: nowhere. It still
 * reports the terminal width, which readline asks for.
 */
export class SilentOutput extends Writable {
  readonly isTTY = true;

  constructor(private readonly size: { columns?: number; rows?: number }) {
    super();
  }

  get columns(): number {
    return this.size.columns || 80;
  }

  get rows(): number {
    return this.size.rows || 24;
  }

  override _write(_chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    callback();
  }
}
