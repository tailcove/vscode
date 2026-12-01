import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_DIFF_LINES, mapDeployedLines, mapLine, splitLines } from '../src/lineDiff';

const deployed = ['<?php', '', 'class ChargeCard', '{', '    public function handle()', '    {', '        $this->charge();', '    }', '}'];

describe('mapDeployedLines', () => {
  it('keeps lines in place when nothing changed', () => {
    assert.deepEqual(mapDeployedLines(deployed, deployed), deployed.map((_, i) => i));
  });

  it('follows lines moved down by an insert above them', () => {
    const current = ['<?php', '', 'use App\\Billing;', 'use App\\Cards;', '', ...deployed.slice(2)];
    const map = mapDeployedLines(deployed, current);

    assert.equal(mapLine(map, 6), 9);
    assert.equal(current[9], '        $this->charge();');
    assert.equal(mapLine(map, 0), 0);
  });

  it('drops a deleted line and keeps the rest', () => {
    const current = deployed.filter((_, i) => i !== 6);
    const map = mapDeployedLines(deployed, current);

    assert.equal(mapLine(map, 6), null);
    assert.equal(mapLine(map, 7), 6);
  });

  it('treats a line changed in place as the same line', () => {
    const current = [...deployed];
    current[6] = '        $this->charge($card);';

    assert.equal(mapLine(mapDeployedLines(deployed, current), 6), 6);
  });

  it('follows a block moved below another', () => {
    const a = ['function a() {', '  one();', '}', 'function b() {', '  two();', '}'];
    const b = ['function b() {', '  two();', '}', 'function a() {', '  one();', '}'];
    const map = mapDeployedLines(a, b);

    // `two()` is the longer run kept; `one()` moved and is either followed or dropped, never put on the wrong line.
    assert.equal(mapLine(map, 4), 1);
    const one = mapLine(map, 1);
    assert.ok(one === null || b[one] === '  one();');
  });

  it('ignores trailing whitespace and line endings', () => {
    assert.deepEqual(mapDeployedLines(splitLines('a\r\nb  \r\nc'), splitLines('a\nb\nc')), [0, 1, 2]);
  });

  it('gives up on files that are too big', () => {
    const big = new Array<string>(MAX_DIFF_LINES + 1).fill('x');

    assert.equal(mapDeployedLines(big, ['x']), null);
    assert.equal(mapLine(null, 3), null);
  });
});
