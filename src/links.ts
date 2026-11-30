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
