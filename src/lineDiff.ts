/**
 * Maps the lines of a file as it was deployed to the lines of the copy open in the editor, so a mark lands on the line
 * that failed even after code above it moved. A patience diff: lines both sides share are matched in order, anchored on
 * lines that appear once on each side, then the gaps between anchors are worked through the same way. A gap of equal
 * size on both sides is taken as lines edited in place; any other unmatched line was deleted and gets no mark.
 *
 * Lines are 0-based. Pure, so it's tested without the editor.
 */

/** Larger files aren't diffed: the marks fall back to the deployed line numbers. */
export const MAX_DIFF_LINES = 50_000;

/** A gap without anchors is aligned with a full LCS table only when it's this small (cells). */
const MAX_LCS_CELLS = 250_000;

export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/**
 * For each deployed line, the line it is now, or null when it's gone. Null for the whole answer when either side is too
 * big to diff.
 */
export function mapDeployedLines(deployed: readonly string[], current: readonly string[]): Array<number | null> | null {
  if (deployed.length > MAX_DIFF_LINES || current.length > MAX_DIFF_LINES) {
    return null;
  }

  const a = deployed.map(normalize);
  const b = current.map(normalize);
  const map: Array<number | null> = new Array<number | null>(a.length).fill(null);
  const stack: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];

  while (stack.length > 0) {
    let [aStart, aEnd, bStart, bEnd] = stack.pop() as [number, number, number, number];

    while (aStart < aEnd && bStart < bEnd && a[aStart] === b[bStart]) {
      map[aStart++] = bStart++;
    }

    while (aStart < aEnd && bStart < bEnd && a[aEnd - 1] === b[bEnd - 1]) {
      map[--aEnd] = --bEnd;
    }

    if (aStart === aEnd || bStart === bEnd) {
      continue;
    }

    const anchors = uniqueAnchors(a, b, aStart, aEnd, bStart, bEnd);

    if (anchors.length === 0) {
      alignGap(a, b, aStart, aEnd, bStart, bEnd, map);
      continue;
    }

    let prevA = aStart;
    let prevB = bStart;

    for (const [ai, bi] of anchors) {
      map[ai] = bi;
      stack.push([prevA, ai, prevB, bi]);
      prevA = ai + 1;
      prevB = bi + 1;
    }

    stack.push([prevA, aEnd, prevB, bEnd]);
  }

  return map;
}

/** Where a deployed line (0-based) is now: null when it was deleted or the file couldn't be diffed. */
export function mapLine(map: ReadonlyArray<number | null> | null, line: number): number | null {
  if (map === null || line < 0 || line >= map.length) {
    return null;
  }

  return map[line] ?? null;
}

function normalize(line: string): string {
  return line.replace(/\s+$/, '');
}

/** Lines that appear exactly once on each side of the range, as [a, b] pairs in the longest run increasing on both. */
function uniqueAnchors(a: readonly string[], b: readonly string[], aStart: number, aEnd: number, bStart: number, bEnd: number): Array<[number, number]> {
  const counts = new Map<string, { a: number; aIndex: number; b: number; bIndex: number }>();

  for (let i = aStart; i < aEnd; i++) {
    const key = a[i] as string;
    const entry = counts.get(key);

    if (entry === undefined) {
      counts.set(key, { a: 1, aIndex: i, b: 0, bIndex: -1 });
    } else {
      entry.a++;
    }
  }

  for (let j = bStart; j < bEnd; j++) {
    const entry = counts.get(b[j] as string);

    if (entry !== undefined) {
      entry.b++;
      entry.bIndex = j;
    }
  }

  const pairs: Array<[number, number]> = [];

  for (const [key, entry] of counts) {
    // Blank lines and lone braces are unique by accident too often to anchor on.
    if (entry.a === 1 && entry.b === 1 && key.trim().length > 1) {
      pairs.push([entry.aIndex, entry.bIndex]);
    }
  }

  pairs.sort((x, y) => x[0] - y[0]);

  return longestIncreasing(pairs);
}

/** The longest subsequence of pairs (sorted by a) whose b also increases: patience sorting, O(n log n). */
function longestIncreasing(pairs: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const tails: number[] = [];
  const previous: number[] = new Array<number>(pairs.length).fill(-1);

  for (let i = 0; i < pairs.length; i++) {
    const value = (pairs[i] as [number, number])[1];
    let low = 0;
    let high = tails.length;

    while (low < high) {
      const mid = (low + high) >> 1;

      if ((pairs[tails[mid] as number] as [number, number])[1] < value) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }

    if (low > 0) {
      previous[i] = tails[low - 1] as number;
    }

    tails[low] = i;
  }

  const result: Array<[number, number]> = [];

  for (let k = tails.length === 0 ? -1 : (tails[tails.length - 1] as number); k >= 0; k = previous[k] as number) {
    result.push(pairs[k] as [number, number]);
  }

  return result.reverse();
}

/** A gap with no anchors: the same size on both sides is an edit in place; a small one gets an exact LCS. */
function alignGap(a: readonly string[], b: readonly string[], aStart: number, aEnd: number, bStart: number, bEnd: number, map: Array<number | null>): void {
  const aLength = aEnd - aStart;
  const bLength = bEnd - bStart;

  if (aLength === bLength) {
    for (let k = 0; k < aLength; k++) {
      map[aStart + k] = bStart + k;
    }

    return;
  }

  if (aLength * bLength > MAX_LCS_CELLS) {
    return;
  }

  // Classic LCS table from the end, then walk it forward.
  const width = bLength + 1;
  const table = new Uint32Array((aLength + 1) * width);

  for (let i = aLength - 1; i >= 0; i--) {
    for (let j = bLength - 1; j >= 0; j--) {
      table[i * width + j] =
        a[aStart + i] === b[bStart + j] ? (table[(i + 1) * width + j + 1] as number) + 1 : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number);
    }
  }

  let i = 0;
  let j = 0;

  while (i < aLength && j < bLength) {
    if (a[aStart + i] === b[bStart + j]) {
      map[aStart + i] = bStart + j;
      i++;
      j++;
    } else if ((table[(i + 1) * width + j] as number) >= (table[i * width + j + 1] as number)) {
      i++;
    } else {
      j++;
    }
  }
}
