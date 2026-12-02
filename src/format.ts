import type { Hotspot, HotspotIssue, IssueDetail } from './api';
import type { FileHotspots } from './hotspots';
import type { Mark } from './marks';

/** "this week", "today", "in the last 3 days". */
export function windowLabel(days: number): string {
  if (days === 1) {
    return 'today';
  }

  if (days === 7) {
    return 'this week';
  }

  return `in the last ${days} days`;
}

export function countLabel(count: number, singular: string, plural: string): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? singular : plural}`;
}

export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();

  return flat.length <= max ? flat : flat.slice(0, Math.max(1, max - 1)).trimEnd() + '…';
}

/** The note at the end of a marked line: `214 errors this week · CardDeclined: insufficient funds`. */
export function inlineText(hotspot: Hotspot, days: number, maxTitle = 60): string {
  const count = `${countLabel(hotspot.occurrences, 'error', 'errors')} ${windowLabel(days)}`;
  const top = hotspot.issues[0];

  if (top === undefined) {
    return count;
  }

  const others = hotspot.issues.length > 1 ? ` (+${hotspot.issues.length - 1} more)` : '';

  return `${count} · ${truncate(top.title, maxTitle)}${others}`;
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago"; an empty string for a missing or unreadable time. */
export function timeAgo(iso: string, now: number): string {
  const then = Date.parse(iso);

  if (iso === '' || Number.isNaN(then)) {
    return '';
  }

  const seconds = Math.max(0, Math.round((now - then) / 1000));

  if (seconds < 60) {
    return 'just now';
  }

  const minutes = Math.floor(seconds / 60);

  if (minutes < 60) {
    return `${countLabel(minutes, 'minute', 'minutes')} ago`;
  }

  const hours = Math.floor(minutes / 60);

  if (hours < 24) {
    return `${countLabel(hours, 'hour', 'hours')} ago`;
  }

  return `${countLabel(Math.floor(hours / 24), 'day', 'days')} ago`;
}

/** Escapes text that came from the server (issue titles are exception messages) so it can't add links or markup. */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/[\\`*_{}[\]()#+\-.!|<>~&]/g, (char) => `\\${char}`)
    .replace(/\r?\n/g, ' ');
}

export interface HoverOptions {
  days: number;
  now: number;
  /** Builds the link target that opens an issue, e.g. a `command:` URI. */
  openLink: (url: string) => string;
  /** True when the document has been edited since it was opened, so the marks may have moved with the edits. */
  edited: boolean;
  maxIssues?: number;
}

/** The hover over a marked line, as Markdown. Every server string in it is escaped. */
export function hoverMarkdown(hotspot: Hotspot, options: HoverOptions): string {
  const maxIssues = options.maxIssues ?? 5;
  const lines: string[] = [];

  lines.push(`**Tailcove** · ${countLabel(hotspot.occurrences, 'error', 'errors')} ${windowLabel(options.days)} on this line`);
  lines.push('');

  for (const issue of hotspot.issues.slice(0, maxIssues)) {
    const seen = timeAgo(issue.lastSeen, options.now);
    const parts = [`${countLabel(issue.occurrences, 'time', 'times')} ${windowLabel(options.days)}`];

    if (seen !== '') {
      parts.push(`last seen ${seen}`);
    }

    parts.push(`[Open in Tailcove](${options.openLink(issue.url)})`);
    lines.push(`$(warning) **${escapeMarkdown(truncate(issue.title, 120))}**  `);
    lines.push(parts.join(' · '));
    lines.push('');
  }

  if (hotspot.issues.length > maxIssues) {
    lines.push(`and ${countLabel(hotspot.issues.length - maxIssues, 'more issue', 'more issues')} on this line.`);
    lines.push('');
  }

  lines.push(
    options.edited
      ? '_Line numbers are from the deployed code. The mark has followed your edits since the file was opened, but check it if the file changed a lot._'
      : '_Line numbers are from the deployed code, so they can be off if this file has changed since._',
  );

  return lines.join('\n');
}

