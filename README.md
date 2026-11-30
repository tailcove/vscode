# Tailcove for VS Code

Production errors next to the code that raised them.

Open `app/Jobs/ChargeCard.php` and line 42 says `214 errors this week · CardDeclined: insufficient funds`. Hover it and
you get each issue behind that line, how often it happened, when it was last seen and a link to open it in
[Tailcove](https://tailcove.dev). You know which lines are failing in production before you change them.

The extension only reads. It never resolves, mutes or changes anything in Tailcove.

## What you see

- **A mark in the gutter** on every line that raised an open issue in the last 7 days (you can change the window).
- **A note at the end of the line** with the error count and the busiest issue's title. Turn it off with
  `tailcove.showInlineText` if you only want the gutter mark.
- **A hover** listing the issues on that line, busiest first, each with its count, when it was last seen and an
  "Open in Tailcove" link.
- **A status bar item** with the source you're looking at and the number of errors from the open file. Its tooltip also
  lists issues that Tailcove knows came from this file but couldn't pin to a line. Click it to jump between the marked
  lines.

Line numbers come from the code that's deployed, so they can drift once your copy of the file differs. While you edit a
file the marks follow the lines they're on, and the hover says so.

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
3. That's it. If your team has one source it's picked for you; otherwise run **Tailcove: Choose Source**.

The token can only read: it lists your sources, reads issues and reads logs. It's kept in VS Code's secret storage, never
in your settings or in a file. It shows up on tailcove.dev under Settings, API tokens as "Tailcove for VS Code on"
followed by your computer's name, and revoking it there signs the extension out.

## Commands

- **Tailcove: Sign In** starts the browser sign-in.
- **Tailcove: Sign Out** forgets the token on this machine.
- **Tailcove: Choose Source** picks the source to show. The choice is remembered for each workspace folder.
- **Tailcove: Refresh** fetches new counts now instead of waiting for the next refresh.
- **Tailcove: Show Hotspots in This File** lists the marked lines in the open file so you can jump to one.

## Settings

- `tailcove.apiUrl` (default `https://tailcove.dev/api/v1`): the API to talk to. Change it for a self-hosted or local
  Tailcove, for example `http://localhost/api/v1`. You sign in separately for each server.
- `tailcove.source` (default empty): a source id (`src_…`) or name. When it's set it wins over the choice you made with
  Choose Source. It can be set per workspace folder.
- `tailcove.days` (default `7`): how many days of errors to count, from 1 to 30.
- `tailcove.refreshMinutes` (default `5`, at least `1`): how often to fetch new counts.
- `tailcove.showInlineText` (default `true`): show the note at the end of a marked line.
- `tailcove.minOccurrences` (default `1`): hide lines with fewer errors than this.

## How files are matched

Tailcove sends paths relative to your repository, like `app/Jobs/ChargeCard.php`. The extension works out the path of
the open file from the root of its git repository (through VS Code's built-in Git extension), or from the workspace
folder when there's no repository. Turning the paths in your stack traces (`/var/www/html/app/...`) into repository
paths happens on the Tailcove side, with the same settings as code links. If marks are missing for your own code, see
[How paths are matched](https://tailcove.dev/docs/editor).

## Network use

The extension does nothing until you sign in. After that it makes one request for the source's whole list when it
starts and then one every `tailcove.refreshMinutes`. Switching files or typing never calls the API. If Tailcove can't be
reached it keeps showing the last counts and tries again later, without popping up messages. A `429` is answered by
waiting as long as the server asks.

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
