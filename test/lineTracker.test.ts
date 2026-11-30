import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LineTracker, mapThroughEdit, type LineEdit } from '../src/lineTracker';

function edit(startLine: number, startCharacter: number, endLine: number, endCharacter: number, insertedLineBreaks: number): LineEdit {
  return { startLine, startCharacter, endLine, endCharacter, insertedLineBreaks };
}

describe('mapThroughEdit', () => {
  it('leaves lines above an edit alone', () => {
    assert.equal(mapThroughEdit(3, edit(10, 0, 10, 0, 5)), 3);
  });

  it('moves lines below an insert down', () => {
    assert.equal(mapThroughEdit(20, edit(10, 4, 10, 4, 2)), 22);
  });

  it('moves lines below a deletion up', () => {
    assert.equal(mapThroughEdit(20, edit(10, 0, 13, 0, 0)), 17);
  });

  it('keeps a line when typing inside it, and moves it when Enter is pressed at its start', () => {
    assert.equal(mapThroughEdit(10, edit(10, 4, 10, 9, 0)), 10);
    assert.equal(mapThroughEdit(10, edit(10, 8, 10, 8, 1)), 10);
    assert.equal(mapThroughEdit(10, edit(10, 0, 10, 0, 1)), 11);
  });

  it('drops a line that was deleted', () => {
    assert.equal(mapThroughEdit(11, edit(10, 0, 12, 0, 0)), null);
    assert.equal(mapThroughEdit(10, edit(10, 0, 12, 0, 0)), null);
  });

  it('keeps the line after whole deleted lines', () => {
    // Lines 10 and 11 deleted: line 12 is now line 10.
    assert.equal(mapThroughEdit(12, edit(10, 0, 12, 0, 0)), 10);
  });

  it('keeps the start line of a block that began partway through it', () => {
    assert.equal(mapThroughEdit(10, edit(10, 5, 12, 3, 0)), 10);
    assert.equal(mapThroughEdit(12, edit(10, 5, 12, 3, 0)), null);
  });
});

describe('LineTracker', () => {
  it('maps through every edit since the file was opened', () => {
    const tracker = new LineTracker();
    assert.equal(tracker.edited, false);
    assert.equal(tracker.map(41), 41);

    tracker.apply([edit(0, 0, 0, 0, 3)]); // three lines added at the top
    tracker.apply([edit(5, 0, 7, 0, 0)]); // two lines removed further down

    assert.equal(tracker.edited, true);
    assert.equal(tracker.map(41), 42);
    assert.equal(tracker.map(2), null); // line 2 became 5, then was deleted
  });

  it('applies a multi-cursor change from the bottom up', () => {
    const tracker = new LineTracker();

    // One event, two inserts of one line each, reported top first.
    tracker.apply([edit(2, 0, 2, 0, 1), edit(8, 0, 8, 0, 1)]);

    assert.equal(tracker.map(1), 1);
    assert.equal(tracker.map(5), 6);
    assert.equal(tracker.map(9), 11);
  });

  it('forgets a deleted line for good', () => {
    const tracker = new LineTracker();
    tracker.apply([edit(4, 0, 5, 0, 0)]);
    tracker.apply([edit(0, 0, 0, 0, 1)]);

    assert.equal(tracker.map(4), null);
    assert.equal(tracker.map(5), 5);
  });
});
