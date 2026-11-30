import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseHotspots, type Hotspot } from '../src/api';
import { escapeMarkdown, hoverMarkdown, inlineText, statusText, statusTooltip, timeAgo, truncate, windowLabel } from '../src/format';
import { HotspotIndex, hotspotsForFile } from '../src/hotspots';
import { openIssueCommandUri } from '../src/links';
import { hotspotsBody } from './helpers';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const hotspots = parseHotspots(hotspotsBody, 'src_01', 7).hotspots;
const charge = hotspots[0] as Hotspot;

describe('inline text', () => {
  it('reads like the example', () => {
    const single = { ...charge, issues: charge.issues.slice(0, 1) };

    assert.equal(inlineText(single, 7), '214 errors this week · CardDeclined: insufficient funds');
  });

  it('mentions the other issues on the line', () => {
    assert.equal(inlineText(charge, 7), '214 errors this week · CardDeclined: insufficient funds (+1 more)');
  });

  it('uses the window and singulars', () => {
    const one = { ...charge, occurrences: 1, issues: [] };

    assert.equal(inlineText(one, 1), '1 error today');
    assert.equal(inlineText({ ...charge, occurrences: 12345, issues: [] }, 14), '12,345 errors in the last 14 days');
  });

  it('shortens long titles and flattens new lines', () => {
    const long = { ...charge, issues: [{ ...charge.issues[0]!, title: 'Exception:\n' + 'x'.repeat(200) }] };
    const text = inlineText(long, 7, 20);

    assert.ok(text.endsWith('…'));
    assert.ok(!text.includes('\n'));
    assert.ok(text.length < 60);
  });
});

describe('labels', () => {
  it('names the window', () => {
    assert.equal(windowLabel(1), 'today');
    assert.equal(windowLabel(7), 'this week');
    assert.equal(windowLabel(30), 'in the last 30 days');
  });

  it('truncates on a character budget', () => {
    assert.equal(truncate('short', 10), 'short');
    assert.equal(truncate('a long title here', 8), 'a long…');
  });

  it('says how long ago', () => {
    assert.equal(timeAgo('2026-11-30T11:59:30Z', NOW), 'just now');
    assert.equal(timeAgo('2026-11-30T11:59:00Z', NOW), '1 minute ago');
    assert.equal(timeAgo('2026-11-30T09:00:00Z', NOW), '3 hours ago');
    assert.equal(timeAgo('2026-11-28T12:00:00Z', NOW), '2 days ago');
    assert.equal(timeAgo('2026-12-01T12:00:00Z', NOW), 'just now');
    assert.equal(timeAgo('', NOW), '');
    assert.equal(timeAgo('yesterday', NOW), '');
  });
});

describe('hover', () => {
  it('lists each issue with its count, last seen and a link', () => {
    const markdown = hoverMarkdown(charge, { days: 7, now: NOW, openLink: openIssueCommandUri, edited: false });

    assert.match(markdown, /^\*\*Tailcove\*\* · 214 errors this week on this line/);
    assert.match(markdown, /CardDeclined: insufficient funds/);
    assert.match(markdown, /200 times this week · last seen 2 hours ago · \[Open in Tailcove\]\(command:tailcove\.openIssue\?/);
    assert.match(markdown, /14 times this week · last seen 1 day ago/);
    assert.ok(markdown.includes(encodeURIComponent(JSON.stringify(['https://tailcove.dev/sources/src_01/issues/iss_01']))));
    assert.match(markdown, /Line numbers are from the deployed code/);
  });

  it('says the mark followed edits once the file changed', () => {
    const markdown = hoverMarkdown(charge, { days: 7, now: NOW, openLink: (url) => url, edited: true });

    assert.match(markdown, /followed your edits/);
  });

  it('caps the list', () => {
    const many: Hotspot = {
      ...charge,
      issues: Array.from({ length: 8 }, (_, n) => ({ ...charge.issues[0]!, id: `iss_${n}`, title: `Issue ${n}` })),
    };
    const markdown = hoverMarkdown(many, { days: 7, now: NOW, openLink: (url) => url, edited: false, maxIssues: 3 });

    assert.match(markdown, /Issue 2/);
    assert.doesNotMatch(markdown, /Issue 3\*/);
    assert.match(markdown, /and 5 more issues on this line/);
  });

  it('escapes titles so they cannot add links or commands', () => {
    const hostile: Hotspot = {
      ...charge,
      issues: [{ ...charge.issues[0]!, title: '[click](command:workbench.action.terminal.new) <img src=x> `code` $(alert)' }],
    };
    const markdown = hoverMarkdown(hostile, { days: 7, now: NOW, openLink: (url) => url, edited: false });

    assert.ok(!markdown.includes('[click](command:'));
    assert.ok(markdown.includes('\\[click\\]\\(command:workbench\\.action\\.terminal\\.new\\)'));
    assert.ok(markdown.includes('\\<img src=x\\>'));
    assert.ok(markdown.includes('$\\(alert\\)'));
  });

  it('escapes markdown specials', () => {
    assert.equal(escapeMarkdown('a*b_c'), 'a\\*b\\_c');
    assert.equal(escapeMarkdown('line\nbreak'), 'line break');
  });
});

describe('status bar', () => {
  const file = hotspotsForFile(new HotspotIndex(hotspots), 'app/Jobs/ChargeCard.php', 1);
  const base = { sourceName: 'Checkout API', days: 7, file, staleReason: null, fetchedAt: NOW - 120_000, now: NOW };

  it('shows the source and the file count', () => {
    assert.equal(statusText(base), '$(warning) Checkout API · 217');
    assert.equal(statusText({ ...base, file: null }), '$(pulse) Checkout API');
    assert.equal(statusText({ ...base, staleReason: 'offline' }), '$(cloud-offline) Checkout API · 217');
  });

  it('lists the issues without a line in the tooltip', () => {
    const tooltip = statusTooltip(base);

    assert.match(tooltip, /217 errors from this file this week, in 2 places\./);
    assert.match(tooltip, /Without a line number:\n- TimeoutException \(3 times\)/);
    assert.match(tooltip, /Updated 2 minutes ago\./);
  });

  it('says when the counts are old', () => {
    assert.match(statusTooltip({ ...base, staleReason: "Couldn't reach Tailcove" }), /Couldn't refresh: .*Showing the last counts we got\./);
  });

  it('handles a file with nothing and no file', () => {
    const empty = hotspotsForFile(new HotspotIndex([]), 'x.ts', 1);

    assert.match(statusTooltip({ ...base, file: empty }), /No errors from this file this week\./);
    assert.match(statusTooltip({ ...base, file: null }), /Open a file in a git repository/);
  });
});
