# Changelog

## 0.3.0

- Fix with AI in the hover and the Hotspots view hands the issue (message, stack trace, where it was raised) to the
  editor's chat as a request to fix it: Copilot chat in VS Code, the chat in Cursor and Windsurf.
- Tailcove: Connect AI Assistant adds Tailcove's MCP server to VS Code, Cursor or Windsurf by its URL. The assistant signs
  in through the browser the first time; no token is stored in a file.

## 0.2.0

- A Tailcove view in the activity bar lists the files and lines with errors, busiest first. Click a line to open it.
- Files with errors get a count badge in the Explorer, and folders get the total of what's under them.
- The source is picked from your folder's git remote when exactly one source's repository matches it.
- When the errors' paths don't match your folder, the extension says so once, with an example path and a button to
  the source's Code links card.
- A Get started walkthrough on the Welcome page.
- Marked lines of open files show as warnings in the Problems panel (`tailcove.showProblems`).
- A count above each function with errors (`tailcove.showCodeLens`).
- The hover shows the latest message and the stack trace through your code, with links to open the frames, show recent
  logs in a side document and copy the error details.
- Compare With Another Source shows two sources side by side, for example staging and production. The status bar item
  now opens a short menu.
- Marks are placed against the deployed commit when Tailcove knows it and your clone has it, so they land on the right
  line after code above them moved.
- Allow Resolving From the Editor signs in for a token that may resolve and ignore issues, from the hover or the
  Hotspots view, with Undo.
- Live updates over a WebSocket where the editor supports one (`tailcove.liveUpdates`); polling stays as the fallback.

## 0.1.0

First release.

- Lines with open Tailcove issues get a gutter mark and a note at the end of the line, such as
  `214 errors this week · CardDeclined: insufficient funds`.
- Hovering a marked line lists its issues with their counts, when each was last seen and a link to open it in Tailcove.
- The status bar shows the source and how many errors came from the open file. Issues known to come from the file but
  without a line number are listed in its tooltip.
- Sign in from the editor with a short code you approve in the browser. The token is kept in VS Code's secret storage.
- Commands: Sign In, Sign Out, Choose Source, Refresh and Show Hotspots in This File.
- Settings for the server, the source, the window in days, how often to refresh, the inline note and a minimum count.
