# Changelog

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
