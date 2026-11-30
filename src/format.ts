import type { Hotspot } from './api';
import type { FileHotspots } from './hotspots';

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
}

export function statusText(options: StatusOptions): string {
  const count = options.file === null ? '' : ` · ${options.file.totalOccurrences.toLocaleString('en-US')}`;
  const icon = options.staleReason !== null ? '$(cloud-offline)' : options.file !== null && options.file.totalOccurrences > 0 ? '$(warning)' : '$(pulse)';

  return `${icon} ${truncate(options.sourceName, 30)}${count}`;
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

  lines.push('');

  if (options.staleReason !== null) {
    lines.push(`Couldn't refresh: ${escapeMarkdown(options.staleReason)}. Showing the last counts we got.`);
  } else if (options.fetchedAt !== null) {
    lines.push(`Updated ${timeAgo(new Date(options.fetchedAt).toISOString(), options.now)}.`);
  }

  return lines.join('\n');
}
