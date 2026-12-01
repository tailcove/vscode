import type { Hotspot } from './api';

/** The cached hotspots of one source, looked up by repository-relative path. */
export class HotspotIndex {
  private readonly byPath = new Map<string, Hotspot[]>();

  constructor(hotspots: readonly Hotspot[]) {
    for (const hotspot of hotspots) {
      const key = pathKey(hotspot.path);
      const list = this.byPath.get(key);

      if (list === undefined) {
        this.byPath.set(key, [hotspot]);
      } else {
        list.push(hotspot);
      }
    }
  }

  get size(): number {
    return this.byPath.size;
  }

  forPath(path: string): Hotspot[] {
    return this.byPath.get(pathKey(path)) ?? [];
  }
}

export interface FileHotspots {
  /** One entry per line (1-based, as deployed), busiest first. Hotspots that named the same line are merged. */
  lined: Hotspot[];
  /** Issues known to come from this file whose line isn't known. They get no mark, only a mention in the status bar. */
  unplaced: Hotspot[];
  /** Errors in the window across the file, after the minimum is applied. */
  totalOccurrences: number;
}

export function hotspotsForFile(index: HotspotIndex, path: string, minOccurrences: number): FileHotspots {
  const minimum = Math.max(1, Math.floor(minOccurrences));
  const byLine = new Map<number, Hotspot>();
  const unplaced: Hotspot[] = [];

  for (const hotspot of index.forPath(path)) {
    if (hotspot.line === null) {
      if (hotspot.occurrences >= minimum) {
        unplaced.push(hotspot);
      }

      continue;
    }

    const existing = byLine.get(hotspot.line);
    byLine.set(hotspot.line, existing === undefined ? hotspot : mergeHotspots(existing, hotspot));
  }

  const lined = [...byLine.values()].filter((hotspot) => hotspot.occurrences >= minimum).sort(busiestFirst);
  unplaced.sort(busiestFirst);

  return {
    lined,
    unplaced,
    totalOccurrences: [...lined, ...unplaced].reduce((sum, hotspot) => sum + hotspot.occurrences, 0),
  };
}

function mergeHotspots(a: Hotspot, b: Hotspot): Hotspot {
  return {
    path: a.path,
    line: a.line,
    occurrences: a.occurrences + b.occurrences,
    lastSeen: a.lastSeen >= b.lastSeen ? a.lastSeen : b.lastSeen,
    issues: [...a.issues, ...b.issues].sort((x, y) => y.occurrences - x.occurrences),
    commit: (a.lastSeen >= b.lastSeen ? a.commit ?? b.commit : b.commit ?? a.commit) ?? null,
  };
}

function busiestFirst(a: Hotspot, b: Hotspot): number {
  return b.occurrences - a.occurrences || (a.line ?? 0) - (b.line ?? 0);
}

/** Paths from the server and from the editor meet here: forward slashes, no leading `./` or `/`. */
export function pathKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}
