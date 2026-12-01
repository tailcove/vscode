/**
 * Turns a git remote URL into the `owner/name` a Tailcove source names its repository by, so the source can be picked
 * from the folder that's open. Handles https, ssh (`ssh://` and the scp-like `git@host:owner/name`), with or without
 * `.git`, and GitLab-style nested groups (`group/sub/name`). Always lower case.
 */
export function repositoryFromRemote(remote: string): string | null {
  const trimmed = remote.trim();

  if (trimmed === '') {
    return null;
  }

  let path: string | null = null;

  // scp-like: git@github.com:owner/name.git (no scheme, a colon before the path).
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(trimmed);

  if (scp !== null && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    path = scp[2] ?? null;
  } else {
    try {
      path = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }

  if (path === null) {
    return null;
  }

  const segments = path
    .replace(/\\/g, '/')
    .replace(/\.git\/?$/i, '')
    .split('/')
    .filter((segment) => segment !== '');

  if (segments.length < 2) {
    return null;
  }

  return segments.join('/').toLowerCase();
}

/**
 * Whether a remote's path and a source's repository name the same project. Equal paths match; so do the last two
 * segments of a nested GitLab path (`group/sub/name` against `sub/name`), since a source may only know the short form.
 */
export function sameRepository(remotePath: string, repository: string): boolean {
  const a = remotePath.toLowerCase();
  const b = repository.toLowerCase();

  if (a === b) {
    return true;
  }

  return lastTwo(a) === lastTwo(b) && (a.endsWith('/' + b) || b.endsWith('/' + a));
}

function lastTwo(path: string): string {
  return path.split('/').slice(-2).join('/');
}
