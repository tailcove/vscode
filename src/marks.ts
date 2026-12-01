import type { Hotspot } from './api';
import { countLabel, truncate, windowLabel } from './format';
import { pathKey } from './hotspots';

/**
 * Marks are what the editor draws: one per current line, holding the hotspot of each source shown (one, or two when
 * comparing). Everything here is pure: the controller maps lines and hands the results in.
 */

export interface MarkEntry {
  sourceId: string;
  sourceName: string;
  hotspot: Hotspot;
  /** 0-based, as deployed. */
  deployedLine: number;
  /** How the current line was found: a diff against the deployed commit, the edits since opening, or neither. */
  mappedBy: 'commit' | 'edits' | 'none';
}

export interface Mark {
  /** 0-based, in the document as it is now. */
  line: number;
  entries: MarkEntry[];
  /** Across the entries. */
  occurrences: number;
}

export interface PlacedHotspot extends MarkEntry {
  /** 0-based, where the line is now; null drops it. */
  currentLine: number | null;
}

/** Groups placed hotspots by current line, primary source first in each mark, busiest lines first. */
export function buildMarks(placed: readonly PlacedHotspot[], primarySourceId: string, lineCount: number): Mark[] {
  const byLine = new Map<number, MarkEntry[]>();

  for (const entry of placed) {
    if (entry.currentLine === null || entry.currentLine < 0 || entry.currentLine >= lineCount) {
      continue;
    }

    const { currentLine, ...rest } = entry;
    const list = byLine.get(currentLine);

    if (list === undefined) {
      byLine.set(currentLine, [rest]);
    } else {
      list.push(rest);
    }
  }

  const marks: Mark[] = [];

  for (const [line, entries] of byLine) {
    entries.sort((a, b) => Number(b.sourceId === primarySourceId) - Number(a.sourceId === primarySourceId) || b.hotspot.occurrences - a.hotspot.occurrences);
    marks.push({ line, entries, occurrences: entries.reduce((sum, entry) => sum + entry.hotspot.occurrences, 0) });
  }

  return marks.sort((a, b) => b.occurrences - a.occurrences || a.line - b.line);
}

/**
 * The note at the end of a marked line. One source: `214 errors this week · CardDeclined (+1 more)`. Two:
 * `12 on staging · 40 on production · CardDeclined`.
 */
export function markInlineText(mark: Mark, days: number, maxTitle = 60): string {
  const [first] = mark.entries;

  if (first === undefined) {
    return '';
  }

  const sources = new Set(mark.entries.map((entry) => entry.sourceId));
  const top = [...mark.entries].sort((a, b) => b.hotspot.occurrences - a.hotspot.occurrences)[0]?.hotspot.issues[0];
  const title = top === undefined ? '' : ` · ${truncate(top.title, maxTitle)}`;

  if (sources.size === 1) {
    const issueCount = mark.entries.reduce((sum, entry) => sum + entry.hotspot.issues.length, 0);
    const others = issueCount > 1 ? ` (+${issueCount - 1} more)` : '';

    return `${countLabel(mark.occurrences, 'error', 'errors')} ${windowLabel(days)}${title}${others}`;
  }

  const perSource = mark.entries.map((entry) => `${entry.hotspot.occurrences.toLocaleString('en-US')} on ${truncate(entry.sourceName, 24)}`);

  return `${perSource.join(' · ')}${title}`;
}

/** A badge holds two characters: 1 to 99, then "99". */
export function badgeText(count: number): string {
  if (count <= 0) {
    return '';
  }

  return count > 99 ? '99' : String(Math.floor(count));
}

/**
 * Error counts per file and per folder (repository-relative, no leading slash), for the explorer badges. A folder holds
 * the sum of everything under it. Hotspots under the minimum are left out, like in the editor.
 */
export function countsByPath(hotspots: readonly Hotspot[], minOccurrences: number): { files: Map<string, number>; folders: Map<string, number> } {
  const files = new Map<string, number>();
  const folders = new Map<string, number>();
  const minimum = Math.max(1, Math.floor(minOccurrences));

  for (const hotspot of hotspots) {
    if (hotspot.occurrences < minimum) {
      continue;
    }

    const path = pathKey(hotspot.path);
    files.set(path, (files.get(path) ?? 0) + hotspot.occurrences);
    const parts = path.split('/');

    for (let depth = 1; depth < parts.length; depth++) {
      const folder = parts.slice(0, depth).join('/');
      folders.set(folder, (folders.get(folder) ?? 0) + hotspot.occurrences);
    }
  }

  return { files, folders };
}

