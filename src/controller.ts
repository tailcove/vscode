import * as os from 'node:os';
import * as vscode from 'vscode';
import { ApiError, TailcoveApi, errorMessage, type Source } from './api';
import { HotspotCache, NoticeGate, nextRefreshDelay, type CacheEntry, type RefreshOutcome } from './cache';
import { abortableSleep, describeDeviceFlowEnd, waitForApproval } from './deviceFlow';
import { countLabel, hoverMarkdown, inlineText, statusText, statusTooltip, truncate } from './format';
import { RepositoryRoots } from './git';
import { hotspotsForFile, type FileHotspots } from './hotspots';
import { LineTracker } from './lineTracker';
import { isTrustedIssueUrl, openIssueCommandUri, secretKeyFor, userAgent } from './links';
import { repoRelativePath } from './paths';
import { readSettings, type Settings } from './settings';
import { resolveSource, type SourceChoice } from './sources';

const SOURCE_KEY = 'tailcove.source';
const RENDER_DELAY_MS = 150;

/**
 * Everything that touches VS Code: commands, the status bar, decorations, the timer. The logic it calls lives in the
 * other modules and is tested without the editor.
 */
export class Controller implements vscode.Disposable {
  private settings: Settings;
  private api: TailcoveApi;
  private token: string | null = null;
  private sources: Source[] | null = null;
  private sourcesLoading: Promise<void> | null = null;
  private choice: SourceChoice = { kind: 'needsChoice' };
  private readonly cache = new HotspotCache((sourceId, days) => this.fetchHotspots(sourceId, days));
  private readonly notices = new NoticeGate();
  private readonly roots = new RepositoryRoots();
  private readonly trackers = new Map<string, LineTracker>();
  private readonly statusItem: vscode.StatusBarItem;
  private readonly decoration: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | undefined;
  private renderTimer: NodeJS.Timeout | undefined;
  private signIn: AbortController | null = null;
  private disposed = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.settings = this.readSettings();
    this.api = this.makeApi();

    this.statusItem = vscode.window.createStatusBarItem('tailcove.status', vscode.StatusBarAlignment.Right, 100);
    this.statusItem.name = 'Tailcove';

