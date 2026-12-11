/**
 * Pasting into the session prompt.
 *
 * The terminal is put in bracketed paste mode, so a paste arrives between
 * ESC[200~ and ESC[201~ (Node reports them as the keys paste-start and
 * paste-end). The keys in between are collected instead of being typed, so
 * a newline in the pasted text never submits the prompt.
 *
 * A paste of one line goes into the line as it is. A paste of several lines
 * shows as "[Pasted text #1 +12 lines]" and is put back in full when the
 * line is submitted, as in other AI CLIs.
 */

export const ENABLE_BRACKETED_PASTE = '\x1b[?2004h';
export const DISABLE_BRACKETED_PASTE = '\x1b[?2004l';

/**
 * The pasted text with newlines as \n, and without escape sequences or
 * control characters other than newline and tab.
 */
export function normalizePaste(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

const PLACEHOLDER = /\[Pasted text #(\d+) \+\d+ lines\]/g;

/** The multi-line pastes of a session, behind their placeholders. */
export class PasteStore {
  private readonly texts = new Map<number, string>();
  private next = 1;

  /** Keeps `text` and returns the placeholder that stands for it in the line. */
  placeholder(text: string): string {
    const id = this.next++;
    this.texts.set(id, text);
    return `[Pasted text #${id} +${text.split('\n').length} lines]`;
  }

  /** `line` with every known placeholder replaced by its text. */
  expand(line: string): string {
    return line.replace(PLACEHOLDER, (match, id: string) => this.texts.get(Number(id)) ?? match);
  }
}

/**
 * What to type into the line for a paste. Trailing newlines are dropped (a
 * copied line often ends with one). With a store, several lines become a
 * placeholder; without one (a y/n question) they are joined with spaces.
 * Tabs become spaces, because a tab would ask readline to complete.
 */
export function pasteInsertion(text: string, store?: PasteStore): string {
  const trimmed = text.replace(/\n+$/, '');
  if (trimmed.includes('\n') && store) return store.placeholder(trimmed);
  return trimmed.replace(/[\n\t]/g, ' ');
}

/** Collects the keys of a paste between paste-start and paste-end. */
export class PasteCollector {
  private chunks: string[] | undefined;

  /**
   * Feeds one key. Returns 'taken' for a key that belongs to a paste,
   * the pasted text when the paste ends, or undefined for an ordinary key.
   */
  key(name: string | undefined, sequence: string): 'taken' | { text: string } | undefined {
    if (name === 'paste-start') {
      this.chunks = [];
      return 'taken';
    }
    if (name === 'paste-end') {
      const text = normalizePaste((this.chunks ?? []).join(''));
      this.chunks = undefined;
      return { text };
    }
    if (this.chunks === undefined) return undefined;
    this.chunks.push(sequence);
    return 'taken';
  }

  get pasting(): boolean {
    return this.chunks !== undefined;
  }
}
