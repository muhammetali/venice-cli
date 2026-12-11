/**
 * Lines drawn under the line being typed (the slash-command menu and the
 * status bar), like the footer of other AI CLIs. They are redrawn after every
 * key, on resize and once a second (the pet animates), and wiped as soon as
 * the line is submitted.
 */

import type * as readline from 'node:readline';
import { displayWidth } from './status-line.js';

const ESC = '\x1b';

export interface FooterPosition {
  /** Row of the cursor, counted from the prompt's first row. */
  cursorRow: number;
  cursorCol: number;
  /** Row of the end of the typed line. */
  lastRow: number;
}

/**
 * The escape sequence that draws `lines` under the typed line and puts the
 * cursor back. It first makes room by writing newlines, which scroll the
 * screen when the prompt is on the last row, and only then saves the cursor,
 * so the saved position is never stale. Nothing is drawn past the footer.
 */
export function footerSequence(position: FooterPosition, lines: readonly string[]): string {
  const below = Math.max(0, position.lastRow - position.cursorRow);
  const reserve = below + Math.max(1, lines.length);
  let out = `${'\n'.repeat(reserve)}${ESC}[${reserve}A${ESC}[${position.cursorCol + 1}G${ESC}7`;
  if (below > 0) out += `${ESC}[${below}B`;
  if (lines.length === 0) out += `${ESC}[1B\r`;
  for (const line of lines) out += `${ESC}[1B\r${ESC}[2K${line}`;
  return `${out}${ESC}[J${ESC}8`;
}

/** Where the cursor and the end of the typed line are, from what readline shows. */
export function footerPosition(prompt: string, line: string, cursor: { rows: number; cols: number }, columns: number): FooterPosition {
  const width = Math.max(1, columns);
  return {
    cursorRow: cursor.rows,
    cursorCol: cursor.cols,
    lastRow: Math.floor((displayWidth(prompt) + displayWidth(line)) / width),
  };
}

/** A dim horizontal line `width` cells wide, drawn above and below the prompt. */
export function promptRule(width: number, dim: (text: string) => string = (text) => text): string {
  return dim('─'.repeat(Math.max(1, width)));
}

export class PromptFooter {
  private active = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly onKeypress = () => this.render();
  private readonly onResize = () => this.render();

  constructor(
    private readonly rl: readline.Interface,
    private readonly input: NodeJS.ReadStream,
    private readonly output: NodeJS.WriteStream,
    /** The lines to draw for the line typed so far; each must fit the terminal width. */
    private readonly lines: (typed: string, columns: number) => string[],
    /**
     * Appended to every write. The footer clears to the end of the screen, so
     * a status bar pinned to the bottom rows draws itself again here, in the
     * same write, which keeps it from flickering.
     */
    private readonly after: () => string = () => ''
  ) {
    // Registered after readline's own listener, so the line is already updated.
    input.on('keypress', this.onKeypress);
    output.on('resize', this.onResize);
  }

  /** Starts drawing under the prompt readline has just written. */
  show(): void {
    this.active = true;
    this.render();
    this.timer ??= setInterval(() => this.render(), 1000);
    this.timer.unref();
  }

  /**
   * Stops drawing. After a submitted line the cursor is already on the row
   * below it, so clearing from there wipes the footer. `keep` (the bottom
   * rule of the prompt box) is written there first, so the submitted line
   * stays framed above the reply.
   */
  hideAfterSubmit(keep?: string): void {
    if (!this.active) return;
    this.stop();
    this.output.write(`${ESC}[J${keep === undefined ? '' : `${keep}\n`}${this.after()}`);
  }

  /** True while the footer is drawn under an open prompt. */
  get showing(): boolean {
    return this.active;
  }

  /** Wipes the footer while the prompt is still on screen, e.g. before printing a notice. */
  erase(): void {
    if (!this.active) return;
    this.output.write(footerSequence(this.position(), []) + this.after());
  }

  render(): void {
    if (!this.active) return;
    const columns = this.output.columns || 80;
    // One column spare: writing the last column makes some terminals wrap.
    const lines = this.lines(this.rl.line, columns - 1);
    this.output.write(footerSequence(this.position(), lines) + this.after());
  }

  dispose(): void {
    this.erase();
    this.stop();
    this.input.off('keypress', this.onKeypress);
    this.output.off('resize', this.onResize);
  }

  private stop(): void {
    this.active = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private position(): FooterPosition {
    return footerPosition(this.rl.getPrompt(), this.rl.line, this.rl.getCursorPos(), this.output.columns || 80);
  }
}