    this.decoration = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
      overviewRulerColor: new vscode.ThemeColor('tailcove.overviewRuler'),
      overviewRulerLane: vscode.OverviewRulerLane.Right,
      light: { gutterIconPath: context.asAbsolutePath('media/gutter-light.svg'), gutterIconSize: 'contain' },
      dark: { gutterIconPath: context.asAbsolutePath('media/gutter-dark.svg'), gutterIconSize: 'contain' },
      after: {
        color: new vscode.ThemeColor('tailcove.inlineForeground'),
        margin: '0 0 0 2.5em',
        fontStyle: 'italic',
      },
    });

    this.disposables.push(
      this.statusItem,
      this.decoration,
      vscode.commands.registerCommand('tailcove.signIn', () => this.runSignIn()),
      vscode.commands.registerCommand('tailcove.signOut', () => this.runSignOut()),
      vscode.commands.registerCommand('tailcove.chooseSource', () => this.runChooseSource()),
      vscode.commands.registerCommand('tailcove.refresh', () => this.runRefresh()),
      vscode.commands.registerCommand('tailcove.openIssue', (url: unknown) => this.runOpenIssue(url)),
      vscode.commands.registerCommand('tailcove.showFileHotspots', () => this.runShowFileHotspots()),
      vscode.window.onDidChangeActiveTextEditor(() => this.onEditorFocus()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.scheduleRender()),
      vscode.workspace.onDidChangeTextDocument((event) => this.onDocumentChange(event)),
      vscode.workspace.onDidCloseTextDocument((document) => this.trackers.delete(document.uri.toString())),
      vscode.workspace.onDidChangeConfiguration((event) => this.onConfigurationChange(event)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.onEditorFocus()),
      context.secrets.onDidChange((event) => this.onSecretChange(event.key)),
    );
  }

  async start(): Promise<void> {
    this.token = (await this.context.secrets.get(secretKeyFor(this.settings.apiUrl))) ?? null;
    await this.afterTokenChange();
  }

  dispose(): void {
    this.disposed = true;
    this.signIn?.abort();
    clearTimeout(this.timer);
    clearTimeout(this.renderTimer);
    vscode.Disposable.from(...this.disposables).dispose();
  }

  // ---- signing in and out ----------------------------------------------------------------------------------------

  private async runSignIn(): Promise<void> {
    if (this.signIn !== null) {
      vscode.window.showInformationMessage('A Tailcove sign-in is already waiting for you in the browser.');

      return;
    }

    const abort = new AbortController();
    this.signIn = abort;

    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Tailcove', cancellable: true },
        async (progress, cancellation) => {
          cancellation.onCancellationRequested(() => abort.abort());
          progress.report({ message: 'Asking for a sign-in code…' });

          let code;

          try {
            code = await this.api.startDeviceLogin(os.hostname(), abort.signal);
          } catch (error) {
            if (!abort.signal.aborted) {
              vscode.window.showErrorMessage(`Couldn't start the Tailcove sign-in: ${errorMessage(error)}`);
            }

            return;
          }

          progress.report({ message: `Waiting for you to approve code ${code.userCode} in the browser…` });
          void this.offerCode(code.userCode, code.verificationUriComplete, abort.signal);

          const result = await waitForApproval(code, abort.signal, {
            poll: (deviceCode, signal) => this.api.pollToken(deviceCode, signal),
            sleep: abortableSleep,
            now: Date.now,
          });

          if (result.kind !== 'approved') {
            const message = describeDeviceFlowEnd(result);

            if (message !== null) {
              vscode.window.showWarningMessage(message);
            }

            return;
          }

          await this.context.secrets.store(secretKeyFor(this.settings.apiUrl), result.account.token);

          this.token = result.account.token;
          const who = result.account.user !== null ? ` as ${result.account.user.name}` : '';
          const team = result.account.team !== null ? ` (${result.account.team.name})` : '';
          vscode.window.showInformationMessage(`Signed in to Tailcove${who}${team}.`);
          await this.afterTokenChange();
        },
      );
    } finally {
      if (this.signIn === abort) {
        this.signIn = null;
      }
    }
  }

  /** The code, with buttons to open the approval page and to copy it. Stays up until the sign-in ends. */
  private async offerCode(userCode: string, url: string, signal: AbortSignal): Promise<void> {
    const open = 'Open browser';
    const copy = 'Copy code';

    while (!signal.aborted) {
      const answer = await vscode.window.showInformationMessage(
        `Your Tailcove sign-in code is ${userCode}. Check it matches the one in the browser, then approve it.`,
        open,
        copy,
      );

      if (signal.aborted || answer === undefined) {
        return;
      }

      if (answer === open) {
        await vscode.env.openExternal(vscode.Uri.parse(url, true));

        return;
      }

      await vscode.env.clipboard.writeText(userCode);
    }
  }

  private async runSignOut(): Promise<void> {
    await this.forgetToken();
    vscode.window.showInformationMessage(
      'Signed out of Tailcove. The token is still listed on tailcove.dev under Settings, API tokens; revoke it there if you won\'t use it again.',
    );
  }

  private async forgetToken(): Promise<void> {
    this.token = null;
    await this.context.secrets.delete(secretKeyFor(this.settings.apiUrl));
    await this.afterTokenChange();
  }

  private async onSecretChange(key: string): Promise<void> {
    // Another window signed in or out.
    if (key !== secretKeyFor(this.settings.apiUrl)) {
      return;
    }

    const token = (await this.context.secrets.get(key)) ?? null;

    if (token !== this.token) {
      this.token = token;
      await this.afterTokenChange();
    }
  }

  private async afterTokenChange(): Promise<void> {
    clearTimeout(this.timer);
    this.cache.clear();
    this.notices.reset();
    this.sources = null;
    this.sourcesLoading = null;
    await vscode.commands.executeCommand('setContext', 'tailcove.signedIn', this.token !== null);

    if (this.token === null) {
      this.choice = { kind: 'needsChoice' };
      this.renderAll();

      return;
    }

    await this.loadSources();
    await this.refreshNow();
  }

  /** 401 anywhere: the token was revoked or expired. */
  private async handleSignedOut(): Promise<void> {
    await this.forgetToken();
    const signIn = 'Sign in';
    void vscode.window
      .showWarningMessage('Signed out of Tailcove. The token was revoked or has expired.', signIn)
      .then((answer) => (answer === signIn ? vscode.commands.executeCommand('tailcove.signIn') : undefined));
  }

  // ---- sources ---------------------------------------------------------------------------------------------------

  private loadSources(): Promise<void> {
    if (this.sourcesLoading !== null) {
      return this.sourcesLoading;
    }

    const token = this.token;

    if (token === null) {
      return Promise.resolve();
    }

    const loading: Promise<void> = this.fetchSources(token).finally(() => {
      if (this.sourcesLoading === loading) {
        this.sourcesLoading = null;
      }
    });
    this.sourcesLoading = loading;

    return loading;
  }

  private async fetchSources(token: string): Promise<void> {
    try {
      const sources = await this.api.listSources(token);

      if (this.token === token) {
        this.sources = sources;
      }
    } catch (error) {
      if (error instanceof ApiError && error.kind === 'unauthorized') {
        await this.handleSignedOut();
      } else if (error instanceof ApiError && error.kind === 'forbidden' && this.notices.shouldShow('sources-forbidden')) {
        vscode.window.showWarningMessage(`Tailcove: ${error.message}`);
      }
      // Network trouble: try again on the next refresh, without a message.
    }
  }

  /** The workspace folder whose source is shown: the active file's, else the first one. */
  private currentFolder(): vscode.WorkspaceFolder | undefined {
    const active = vscode.window.activeTextEditor?.document.uri;

    return (active !== undefined ? vscode.workspace.getWorkspaceFolder(active) : undefined) ?? vscode.workspace.workspaceFolders?.[0];
  }

  private rememberedKey(folder: vscode.WorkspaceFolder | undefined): string {
    return `${SOURCE_KEY}:${folder?.uri.toString() ?? ''}`;
  }

  private resolveChoice(): SourceChoice {
    if (this.sources === null) {
      return { kind: 'needsChoice' };
    }

    const folder = this.currentFolder();
    const setting = vscode.workspace.getConfiguration('tailcove', folder?.uri).get<string>('source', '');
    const remembered = this.context.workspaceState.get<string>(this.rememberedKey(folder)) ?? null;

    return resolveSource(setting, remembered, this.sources);
  }

  private chosenSource(): Source | null {
    return this.choice.kind === 'chosen' ? this.choice.source : null;
  }

  private async runChooseSource(): Promise<void> {
    if (this.token === null) {
      await this.offerSignIn();

      return;
    }

    if (this.sources === null) {
      await this.loadSources();
    }

    if (this.sources === null) {
      vscode.window.showWarningMessage("Couldn't load your Tailcove sources. Check your connection and try again.");

      return;
    }

    if (this.sources.length === 0) {
      vscode.window.showInformationMessage('Your Tailcove team has no sources yet. Add one on tailcove.dev first.');

      return;
    }

    const folder = this.currentFolder();
    const setting = vscode.workspace.getConfiguration('tailcove', folder?.uri).get<string>('source', '').trim();
    const current = this.chosenSource()?.id;
    const picked = await vscode.window.showQuickPick(
      this.sources.map((source) => ({
        label: source.name,
        description: source.id === current ? `${source.id} · current` : source.id,
        detail: source.platform ?? undefined,
        source,
      })),
      {
        title: 'Choose a Tailcove source',
        placeHolder: folder !== undefined ? `Errors to show for ${folder.name}` : 'Errors to show in this window',
        matchOnDescription: true,
      },
    );

    if (picked === undefined) {
      return;
    }

    await this.context.workspaceState.update(this.rememberedKey(folder), picked.source.id);

    if (setting !== '') {
      vscode.window.showInformationMessage(
        `Saved ${picked.source.name} for this folder, but the "tailcove.source" setting (${setting}) still wins. Clear it to use your choice.`,
      );
    }

    this.notices.reset();
    await this.refreshNow();
  }

  // ---- refreshing ------------------------------------------------------------------------------------------------

  private async runRefresh(): Promise<void> {
    if (this.token === null) {
      await this.offerSignIn();

      return;
    }

    this.notices.reset();

    if (this.sources === null) {
      await this.loadSources();
    }

    await this.refreshNow();
  }

  private fetchHotspots(sourceId: string, days: number): ReturnType<TailcoveApi['codeHotspots']> {
    if (this.token === null) {
      return Promise.reject(new ApiError('unauthorized', 'Not signed in.', 401));
    }

    return this.api.codeHotspots(this.token, sourceId, days);
  }

  /** Fetches the current source's hotspots now, then sets the timer for the next time. */
  private async refreshNow(): Promise<void> {
    clearTimeout(this.timer);

    if (this.token === null || this.disposed) {
      this.renderAll();

      return;
    }

    if (this.sources === null) {
      await this.loadSources();
    }

    this.choice = this.resolveChoice();
    this.announceChoiceProblems();
    const source = this.chosenSource();

    if (source === null) {
      this.renderAll();

      if (this.sources === null) {
        this.schedule({ kind: 'offline', message: 'sources not loaded' });
      }

      return;
    }

    this.renderAll();
    const outcome = await this.cache.refresh(source.id, this.settings.days);
    await this.handleOutcome(outcome, source);
    this.renderAll();
    this.schedule(outcome);
  }

  private schedule(outcome: RefreshOutcome): void {
    clearTimeout(this.timer);
    const delay = nextRefreshDelay(outcome, this.settings.refreshMinutes, this.cache.consecutiveFailures);

    if (delay !== null && !this.disposed && this.token !== null) {
      this.timer = setTimeout(() => void this.refreshNow(), delay);
    }
  }

  private async handleOutcome(outcome: RefreshOutcome, source: Source): Promise<void> {
    switch (outcome.kind) {
      case 'ok':
        this.notices.reset();
        break;
      case 'unauthorized':
        await this.handleSignedOut();
        break;
      case 'forbidden':
        if (this.notices.shouldShow('forbidden')) {
          vscode.window.showWarningMessage(
            `Tailcove: ${outcome.message} The token needs the issues:read ability. Sign out and sign in again to get a new one.`,
          );
        }
        break;
      case 'notFound': {
        if (this.notices.shouldShow(`notFound:${source.id}`)) {
          const choose = 'Choose source';
          void vscode.window
            .showWarningMessage(`Tailcove: the source ${source.name} is gone or you can't see it any more.`, choose)
            .then((answer) => (answer === choose ? vscode.commands.executeCommand('tailcove.chooseSource') : undefined));
        }

        await this.context.workspaceState.update(this.rememberedKey(this.currentFolder()), undefined);
        this.sources = this.sources?.filter((candidate) => candidate.id !== source.id) ?? null;
        break;
      }
      default:
        // Offline or rate limited: keep the last counts, try again later, say nothing.
        break;
    }
  }

  private announceChoiceProblems(): void {
    if (this.choice.kind === 'settingNotFound' && this.notices.shouldShow(`setting:${this.choice.setting}`)) {
      vscode.window.showWarningMessage(
        `Tailcove: no source called "${truncate(this.choice.setting, 60)}" is visible to you. Check the "tailcove.source" setting.`,
      );
    }
  }

  private async offerSignIn(): Promise<void> {
    const signIn = 'Sign in';

    if ((await vscode.window.showInformationMessage('Sign in to Tailcove first.', signIn)) === signIn) {
      await vscode.commands.executeCommand('tailcove.signIn');
    }
  }

  // ---- editor events ---------------------------------------------------------------------------------------------

  private onEditorFocus(): void {
    if (this.token === null || this.sources === null) {
      this.scheduleRender();

      return;
    }

    // Switching files only reads the cache; a different folder with a different source is the one case that fetches.
    const before = this.chosenSource()?.id;
    this.choice = this.resolveChoice();
    const after = this.chosenSource()?.id;

    if (after !== undefined && after !== before && this.cache.get(after, this.settings.days) === null) {
      void this.refreshNow();
    } else {
      this.scheduleRender();
    }
  }

  private onDocumentChange(event: vscode.TextDocumentChangeEvent): void {
    if (event.contentChanges.length === 0) {
      return;
    }

    const key = event.document.uri.toString();
    let tracker = this.trackers.get(key);

    if (tracker === undefined) {
      tracker = new LineTracker();
      this.trackers.set(key, tracker);
    }

    tracker.apply(
      event.contentChanges.map((change) => ({
        startLine: change.range.start.line,
        startCharacter: change.range.start.character,
        endLine: change.range.end.line,
        endCharacter: change.range.end.character,
        insertedLineBreaks: (change.text.match(/\r\n|\r|\n/g) ?? []).length,
      })),
    );

    if (vscode.window.visibleTextEditors.some((editor) => editor.document === event.document)) {
      this.scheduleRender();
    }
  }

  private onConfigurationChange(event: vscode.ConfigurationChangeEvent): void {
    if (!event.affectsConfiguration('tailcove')) {
      return;
    }

    const before = this.settings;
    this.settings = this.readSettings();

    if (before.apiUrl !== this.settings.apiUrl) {
      // A different server: a different token, if any.
      this.api = this.makeApi();
      void this.start();

      return;
    }

    if (before.days !== this.settings.days || before.refreshMinutes !== this.settings.refreshMinutes || event.affectsConfiguration('tailcove.source')) {
      this.notices.reset();
      void this.refreshNow();

      return;
    }

    this.renderAll();
  }

  // ---- drawing ---------------------------------------------------------------------------------------------------

  private scheduleRender(): void {
    clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => this.renderAll(), RENDER_DELAY_MS);
  }

  private currentEntry(): CacheEntry | null {
    const source = this.chosenSource();

    return this.token !== null && source !== null ? this.cache.get(source.id, this.settings.days) : null;
  }

  private renderAll(): void {
    if (this.disposed) {
      return;
    }

    clearTimeout(this.renderTimer);
    const entry = this.currentEntry();

    for (const editor of vscode.window.visibleTextEditors) {
      this.renderEditor(editor, entry);
    }

    this.renderStatus(entry);
  }

  private fileHotspots(document: vscode.TextDocument, entry: CacheEntry): FileHotspots | null {
    if (document.uri.scheme !== 'file' && document.uri.scheme !== 'vscode-remote') {
      return null;
    }

    const root = this.roots.root(document.uri);

    if (root === null) {
      return null;
    }

    const path = repoRelativePath(document.uri.path, [root.path], { caseInsensitive: process.platform === 'win32' || process.platform === 'darwin' });

    return path === null ? null : hotspotsForFile(entry.index, path, this.settings.minOccurrences);
  }

  private renderEditor(editor: vscode.TextEditor, entry: CacheEntry | null): void {
    const file = entry !== null ? this.fileHotspots(editor.document, entry) : null;

    if (entry === null || file === null || file.lined.length === 0) {
      editor.setDecorations(this.decoration, []);

      return;
    }

    const document = editor.document;
    const tracker = this.trackers.get(document.uri.toString());
    const now = Date.now();
    const options: vscode.DecorationOptions[] = [];

    for (const hotspot of file.lined) {
      const deployed = (hotspot.line ?? 1) - 1;
      const line = tracker !== undefined ? tracker.map(deployed) : deployed;

      if (line === null || line < 0 || line >= document.lineCount) {
        continue;
      }

      const hover = new vscode.MarkdownString(
        hoverMarkdown(hotspot, { days: entry.result.days, now, openLink: openIssueCommandUri, edited: tracker?.edited ?? false }),
        true,
      );
      hover.isTrusted = { enabledCommands: ['tailcove.openIssue'] };
      hover.supportHtml = false;

      const option: vscode.DecorationOptions = { range: document.lineAt(line).range, hoverMessage: hover };

      if (this.settings.showInlineText) {
        option.renderOptions = { after: { contentText: inlineText(hotspot, entry.result.days) } };
      }

      options.push(option);
    }

    editor.setDecorations(this.decoration, options);
  }

  private renderStatus(entry: CacheEntry | null): void {
    const item = this.statusItem;

    if (this.token === null) {
      item.text = '$(plug) Tailcove';
      item.tooltip = 'Sign in to Tailcove to see production errors next to your code.';
      item.command = 'tailcove.signIn';
      item.show();

      return;
    }

    const choice = this.choice;

    if (choice.kind !== 'chosen') {
      item.text = this.sources === null ? '$(sync~spin) Tailcove' : '$(list-selection) Tailcove';
      item.tooltip =
        this.sources === null
          ? 'Loading your Tailcove sources…'
          : choice.kind === 'none'
            ? 'Your Tailcove team has no sources yet.'
            : choice.kind === 'settingNotFound'
              ? `No source called "${choice.setting}" is visible to you. Check the "tailcove.source" setting.`
              : 'Choose which Tailcove source to show errors from.';
      item.command = 'tailcove.chooseSource';
      item.show();

      return;
    }

    const editor = vscode.window.activeTextEditor;
    const file = entry !== null && editor !== undefined ? this.fileHotspots(editor.document, entry) : null;
    const status = {
      sourceName: choice.source.name,
      days: entry?.result.days ?? this.settings.days,
      file,
      staleReason: this.cache.staleReason,
      fetchedAt: entry?.fetchedAt ?? null,
      now: Date.now(),
    };

    item.text = entry === null && this.cache.staleReason === null ? `$(sync~spin) ${truncate(choice.source.name, 30)}` : statusText(status);
    const tooltip = new vscode.MarkdownString(statusTooltip(status), true);
    tooltip.isTrusted = false;
    item.tooltip = tooltip;
    item.command = file !== null && file.totalOccurrences > 0 ? 'tailcove.showFileHotspots' : 'tailcove.chooseSource';
    item.accessibilityInformation = {
      label: file !== null ? `Tailcove, ${choice.source.name}, ${countLabel(file.totalOccurrences, 'error', 'errors')} in this file` : `Tailcove, ${choice.source.name}`,
    };
    item.show();
  }

  // ---- other commands --------------------------------------------------------------------------------------------

  private async runOpenIssue(arg: unknown): Promise<void> {
    const url = typeof arg === 'string' ? arg : Array.isArray(arg) && typeof arg[0] === 'string' ? arg[0] : null;

    if (url === null || !isTrustedIssueUrl(url, this.settings.apiUrl)) {
      vscode.window.showWarningMessage("Tailcove: that link doesn't point at your Tailcove server, so it wasn't opened.");

      return;
    }

    await vscode.env.openExternal(vscode.Uri.parse(url, true));
  }

  private async runShowFileHotspots(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const entry = this.currentEntry();

    if (this.token === null) {
      await this.offerSignIn();

      return;
    }

    if (editor === undefined || entry === null) {
      vscode.window.showInformationMessage('Tailcove: open a file from your repository first.');

      return;
    }

    const file = this.fileHotspots(editor.document, entry);

    if (file === null || file.lined.length + file.unplaced.length === 0) {
      vscode.window.showInformationMessage(`Tailcove: no errors from this file ${entry.result.days === 7 ? 'this week' : `in the last ${entry.result.days} days`}.`);

      return;
    }

    const tracker = this.trackers.get(editor.document.uri.toString());
    type Item = vscode.QuickPickItem & { line: number | null; url: string | null };
    const items: Item[] = [];

    for (const hotspot of file.lined) {
      const deployed = (hotspot.line ?? 1) - 1;
      const line = tracker !== undefined ? tracker.map(deployed) : deployed;
      items.push({
        label: `$(warning) Line ${(line ?? deployed) + 1}`,
        description: countLabel(hotspot.occurrences, 'error', 'errors'),
        detail: hotspot.issues.map((issue) => truncate(issue.title, 80)).join(' · '),
        line,
        url: null,
      });
    }

    for (const hotspot of file.unplaced) {
      for (const issue of hotspot.issues) {
        items.push({
          label: '$(link-external) No line number',
          description: countLabel(issue.occurrences, 'error', 'errors'),
          detail: truncate(issue.title, 120),
          line: null,
          url: issue.url,
        });
      }
    }

    const picked = await vscode.window.showQuickPick(items, { title: 'Tailcove errors in this file', matchOnDetail: true });

    if (picked === undefined) {
      return;
    }

    if (picked.url !== null) {
      await this.runOpenIssue(picked.url);

      return;
    }

    if (picked.line !== null && picked.line < editor.document.lineCount) {
      const position = new vscode.Position(picked.line, editor.document.lineAt(picked.line).firstNonWhitespaceCharacterIndex);
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      await vscode.window.showTextDocument(editor.document, editor.viewColumn);
    }
  }

  // ---- helpers ---------------------------------------------------------------------------------------------------

  private readSettings(): Settings {
    const config = vscode.workspace.getConfiguration('tailcove');

    return readSettings((key) => config.get(key));
  }

  private makeApi(): TailcoveApi {
    const version = String((this.context.extension.packageJSON as { version?: unknown }).version ?? '0.0.0');

    return new TailcoveApi({
      baseUrl: this.settings.apiUrl,
      userAgent: userAgent(version, process.platform),
      fetch: (url, init) => fetch(url, init),
    });
  }
}
