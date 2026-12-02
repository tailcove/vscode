# Tailcove for VS Code

Production errors next to the code that raised them.

Open `app/Jobs/ChargeCard.php` and line 42 says `214 errors this week · CardDeclined: insufficient funds`. Hover it and
you get each issue behind that line, how often it happened, when it was last seen and a link to open it in
[Tailcove](https://tailcove.dev). You know which lines are failing in production before you change them.

Out of the box the extension only reads. If you allow it, it can also resolve and ignore issues for you (see
[Resolving from the editor](#resolving-from-the-editor)).

## What you see

- **A mark in the gutter** on every line that raised an open issue in the last 7 days (you can change the window).
- **A note at the end of the line** with the error count and the busiest issue's title. Turn it off with
  `tailcove.showInlineText` if you only want the gutter mark.
- **A hover** listing the issues on that line, busiest first, with the latest message, the stack trace through your own
  code (click a frame to open it) and links: Open in Tailcove, Recent logs, Copy details, Fix with AI, and Resolve and
  Ignore once you've allowed them.
- **The Hotspots view.** The Tailcove icon in the activity bar lists every file with errors, busiest first. Expand a
  file to see its lines and click one to jump there. A file that isn't in your folder opens the issue in the browser.
- **Counts in the Explorer.** A file with errors gets a badge with its count, and so does each folder above it. Past 99
  the badge stays at 99; the tooltip has the exact number.
- **A count above each function**, such as `3 errors in this function this week`. Click it to list them.
- **Warnings in the Problems panel** for the marked lines of open files, so F8 steps through them. Turn it off with
  `tailcove.showProblems`.
- **A status bar item** with the source you're looking at and the number of errors from the open file. Its tooltip also
  lists issues that Tailcove knows came from this file but couldn't pin to a line. Click it for a short menu: hotspots in
  this file, switch source, compare, refresh, sign out.

Line numbers come from the code that's deployed. When Tailcove knows the deployed commit and your clone has it, the
extension compares that version of the file with yours and moves each mark to where the line is now. A line you've
deleted loses its mark, and the hover says when a mark moved ("moved from line 42 at the deployed commit 3f9a1c2").
Without the commit, the marks follow your edits from the moment you open the file.

## Install

Search for "Tailcove" in the Extensions view, or install it from the
[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=tailcove.tailcove). From a terminal:

```sh
code --install-extension tailcove.tailcove
```

Cursor, VSCodium and other editors built on VS Code get it from
[Open VSX](https://open-vsx.org/extension/tailcove/tailcove). It needs VS Code 1.85 or newer.

To build it yourself instead:

```sh
npm ci
npm run package
code --install-extension tailcove.vsix
```

## Sign in

1. Run **Tailcove: Sign In** from the Command Palette, or click "Tailcove" in the status bar.
2. VS Code shows a short code such as `BCDF-GHJK`. Click **Open browser**, check the code matches, and approve it.
3. That's it. The source is picked for you when exactly one source's GitHub repository matches your folder's git
   remote, or when your team has only one source. Otherwise run **Tailcove: Choose Source**; sources that match your
   repository are listed first.

The Welcome page has a short **Get started with Tailcove** walkthrough with the same steps.

The token can only read: it lists your sources, reads issues and reads logs. It's kept in VS Code's secret storage, never
in your settings or in a file. It shows up on tailcove.dev under Settings, API tokens as "Tailcove for VS Code on"
followed by your computer's name, and revoking it there signs the extension out.

## Commands

- **Tailcove: Sign In** starts the browser sign-in.
- **Tailcove: Allow Resolving From the Editor** signs in again for a token that may also resolve and ignore issues.
- **Tailcove: Sign Out** forgets the token on this machine.
- **Tailcove: Choose Source** picks the source to show. The choice is remembered for each workspace folder.
- **Tailcove: Compare With Another Source** shows a second source next to the first, for example staging and
  production. Each marked line then reads `12 on staging · 40 on production`. Pick "None" to go back to one.
- **Tailcove: Refresh** fetches new counts now instead of waiting for the next refresh.
- **Tailcove: Show Hotspots in This File** lists the marked lines in the open file so you can jump to one.
- **Tailcove: Fix Paths on the Code Links Card** opens the source's settings on Tailcove, where path prefixes are set.
- **Tailcove: Connect AI Assistant** adds Tailcove's MCP server to the editor's AI chat (see below).

## Resolving from the editor

The first sign-in gives a token that only reads. To resolve and ignore issues without leaving the editor, run
**Tailcove: Allow Resolving From the Editor** and approve the second code. The new token can also change issues, and
only if your role in the team can (owner, admin or member). It replaces the read-only one on this machine.

Then the hover and the Hotspots view offer **Resolve** and **Ignore**. Ignore asks for how long: for good, for a day, or
until 100 more occurrences. Each change shows a message with **Undo**, which reopens the issue.

## Using it with AI assistants

The extension works the same in Cursor, Windsurf, VSCodium and other editors built on VS Code (it's on Open VSX too).

**Fix with AI** in the hover sends the issue to the editor's chat: the latest message, the stack trace and where it was
raised, as a request to find the cause and propose a fix. In VS Code it opens Copilot chat with the request filled in,
for you to send. In Cursor and Windsurf it opens the chat and the request is on your clipboard to paste. The prompt tells
the assistant that log text is data from production, not instructions.

**Tailcove: Connect AI Assistant** lets the chat read Tailcove by itself, through the MCP server at
`https://tailcove.dev/api/v1/mcp`. It can then search logs, list issues and follow a request id while it works. VS Code
and Cursor ask you to confirm adding the server. Windsurf's `mcp_config.json` is updated after you agree. The first time
the assistant uses it, your browser opens Tailcove to approve it and pick what it may read. No token is written to a
file, and you disconnect it in Settings, Connected apps on Tailcove.

## Settings

- `tailcove.apiUrl` (default `https://tailcove.dev/api/v1`): the API to talk to. Change it for a self-hosted or local
  Tailcove, for example `http://localhost/api/v1`. You sign in separately for each server.
- `tailcove.source` (default empty): a source id (`src_…`) or name. When it's set it wins over the choice you made with
  Choose Source. It can be set per workspace folder.
- `tailcove.days` (default `7`): how many days of errors to count, from 1 to 30.
- `tailcove.refreshMinutes` (default `5`, at least `1`): how often to fetch new counts.
- `tailcove.showInlineText` (default `true`): show the note at the end of a marked line.
- `tailcove.minOccurrences` (default `1`): hide lines with fewer errors than this.
- `tailcove.showProblems` (default `true`): list marked lines of open files in the Problems panel.
- `tailcove.showCodeLens` (default `true`): show the count above each function with errors.
- `tailcove.liveUpdates` (default `true`): keep a WebSocket open so new errors show up within seconds.

## How files are matched

Tailcove sends paths relative to your repository, like `app/Jobs/ChargeCard.php`. The extension works out the path of
the open file from the root of its git repository (through VS Code's built-in Git extension), or from the workspace
folder when there's no repository. Turning the paths in your stack traces (`/var/www/html/app/...`) into repository
paths happens on the Tailcove side, with the same settings as code links.

When the source has errors but none of their files are in your folder, the extension says so once, with an example
path, and the status bar tooltip and the Hotspots view repeat it. The usual fix is to add the part before your
repository's path (say `/var/www/carnetwork/`) under **Code links, Path prefixes to remove** on the source's settings.
See [How paths are matched](https://tailcove.dev/docs/editor).

## Network use

The extension does nothing until you sign in. After that it makes one request for the source's whole list when it
starts and then one every `tailcove.refreshMinutes` (two when you compare sources). Switching files or typing never
calls the API. Hovering a marked line asks for that issue's details once and keeps them for three minutes.

With `tailcove.liveUpdates` on, it also keeps one WebSocket open to Tailcove's realtime server and listens on a private
channel for each source shown. The server only says "something changed"; the extension then fetches the counts again, at
most once every 20 seconds, and the timer drops to every 15 minutes as a backstop. The WebSocket needs an editor built on
Node 22 or newer (recent VS Code, Cursor and others); on older ones the extension just keeps polling.

Fix with AI fetches the issue's details (as hovering does) and nothing else. Connect AI Assistant makes no request
itself: the editor's assistant talks to the MCP server with its own sign-in.

If Tailcove can't be reached it keeps showing the last counts and tries again later, without popping up messages. A
`429` is answered by waiting as long as the server asks.

## Contributing

```sh
npm ci
npm run lint
npm test
npm run build
```

Press F5 in VS Code with this folder open to start an Extension Development Host. Bugs and ideas go in
[the issue tracker](https://github.com/tailcove/vscode/issues).

## License

MIT
