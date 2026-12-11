/**
 * Line diff shown when the interactive session asks to write a file.
 */

export type DiffLine = { type: 'same' | 'add' | 'del' | 'skip'; text: string };

/** Above this many LCS cells the diff is summarised instead (memory guard). */
const MAX_LCS_CELLS = 4_000_000;

/**
 * Lines added and removed between two texts. Unchanged runs are cut to
 * `context` lines on each side of a change and the rest marked "skip".
 */
export function lineDiff(oldText: string, newText: string, context = 3): DiffLine[] {
  const a = oldText.split('\n');
  const b = newText.split('\n');

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMiddle = a.slice(prefix, a.length - suffix);
  const newMiddle = b.slice(prefix, b.length - suffix);
  const n = oldMiddle.length;
  const m = newMiddle.length;

  if ((n + 1) * (m + 1) > MAX_LCS_CELLS) {
    return [{ type: 'skip', text: `(large change: ${a.length} lines -> ${b.length} lines, diff not shown)` }];
  }

  // lcs[i * width + j]: longest common subsequence of oldMiddle[i:] and newMiddle[j:]
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = oldMiddle[i] === newMiddle[j]
        ? lcs[(i + 1) * width + j + 1] + 1
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }

  const middle: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldMiddle[i] === newMiddle[j]) {
      middle.push({ type: 'same', text: oldMiddle[i] });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      middle.push({ type: 'del', text: oldMiddle[i++] });
    } else {
      middle.push({ type: 'add', text: newMiddle[j++] });
    }
  }
  while (i < n) middle.push({ type: 'del', text: oldMiddle[i++] });
  while (j < m) middle.push({ type: 'add', text: newMiddle[j++] });

  const same = (text: string): DiffLine => ({ type: 'same', text });
  return collapse([...a.slice(0, prefix).map(same), ...middle, ...a.slice(a.length - suffix).map(same)], context);
}

function collapse(lines: DiffLine[], context: number): DiffLine[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, index) => {
    if (line.type === 'same') return;
    const last = Math.min(lines.length - 1, index + context);
    for (let k = Math.max(0, index - context); k <= last; k++) keep[k] = true;
  });

  const out: DiffLine[] = [];
  let skipped = 0;
  const flush = () => {
    if (skipped > 0) out.push({ type: 'skip', text: `... ${skipped} unchanged line${skipped === 1 ? '' : 's'} ...` });
    skipped = 0;
  };
  lines.forEach((line, index) => {
    if (keep[index]) {
      flush();
      out.push(line);
    } else {
      skipped++;
    }
  });
  if (out.length > 0) flush();
  return out;
}
