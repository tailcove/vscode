import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseHotspots, type Hotspot } from '../src/api';
import { HotspotIndex, hotspotsForFile, pathKey } from '../src/hotspots';
import { hotspotsBody } from './helpers';

const index = new HotspotIndex(parseHotspots(hotspotsBody, 'src_01', 7).hotspots);

function spot(line: number | null, occurrences: number, title = `issue ${line}`): Hotspot {
  return {
    path: 'src/app.ts',
    line,
    occurrences,
    lastSeen: '2026-11-30T00:00:00Z',
    issues: [{ id: `iss_${title}`, title, occurrences, lastSeen: '2026-11-30T00:00:00Z', url: 'https://tailcove.dev/i' }],
    commit: null,
  };
}

describe('hotspotsForFile', () => {
  it('splits a file into marked lines and issues without a line', () => {
    const file = hotspotsForFile(index, 'app/Jobs/ChargeCard.php', 1);

    assert.deepEqual(
      file.lined.map((hotspot) => hotspot.line),
      [42],
    );
    assert.equal(file.unplaced.length, 1);
    assert.equal(file.unplaced[0]?.issues[0]?.title, 'TimeoutException');
    assert.equal(file.totalOccurrences, 217);
  });

  it('finds nothing for another file', () => {
    const file = hotspotsForFile(index, 'app/Models/User.php', 1);

    assert.deepEqual(file, { lined: [], unplaced: [], totalOccurrences: 0 });
  });

  it('matches whatever the slashes or a leading ./ look like', () => {
    assert.equal(hotspotsForFile(index, './app\\Jobs\\ChargeCard.php', 1).lined.length, 1);
    assert.equal(hotspotsForFile(index, '/app/Jobs/ChargeCard.php', 1).lined.length, 1);
  });

  it('hides lines under the minimum', () => {
    const file = hotspotsForFile(index, 'app/Jobs/ChargeCard.php', 5);

    assert.equal(file.lined.length, 1);
    assert.equal(file.unplaced.length, 0);
    assert.equal(file.totalOccurrences, 214);
    assert.equal(hotspotsForFile(index, 'app/Jobs/ChargeCard.php', 1000).totalOccurrences, 0);
  });

  it('treats a minimum below one as one', () => {
    assert.equal(hotspotsForFile(index, 'app/Jobs/ChargeCard.php', 0).totalOccurrences, 217);
  });

  it('sorts busiest first and merges two groups on one line', () => {
    const local = new HotspotIndex([spot(10, 3, 'a'), spot(20, 50, 'b'), spot(10, 4, 'c'), spot(30, 3, 'd')]);

    const file = hotspotsForFile(local, 'src/app.ts', 1);

    assert.deepEqual(
      file.lined.map((hotspot) => [hotspot.line, hotspot.occurrences]),
      [
        [20, 50],
        [10, 7],
        [30, 3],
      ],
    );
    assert.deepEqual(
      file.lined[1]?.issues.map((issue) => issue.title),
      ['c', 'a'],
    );
  });

  it('counts the paths it indexed', () => {
    assert.equal(index.size, 2);
  });
});

describe('pathKey', () => {
  it('normalizes separators and leading markers', () => {
    assert.equal(pathKey('a\\b\\c.ts'), 'a/b/c.ts');
    assert.equal(pathKey('./././a.ts'), 'a.ts');
    assert.equal(pathKey('//a.ts'), 'a.ts');
  });
});