export interface StatusOptions {
  sourceName: string;
  days: number;
  file: FileHotspots | null;
  /** Set when the last refresh failed and the counts shown are older. */
  staleReason: string | null;
  fetchedAt: number | null;
  now: number;
  /** Set when the errors' paths don't match the open folder: an example path from the server. */
  pathHint?: string | null;
  /** The source compared with, and its count for this file. */
  compare?: { sourceName: string; file: FileHotspots | null } | null;
  /** Listening for changes over a WebSocket. */
  live?: boolean;
}

export function statusText(options: StatusOptions): string {
  const count = options.file === null ? '' : ` · ${options.file.totalOccurrences.toLocaleString('en-US')}`;
  const icon = options.staleReason !== null ? '$(cloud-offline)' : options.file !== null && options.file.totalOccurrences > 0 ? '$(warning)' : '$(pulse)';

  const compare =
    options.compare !== undefined && options.compare !== null && options.compare.file !== null
      ? ` | ${truncate(options.compare.sourceName, 20)} ${options.compare.file.totalOccurrences.toLocaleString('en-US')}`
      : '';

  return `${icon} ${truncate(options.sourceName, 30)}${count}${compare}`;
}

/** The status bar tooltip, as Markdown: the source, this file's count, and the issues with no line. */
export function statusTooltip(options: StatusOptions): string {
  const lines: string[] = [`**Tailcove** · ${escapeMarkdown(options.sourceName)}`, ''];

  if (options.file === null) {
    lines.push('Open a file in a git repository to see its errors.');
  } else if (options.file.totalOccurrences === 0) {
    lines.push(`No errors from this file ${windowLabel(options.days)}.`);
  } else {
    const places = options.file.lined.length + options.file.unplaced.length;
    lines.push(`${countLabel(options.file.totalOccurrences, 'error', 'errors')} from this file ${windowLabel(options.days)}, in ${countLabel(places, 'place', 'places')}.`);
  }

  if (options.file !== null && options.file.unplaced.length > 0) {
    lines.push('', 'Without a line number:');

    for (const hotspot of options.file.unplaced.slice(0, 5)) {
      for (const issue of hotspot.issues.slice(0, 3)) {
        lines.push(`- ${escapeMarkdown(truncate(issue.title, 80))} (${countLabel(issue.occurrences, 'time', 'times')})`);
      }
    }
  }

  if (options.compare !== undefined && options.compare !== null) {
    const compareFile = options.compare.file;
    lines.push(
      '',
      compareFile === null
        ? `Compared with ${escapeMarkdown(options.compare.sourceName)}.`
        : `${escapeMarkdown(options.compare.sourceName)}: ${countLabel(compareFile.totalOccurrences, 'error', 'errors')} from this file ${windowLabel(options.days)}.`,
    );
  }

  if (options.pathHint !== undefined && options.pathHint !== null) {
    lines.push(
      '',
      `Tailcove has errors for this source, but their paths don't match this folder (for example \`${options.pathHint.replace(/`/g, "'")}\`). Add the part before your repository's path as a prefix on the source's Code links card.`,
    );
  }

  lines.push('');

  if (options.staleReason !== null) {
    lines.push(`Couldn't refresh: ${escapeMarkdown(options.staleReason)}. Showing the last counts we got.`);
  } else if (options.fetchedAt !== null) {
    lines.push(`Updated ${timeAgo(new Date(options.fetchedAt).toISOString(), options.now)}${options.live === true ? ', and listening for new errors' : ''}.`);
  }

  return lines.join('\n');
}

export interface IssueLinks {
  open: (url: string) => string;
  /** Show recent logs, copy details, resolve and ignore: each a `command:` URI for one issue. */
  logs: (sourceId: string, issueId: string) => string;
  copy: (sourceId: string, issueId: string) => string;
  /** Hands the issue to the editor's AI chat. */
  fix: (sourceId: string, issueId: string) => string;
  resolve: ((sourceId: string, issueId: string) => string) | null;
  ignore: ((sourceId: string, issueId: string) => string) | null;
  /** Opens a stack frame's file at a line; null when the file isn't in the folder. */
  frame: (path: string, line: number | null) => string | null;
}

