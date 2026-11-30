/**
 * Keeps the marks on the right lines while a file is edited. Tailcove's line numbers are from the deployed code; once
 * the file is open, every edit above a mark moves it. The tracker records the edits since the file was opened and maps
 * a deployed line to where it is now, or to null once the line itself was deleted.
 *
 * Lines here are 0-based, like the editor's.
 */

export interface LineEdit {
  /** First line touched by the replaced range. */
  startLine: number;
  /** Character on the start line where the replaced range begins. */
  startCharacter: number;
  /** Last line touched by the replaced range. */
  endLine: number;
  /** Character on the end line where the replaced range ends. */
  endCharacter: number;
  /** How many line breaks the inserted text has. */
  insertedLineBreaks: number;
}

export class LineTracker {
  private readonly edits: LineEdit[] = [];

  get edited(): boolean {
    return this.edits.length > 0;
  }

  /** Records the changes of one document change event, in the order the editor reports them. */
  apply(changes: readonly LineEdit[]): void {
    // The editor reports a multi-cursor edit's changes against the document before the event; applying them from the
    // bottom up keeps each one's coordinates valid.
    const ordered = [...changes].sort((a, b) => b.startLine - a.startLine || b.startCharacter - a.startCharacter);
    this.edits.push(...ordered);
  }

  /** Where `line` (as deployed) is now, or null when the edits removed it. */
  map(line: number): number | null {
    let current: number | null = line;

    for (const edit of this.edits) {
      current = mapThroughEdit(current, edit);

      if (current === null) {
        return null;
      }
    }

    return current;
  }
}

export function mapThroughEdit(line: number, edit: LineEdit): number | null {
  const removedBreaks = edit.endLine - edit.startLine;
  const delta = edit.insertedLineBreaks - removedBreaks;

  if (line < edit.startLine) {
    return line;
  }

  if (line > edit.endLine) {
    return line + delta;
  }

  if (removedBreaks === 0) {
    // An edit inside one line. A line break typed at its very start pushes the line's text down; anywhere else the
    // line's start stays put and the mark with it.
    return line === edit.startLine && edit.startCharacter === 0 ? line + edit.insertedLineBreaks : line;
  }

  // The line was inside a replaced block that spanned several lines. Its start line survives when text before the
  // range is still there; the end line survives when the range stopped at its very start (whole lines were replaced),
  // and lands after whatever was inserted. Lines in between are gone.
  if (line === edit.startLine && edit.startCharacter > 0) {
    return line;
  }

  if (line === edit.endLine && edit.endCharacter === 0) {
    return edit.startLine + edit.insertedLineBreaks;
  }

  return null;
}
