import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isTrustedIssueUrl, openIssueCommandUri, secretKeyFor, userAgent } from '../src/links';
import { readSettings } from '../src/settings';
import { findSource, resolveSource } from '../src/sources';

const SOURCES = [
  { id: 'src_01', name: 'Checkout API', platform: 'laravel', environment: null, repository: null },
  { id: 'src_02', name: 'Web', platform: 'browser', environment: null, repository: null },
];

describe('readSettings', () => {
  it('uses the defaults for missing values', () => {
    assert.deepEqual(
      readSettings(() => undefined),
      { apiUrl: 'https://tailcove.dev/api/v1', source: '', days: 7, refreshMinutes: 5, showInlineText: true, minOccurrences: 1, showProblems: true, showCodeLens: true, liveUpdates: true },
    );
  });

  it('fixes values outside their range', () => {
    const values: Record<string, unknown> = {
      apiUrl: 'http://localhost/api/v1/',
      source: '  src_01 ',
      days: 90,
      refreshMinutes: 0,
      showInlineText: false,
      minOccurrences: 0.5,
      showProblems: false,
      showCodeLens: 'yes',
      liveUpdates: false,
    };

    assert.deepEqual(
      readSettings((key) => values[key]),
      { apiUrl: 'http://localhost/api/v1', source: 'src_01', days: 30, refreshMinutes: 1, showInlineText: false, minOccurrences: 1, showProblems: false, showCodeLens: true, liveUpdates: false },
    );
  });

  it('ignores an api url that is not http or https', () => {
    assert.equal(readSettings((key) => (key === 'apiUrl' ? 'file:///etc/passwd' : undefined)).apiUrl, 'https://tailcove.dev/api/v1');
    assert.equal(readSettings((key) => (key === 'apiUrl' ? 'not a url' : undefined)).apiUrl, 'https://tailcove.dev/api/v1');
  });
});

describe('resolveSource', () => {
  it('lets the setting win, by id or by name', () => {
    assert.deepEqual(resolveSource('src_02', 'src_01', SOURCES), { kind: 'chosen', source: SOURCES[1], from: 'setting' });
    assert.deepEqual(resolveSource('checkout api', null, SOURCES), { kind: 'chosen', source: SOURCES[0], from: 'setting' });
  });

  it('says when the setting names nothing visible', () => {
    assert.deepEqual(resolveSource('Billing', 'src_01', SOURCES), { kind: 'settingNotFound', setting: 'Billing' });
  });

  it('uses the remembered choice while it still exists', () => {
    assert.deepEqual(resolveSource('', 'src_02', SOURCES), { kind: 'chosen', source: SOURCES[1], from: 'remembered' });
    assert.deepEqual(resolveSource('', 'src_99', SOURCES), { kind: 'needsChoice' });
  });

  it('picks the only source, and says when there are none', () => {
    assert.deepEqual(resolveSource('', null, [SOURCES[0]!]), { kind: 'chosen', source: SOURCES[0], from: 'only' });
    assert.deepEqual(resolveSource('', null, []), { kind: 'none' });
    assert.deepEqual(resolveSource('', null, SOURCES), { kind: 'needsChoice' });
  });

  it('prefers an exact id over a name', () => {
    const tricky = [
      { id: 'src_a', name: 'src_b', platform: null, environment: null, repository: null },
      { id: 'src_b', name: 'Real', platform: null, environment: null, repository: null },
    ];

    assert.equal(findSource('src_b', tricky)?.name, 'Real');
  });
});

describe('links', () => {
  it('opens only http(s) links on the API server', () => {
    const api = 'https://tailcove.dev/api/v1';

    assert.equal(isTrustedIssueUrl('https://tailcove.dev/sources/src_01/issues/iss_01', api), true);
    assert.equal(isTrustedIssueUrl('https://evil.example/sources/src_01', api), false);
    assert.equal(isTrustedIssueUrl('https://tailcove.dev.evil.example/x', api), false);
    assert.equal(isTrustedIssueUrl('http://tailcove.dev/x', api), false);
    assert.equal(isTrustedIssueUrl('javascript:alert(1)', api), false);
    assert.equal(isTrustedIssueUrl('not a url', api), false);
    assert.equal(isTrustedIssueUrl('http://localhost/sources/src_01/issues/iss_01', 'http://localhost/api/v1'), true);
  });

  it('builds the hover command link', () => {
    const uri = openIssueCommandUri('https://tailcove.dev/sources/src_01/issues/iss_01');

    assert.ok(uri.startsWith('command:tailcove.openIssue?'));
    assert.deepEqual(JSON.parse(decodeURIComponent(uri.split('?')[1] ?? '')), ['https://tailcove.dev/sources/src_01/issues/iss_01']);
  });

  it('keeps one token per server', () => {
    assert.equal(secretKeyFor('https://tailcove.dev/api/v1'), 'tailcove.token:https://tailcove.dev');
    assert.equal(secretKeyFor('http://localhost:8080/api/v1'), 'tailcove.token:http://localhost:8080');
    assert.notEqual(secretKeyFor('https://tailcove.dev/api/v1'), secretKeyFor('http://localhost/api/v1'));
  });

  it('formats the user agent', () => {
    assert.equal(userAgent('0.1.0', 'darwin'), 'tailcove-vscode/0.1.0 (darwin)');
    assert.equal(userAgent('0.1.0', 'linux', 'x64'), 'tailcove-vscode/0.1.0 (linux; x64)');
  });
});