export interface MarkHoverOptions {
  days: number;
  now: number;
  links: IssueLinks;
  /** The busiest issue's details, once fetched. */
  detail: IssueDetail | null;
  maxIssues?: number;
}

/** The hover over a marked line, for one source or two. Every server string in it is escaped. */
export function markHoverMarkdown(mark: Mark, options: MarkHoverOptions): string {
  const maxIssues = options.maxIssues ?? 5;
  const sources = new Set(mark.entries.map((entry) => entry.sourceId));
  const lines: string[] = [];

  if (sources.size === 1) {
    lines.push(`**Tailcove** · ${countLabel(mark.occurrences, 'error', 'errors')} ${windowLabel(options.days)} on this line`);
  } else {
    const perSource = mark.entries.map((entry) => `${entry.hotspot.occurrences.toLocaleString('en-US')} on ${escapeMarkdown(entry.sourceName)}`);
    lines.push(`**Tailcove** · ${perSource.join(' · ')} ${windowLabel(options.days)}`);
  }

  lines.push('');

  for (const entry of mark.entries) {
    if (sources.size > 1) {
      lines.push(`**${escapeMarkdown(entry.sourceName)}**`, '');
    }

    for (const issue of entry.hotspot.issues.slice(0, maxIssues)) {
      const seen = timeAgo(issue.lastSeen, options.now);
      const parts = [`${countLabel(issue.occurrences, 'time', 'times')} ${windowLabel(options.days)}`];

      if (seen !== '') {
        parts.push(`last seen ${seen}`);
      }

      lines.push(`$(warning) **${escapeMarkdown(truncate(issue.title, 120))}**  `);
      lines.push(parts.join(' · ') + '  ');
      lines.push(issueActions(entry.sourceId, issue, options.links));
      lines.push('');
    }

    if (entry.hotspot.issues.length > maxIssues) {
      lines.push(`and ${countLabel(entry.hotspot.issues.length - maxIssues, 'more issue', 'more issues')} on this line.`, '');
    }
  }

  if (options.detail !== null) {
    lines.push(...detailSection(options.detail, options.now, options.links));
  }

  lines.push(mappingNote(mark));

  return lines.join('\n');
}

function issueActions(sourceId: string, issue: HotspotIssue, links: IssueLinks): string {
  const actions = [
    `[Open in Tailcove](${links.open(issue.url)})`,
    `[Recent logs](${links.logs(sourceId, issue.id)})`,
    `[Copy details](${links.copy(sourceId, issue.id)})`,
    `[Fix with AI](${links.fix(sourceId, issue.id)})`,
  ];

  if (links.resolve !== null) {
    actions.push(`[Resolve](${links.resolve(sourceId, issue.id)})`);
  }

  if (links.ignore !== null) {
    actions.push(`[Ignore](${links.ignore(sourceId, issue.id)})`);
  }

  return actions.join(' · ');
}

function detailSection(detail: IssueDetail, now: number, links: IssueLinks): string[] {
  const lines: string[] = ['---', ''];

  if (detail.latest !== null && detail.latest.message.trim() !== '') {
    const when = timeAgo(detail.latest.ts, now);
    const where = [detail.latest.host, when].filter((part) => part !== '').map(escapeMarkdown).join(' · ');
    lines.push(`**Latest:** ${escapeMarkdown(truncate(detail.latest.message, 300))}${where !== '' ? `  \n_${where}_` : ''}`, '');
  }

  const frames = detail.stack.filter((frame) => frame.inApp).slice(0, 8);

  if (frames.length > 0) {
    lines.push('**Stack trace** (your code)', '');

    for (const frame of frames) {
      const name = frame.function !== null ? `${escapeMarkdown(truncate(frame.function, 80))} ` : '';
      const place = frame.path ?? frame.file ?? '?';
      const label = escapeMarkdown(truncate(`${place}${frame.line !== null ? `:${frame.line}` : ''}`, 100));
      const target = frame.path !== null ? links.frame(frame.path, frame.line) : null;
      lines.push(`- ${name}${target !== null ? `[${label}](${target})` : label}`);
    }

    lines.push('');
  }

  return lines;
}

