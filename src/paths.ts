/**
 * Maps a file on disk to the path Tailcove knows it by: relative to the root of its git repository, with forward
 * slashes. Pure string work, so it can be tested with Windows and POSIX paths alike.
 */

export interface PathOptions {
  /** Windows and macOS file systems are usually case-insensitive; compare roots without case there. */
  caseInsensitive: boolean;
}

/**
 * The path of `filePath` relative to the deepest of `roots` that contains it, or null when none does. Roots are
 * tried deepest first so a nested repository (a submodule) wins over the one around it.
 */
export function repoRelativePath(filePath: string, roots: readonly string[], options: PathOptions): string | null {
  const file = normalize(filePath);
  const candidates = roots.map(normalize).filter((root) => root !== '').sort((a, b) => b.length - a.length);

  for (const root of candidates) {
    const prefix = root.endsWith('/') ? root : root + '/';
    const matches = options.caseInsensitive ? file.toLowerCase().startsWith(prefix.toLowerCase()) : file.startsWith(prefix);

    if (matches) {
      const relative = file.slice(prefix.length);

      return relative === '' ? null : relative;
    }
  }

  return null;
}

function normalize(path: string): string {
  let result = path.replace(/\\/g, '/');

  // Collapse duplicate separators, but keep the leading pair of a UNC path (//server/share).
  const unc = result.startsWith('//');
  result = result.replace(/\/{2,}/g, '/');

  if (unc) {
    result = '/' + result;
  }

  // A Windows drive letter can come in either case depending on who built the path.
  result = result.replace(/^([a-zA-Z]):/, (_match, drive: string) => `${drive.toLowerCase()}:`);

  return result.length > 1 && result.endsWith('/') && !/^[a-z]:\/$/.test(result) ? result.slice(0, -1) : result;
}
