/**
 * Issue links come from the server and are opened in the browser. Only http(s) links on the same server as the API are
 * opened, so a link that ended up in an issue title can't send someone somewhere else.
 */
export function isTrustedIssueUrl(url: string, apiUrl: string): boolean {
  try {
    const target = new URL(url);
    const api = new URL(apiUrl);

    return (target.protocol === 'https:' || target.protocol === 'http:') && target.origin === api.origin;
  } catch {
    return false;
  }
}

/** `tailcove-vscode/0.1.0 (darwin; arm64)`. */
export function userAgent(version: string, platform: string, arch?: string): string {
  return `tailcove-vscode/${version} (${arch === undefined ? platform : `${platform}; ${arch}`})`;
}

/** The token is kept per server, so pointing `tailcove.apiUrl` at a local Tailcove doesn't send it the production one. */
export function secretKeyFor(apiUrl: string): string {
  try {
    return `tailcove.token:${new URL(apiUrl).origin}`;
  } catch {
    return `tailcove.token:${apiUrl}`;
  }
}

/** A command URI for the hover's link, with the issue URL as its one argument. */
export function openIssueCommandUri(url: string): string {
  return `command:tailcove.openIssue?${encodeURIComponent(JSON.stringify([url]))}`;
}

/** The abilities the stored token was granted, kept next to it per server (they aren't secret). */
export function abilitiesKeyFor(apiUrl: string): string {
  return secretKeyFor(apiUrl).replace('tailcove.token:', 'tailcove.abilities:');
}

/** A `command:` URI for a hover link, with its arguments as JSON. */
export function commandUri(command: string, args: readonly unknown[]): string {
  return `command:${command}?${encodeURIComponent(JSON.stringify(args))}`;
}

/** Public ids as the server makes them: a short prefix, an underscore, a lowercase ULID (or similar). */
export function isPublicId(value: unknown, prefix?: string): value is string {
  return typeof value === 'string' && /^[a-z]{2,8}_[0-9a-z]{1,64}$/.test(value) && (prefix === undefined || value.startsWith(prefix + '_'));
}

/**
 * A repository-relative path a hover link may open: no scheme, no drive, no `..` segment, so a frame from the server
 * can only ever point inside the folder.
 */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.length > 1024) {
    return false;
  }

  const path = value.replace(/\\/g, '/');

  return !path.startsWith('/') && !/^[a-zA-Z]:/.test(path) && !path.includes('\0') && !path.split('/').some((segment) => segment === '..');
}