export interface FileGroup {
  path: string;
  occurrences: number;
  /** Lines busiest first; a hotspot without a line comes last. */
  hotspots: Hotspot[];
}

/** The sidebar's tree: files busiest first, each with its hotspots. */
export function groupByFile(hotspots: readonly Hotspot[], minOccurrences: number): FileGroup[] {
  const minimum = Math.max(1, Math.floor(minOccurrences));
  const groups = new Map<string, FileGroup>();

  for (const hotspot of hotspots) {
    if (hotspot.occurrences < minimum) {
      continue;
    }

    const path = pathKey(hotspot.path);
    const group = groups.get(path);

    if (group === undefined) {
      groups.set(path, { path, occurrences: hotspot.occurrences, hotspots: [hotspot] });
    } else {
      group.occurrences += hotspot.occurrences;
      group.hotspots.push(hotspot);
    }
  }

  for (const group of groups.values()) {
    group.hotspots.sort((a, b) => Number(a.line === null) - Number(b.line === null) || b.occurrences - a.occurrences || (a.line ?? 0) - (b.line ?? 0));
  }

  return [...groups.values()].sort((a, b) => b.occurrences - a.occurrences || a.path.localeCompare(b.path));
}

export interface SymbolRange {
  name: string;
  /** 0-based, inclusive. */
  startLine: number;
  endLine: number;
}

export interface SymbolCount {
  symbol: SymbolRange;
  occurrences: number;
  marks: Mark[];
}

/**
 * For each function that holds marked lines, how many errors came from it. A line counts for the innermost function
 * around it only, so a closure inside a method isn't counted twice.
 */
export function countsBySymbol(symbols: readonly SymbolRange[], marks: readonly Mark[]): SymbolCount[] {
  const counts = new Map<SymbolRange, SymbolCount>();

  for (const mark of marks) {
    let innermost: SymbolRange | null = null;

    for (const symbol of symbols) {
      if (mark.line >= symbol.startLine && mark.line <= symbol.endLine && (innermost === null || symbol.endLine - symbol.startLine < innermost.endLine - innermost.startLine)) {
        innermost = symbol;
      }
    }

    if (innermost === null) {
      continue;
    }

    const count = counts.get(innermost) ?? { symbol: innermost, occurrences: 0, marks: [] };
    count.occurrences += mark.occurrences;
    count.marks.push(mark);
    counts.set(innermost, count);
  }

  return [...counts.values()].sort((a, b) => a.symbol.startLine - b.symbol.startLine);
}

/** The CodeLens title: `3 errors in this function this week`. */
export function symbolLensTitle(count: SymbolCount, days: number): string {
  return `$(warning) ${countLabel(count.occurrences, 'error', 'errors')} in this function ${windowLabel(days)}`;
}

/** The Problems panel message: `214 errors this week: CardDeclined: insufficient funds`. */
export function problemMessage(entry: MarkEntry, days: number): string {
  const top = entry.hotspot.issues[0];
  const prefix = `${countLabel(entry.hotspot.occurrences, 'error', 'errors')} ${windowLabel(days)}`;
  const source = ` (${entry.sourceName})`;

  return top === undefined ? prefix + source : `${prefix}: ${truncate(top.title, 160)}${source}`;
}

export interface PathCheck {
  /** Hotspots with a path, in the window. */
  placed: number;
  /** Of the paths checked on disk, how many exist under the open folders. */
  checked: number;
  found: number;
  unmatched: number;
  /** A raw path from the server, or a placed path, to show as the example. */
  example: string | null;
}

/**
 * Whether the errors and the open folder disagree on paths: hotspots exist but none of the checked paths is in the
 * folder, or the server could place nothing and has unmatched issues. Then the marks stay empty and the person needs to
 * add a path prefix on the source.
 */
export function pathsLookWrong(check: PathCheck): boolean {
  if (check.placed > 0) {
    return check.checked > 0 && check.found === 0;
  }

  return check.unmatched > 0;
}