function mappingNote(mark: Mark): string {
  const byCommit = mark.entries.find((entry) => entry.mappedBy === 'commit');

  if (byCommit !== undefined) {
    const commit = byCommit.hotspot.commit?.slice(0, 7) ?? '';

    return byCommit.deployedLine !== mark.line
      ? `_Moved from line ${byCommit.deployedLine + 1} at the deployed commit ${commit}._`
      : `_Matched against the deployed commit ${commit}._`;
  }

  return mark.entries.some((entry) => entry.mappedBy === 'edits')
    ? '_Line numbers are from the deployed code. The mark has followed your edits since the file was opened, but check it if the file changed a lot._'
    : '_Line numbers are from the deployed code, so they can be off if this file has changed since._';
}

/** The read-only "recent logs" document: the issue, its stack trace and its latest occurrences. Plain Markdown. */
export function issueDocument(detail: IssueDetail, sourceName: string): string {
  const lines: string[] = [
    `# ${detail.title.replace(/\r?\n/g, ' ')}`,
    '',
    `Source: ${sourceName}  `,
    `Status: ${detail.status} · ${countLabel(detail.occurrencesCount, 'occurrence', 'occurrences')} in all · first seen ${detail.firstSeen || 'unknown'} · last seen ${detail.lastSeen || 'unknown'}  `,
    `In Tailcove: ${detail.url}`,
    '',
  ];

  if (detail.stack.length > 0) {
    lines.push('## Stack trace', '', '```');

    for (const frame of detail.stack.slice(0, 50)) {
      const place = frame.path ?? frame.file ?? '?';
      lines.push(`${frame.inApp ? '  ' : '· '}${frame.function ?? '(anonymous)'}  ${place}${frame.line !== null ? `:${frame.line}` : ''}`);
    }

    lines.push('```', '');
  }

  lines.push('## Recent occurrences', '');

  if (detail.recent.length === 0) {
    lines.push('No log lines to show. Your token may not be allowed to read logs, or they are past the retention period.');
  }

  for (const event of detail.recent) {
    lines.push(`### ${event.ts} ${event.level.toUpperCase()}${event.host !== '' ? ` on ${event.host}` : ''}`, '', '```', event.message.replace(/```/g, "'''"), '```', '');
  }

  return lines.join('\n');
}

/** What "Copy details" puts on the clipboard: enough to paste into a ticket or a chat about the bug. */
export function issueClipboardText(detail: IssueDetail, sourceName: string): string {
  const lines: string[] = [`**${detail.title.replace(/\r?\n/g, ' ')}**`, '', `Source: ${sourceName}, ${countLabel(detail.occurrencesCount, 'occurrence', 'occurrences')}, last seen ${detail.lastSeen}`];

  if (detail.culprit !== null) {
    lines.push(`Raised at: ${detail.culprit.path}${detail.culprit.line !== null ? `:${detail.culprit.line}` : ''}`);
  }

  lines.push(`Tailcove: ${detail.url}`, '');

  if (detail.latest !== null && detail.latest.message !== '') {
    lines.push('Latest message:', '```', detail.latest.message.replace(/```/g, "'''"), '```', '');
  }

  if (detail.stack.length > 0) {
    lines.push('Stack trace:', '```');

    for (const frame of detail.stack.slice(0, 30)) {
      lines.push(`${frame.function ?? '(anonymous)'}  ${frame.path ?? frame.file ?? '?'}${frame.line !== null ? `:${frame.line}` : ''}`.replace(/\r?\n/g, ' ').replace(/```/g, "'''"));
    }

    lines.push('```');
  }

  return lines.join('\n');
}
