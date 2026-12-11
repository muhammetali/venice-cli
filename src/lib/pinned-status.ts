/**
 * Keeps the status bar on the bottom rows of the terminal for the whole
 * session, while the prompt is open and while a reply streams in.
 *
 * It sets a scroll region (DECSTBM) that ends above those rows. Everything
 * else (the prompt, replies, diffs) scrolls inside the region, and the rows
 * below it stay where they are. Lines that scroll off the top of a region
 * that starts at row 1 still go to the scrollback.
 *
 * Setting a region moves the cursor to the top left corner, so every change
 * is wrapped in a cursor save and restore (ESC 7 / ESC 8). The bar is drawn
 * with absolute positions, between a save and a restore, so it never moves
 * the cursor of the text being written.
 */

const ESC = '\x1b';

/** Below this many rows the bar is not pinned; it goes under the prompt instead. */
export const MIN_PINNED_ROWS = 10;

/** Whether a terminal this tall has room for `reserved` pinned rows. */
export function canPin(rows: number | undefined, reserved: number): boolean {
  return typeof rows === 'number' && reserved > 0 && rows >= Math.max(MIN_PINNED_ROWS, reserved + 4);
}

/**
 * Makes sure `reserved` rows exist under the cursor, then confines scrolling
 * to the rows above them. The newlines scroll the screen when the cursor is
 * on one of the bottom rows, so the cursor always ends up inside the region.
 */
export function pinSequence(rows: number, reserved: number): string {
  return `${'\n'.repeat(reserved)}${ESC}[${reserved}A${ESC}7${ESC}[1;${rows - reserved}r${ESC}8`;
}

/** Draws `lines` on the bottom `reserved` rows without moving the cursor. */
export function drawSequence(rows: number, reserved: number, lines: readonly string[]): string {
  let out = `${ESC}7`;
  for (let index = 0; index < reserved; index++) {
    out += `${ESC}[${rows - reserved + 1 + index};1H${ESC}[2K${lines[index] ?? ''}`;
  }
  return `${out}${ESC}8`;
}

/** Gives the whole screen back to scrolling and wipes the bottom rows. */
export function releaseSequence(rows: number, reserved: number): string {
  return `${ESC}7${ESC}[r${ESC}[${Math.max(1, rows - reserved + 1)};1H${ESC}[J${ESC}8`;
}

/** Only the region reset; safe to write while the process exits. */
export const RESET_REGION = `${ESC}7${ESC}[r${ESC}8`;

interface PinnedOutput {
  readonly isTTY?: boolean;
  readonly rows?: number;
  readonly columns?: number;
  write(chunk: string): boolean;
  on(event: 'resize', listener: () => void): unknown;
  off(event: 'resize', listener: () => void): unknown;
}

export interface PinnedStatusOptions {
  /** How many rows to keep; the bar is always drawn with this many. */
  reserved: number;
  /** The lines to draw, each narrower than `columns`. */
  lines: (columns: number) => string[];
  /**
   * Called after a resize to wipe and redraw the rows under the cursor,
   * including the bar (the prompt footer does this while it is shown).
   * Returns false when it drew nothing; the rows are then wiped here.
   */
  redrawBelow?: () => boolean;
}

export class PinnedStatus {
  private pinnedRows: number | undefined;
  private enabled = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly onResize = () => this.resize();
  private readonly onExit = () => {
    if (this.pinnedRows !== undefined) this.output.write(RESET_REGION);
  };

  constructor(private readonly output: PinnedOutput, private readonly options: PinnedStatusOptions) {}

  /** True while the bar is on the bottom rows (and not under the prompt). */
  get active(): boolean {
    return this.pinnedRows !== undefined;
  }

  /** Pins the bar if the terminal is tall enough; tries again on every resize. */
  start(): void {
    if (this.enabled || !this.output.isTTY) return;
    this.enabled = true;
    this.output.on('resize', this.onResize);
    process.on('exit', this.onExit);
    this.timer = setInterval(() => this.draw(), 1000);
    this.timer.unref();
    this.pin();
  }

  /** The sequence that redraws the bar, or '' while it is not pinned; for callers that batch writes. */
  sequence(): string {
    if (this.pinnedRows === undefined) return '';
    const columns = this.output.columns || 80;
    // One column spare: writing the last column makes some terminals wrap.
    return drawSequence(this.pinnedRows, this.options.reserved, this.options.lines(columns - 1));
  }

  /** Redraws the bar; a no-op while it is not pinned. */
  draw(): void {
    const sequence = this.sequence();
    if (sequence) this.output.write(sequence);
  }

  /** Unpins the bar and gives the screen back; used on exit and when it is turned off. */
  stop(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.output.off('resize', this.onResize);
    process.off('exit', this.onExit);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unpin();
  }

  private pin(): void {
    const rows = this.output.rows;
    if (!canPin(rows, this.options.reserved)) return;
    this.output.write(pinSequence(rows!, this.options.reserved));
    this.pinnedRows = rows;
    this.draw();
  }

  private unpin(): void {
    if (this.pinnedRows === undefined) return;
    this.output.write(releaseSequence(this.output.rows || this.pinnedRows, this.options.reserved));
    this.pinnedRows = undefined;
  }

  private resize(): void {
    if (!this.enabled) return;
    if (this.pinnedRows !== undefined) {
      this.output.write(RESET_REGION);
      this.pinnedRows = undefined;
    }
    const rows = this.output.rows;
    if (canPin(rows, this.options.reserved)) {
      this.output.write(pinSequence(rows!, this.options.reserved));
      this.pinnedRows = rows;
    }
    // The terminal may have reflowed the old bar into the rows under the
    // cursor. The prompt footer wipes and redraws those rows (and the bar)
    // itself; otherwise a reply is being written at the end of the screen,
    // so nothing after the cursor is worth keeping.
    if (!this.options.redrawBelow?.()) this.output.write(`${ESC}[J${this.sequence()}`);
  }
}
