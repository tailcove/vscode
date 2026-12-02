import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { chatCommands, configSnippet, editorKind, editorLabel, fixPrompt, installLink, mcpUrl, mergeServerConfig } from './assistants';
import { ApiError, TailcoveApi, errorMessage, type IgnoreMode, type IssueDetail, type Source } from './api';
import { HotspotCache, NoticeGate, nextRefreshDelay, type CacheEntry, type RefreshOutcome } from './cache';
import { abortableSleep, describeDeviceFlowEnd, waitForApproval } from './deviceFlow';
import { countLabel, issueClipboardText, issueDocument, markHoverMarkdown, statusText, statusTooltip, truncate, windowLabel, type IssueLinks } from './format';
import { RepositoryRoots } from './git';
import { hotspotsForFile, type FileHotspots } from './hotspots';
import { mapDeployedLines, mapLine, splitLines } from './lineDiff';
import { LineTracker } from './lineTracker';
import { abilitiesKeyFor, commandUri, isPublicId, isSafeRelativePath, isTrustedIssueUrl, secretKeyFor, userAgent } from './links';
import { LiveUpdates } from './live';
import { badgeText, buildMarks, countsByPath, countsBySymbol, markInlineText, pathsLookWrong, problemMessage, symbolLensTitle, type Mark, type PlacedHotspot, type SymbolRange } from './marks';
import { repoRelativePath } from './paths';
import { readSettings, type Settings } from './settings';
import { orderForPicker, resolveSource, type SourceChoice } from './sources';
import { HotspotTree, LineNode, type TreeModel } from './tree';

const SOURCE_KEY = 'tailcove.source';
const COMPARE_KEY = 'tailcove.compareSource';
const RENDER_DELAY_MS = 150;
const DETAIL_TTL_MS = 3 * 60_000;
const HOVER_WAIT_MS = 1500;
const LIVE_MIN_GAP_MS = 20_000;
/** While a WebSocket says when something changes, the timer is only a safety net. */
const LIVE_REFRESH_MS = 15 * 60_000;
const ISSUE_SCHEME = 'tailcove-issue';
const WRITE_ABILITY = 'issues:write';
const HOVER_COMMANDS = [
  'tailcove.openIssue',
  'tailcove.showIssueLogs',
  'tailcove.copyIssueDetails',
  'tailcove.fixWithAi',
  'tailcove.resolveIssue',
  'tailcove.ignoreIssue',
  'tailcove.openFrame',
];

interface Shown {
  source: Source;
  entry: CacheEntry | null;
}

/**
 * Everything that touches VS Code: commands, the status bar, decorations, the sidebar, problems, code lenses, hovers,
 * the timer and the live connection. The logic it calls lives in the other modules and is tested without the editor.
 */
export class Controller implements vscode.Disposable {
  private settings: Settings;
  private api: TailcoveApi;
  private token: string | null = null;
  private abilities: string[] = [];
  private sources: Source[] | null = null;
  private sourcesLoading: Promise<void> | null = null;
  private choice: SourceChoice = { kind: 'needsChoice' };
  private compare: Source | null = null;
  private readonly cache = new HotspotCache((sourceId, days) => this.fetchHotspots(sourceId, days));
  private readonly compareCache = new HotspotCache((sourceId, days) => this.fetchHotspots(sourceId, days));
  private readonly notices = new NoticeGate();
  private readonly pathNoticesShown = new Set<string>();
  private readonly pathHints = new Map<string, string>();
  private readonly roots = new RepositoryRoots();
  private readonly trackers = new Map<string, LineTracker>();
  private readonly deployedText = new Map<string, string | null>();
  private readonly deployedLoading = new Set<string>();
  private readonly diffMaps = new Map<string, { version: number; map: Array<number | null> | null }>();
  private readonly details = new Map<string, { detail: IssueDetail; at: number }>();
  private readonly detailLoading = new Map<string, Promise<IssueDetail | null>>();
  private counts: ReturnType<typeof countsByPath> = { files: new Map(), folders: new Map() };
  private readonly statusItem: vscode.StatusBarItem;
  private readonly decoration: vscode.TextEditorDecorationType;
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly tree = new HotspotTree();
  private readonly lensChanged = new vscode.EventEmitter<void>();
  private readonly decorationsChanged = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  private readonly issueDocChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly live: LiveUpdates;
  private lastLiveRefresh = 0;
  private liveTimer: NodeJS.Timeout | undefined;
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

    this.diagnostics = vscode.languages.createDiagnosticCollection('tailcove');

    this.live = new LiveUpdates({
      config: () => (this.token === null ? Promise.resolve(null) : this.api.realtimeConfig(this.token)),
      auth: (socketId, channel) => (this.token === null ? Promise.reject(new Error('signed out')) : this.api.realtimeAuth(this.token, socketId, channel)),
      version: this.version(),
      onChanged: (sourceId) => this.onLiveChange(sourceId),
      onState: () => {
        this.renderStatus();
        this.reschedule();
      },
    });

    const files: vscode.DocumentSelector = [{ scheme: 'file' }, { scheme: 'vscode-remote' }];

    this.disposables.push(
      this.statusItem,
      this.decoration,
      this.diagnostics,
      this.tree,
      this.lensChanged,
      this.decorationsChanged,
      this.issueDocChanged,
      { dispose: () => this.live.stop() },
      vscode.window.registerTreeDataProvider('tailcove.hotspots', this.tree),
      vscode.window.registerFileDecorationProvider({
        onDidChangeFileDecorations: this.decorationsChanged.event,
        provideFileDecoration: (uri) => this.fileDecoration(uri),
      }),
      vscode.languages.registerHoverProvider(files, { provideHover: (document, position, token) => this.provideHover(document, position, token) }),
      vscode.languages.registerCodeLensProvider(files, {
        onDidChangeCodeLenses: this.lensChanged.event,
        provideCodeLenses: (document, token) => this.provideCodeLenses(document, token),
      }),
      vscode.workspace.registerTextDocumentContentProvider(ISSUE_SCHEME, {
        onDidChange: this.issueDocChanged.event,
        provideTextDocumentContent: (uri) => this.issueDocumentContent(uri),
      }),
      vscode.commands.registerCommand('tailcove.signIn', () => this.runSignIn()),
      vscode.commands.registerCommand('tailcove.allowWrite', () => this.runSignIn('write')),
      vscode.commands.registerCommand('tailcove.signOut', () => this.runSignOut()),
      vscode.commands.registerCommand('tailcove.chooseSource', () => this.runChooseSource()),
      vscode.commands.registerCommand('tailcove.compareSource', () => this.runCompareSource()),
      vscode.commands.registerCommand('tailcove.refresh', () => this.runRefresh()),
      vscode.commands.registerCommand('tailcove.menu', () => this.runMenu()),
      vscode.commands.registerCommand('tailcove.openIssue', (url: unknown) => this.runOpenIssue(url)),
      vscode.commands.registerCommand('tailcove.showFileHotspots', () => this.runShowFileHotspots()),
      vscode.commands.registerCommand('tailcove.showHotspotsInRange', (uri: unknown, start: unknown, end: unknown) => this.runShowHotspotsInRange(uri, start, end)),
      vscode.commands.registerCommand('tailcove.openHotspot', (node: unknown) => this.runOpenHotspot(node)),
      vscode.commands.registerCommand('tailcove.openFrame', (path: unknown, line: unknown) => this.runOpenFrame(path, line)),
      vscode.commands.registerCommand('tailcove.openCodeLinks', () => this.runOpenCodeLinks()),
      vscode.commands.registerCommand('tailcove.showIssueLogs', (sourceId: unknown, issueId: unknown) => this.runShowIssueLogs(sourceId, issueId)),
      vscode.commands.registerCommand('tailcove.copyIssueDetails', (sourceId: unknown, issueId: unknown) => this.runCopyIssueDetails(sourceId, issueId)),
      vscode.commands.registerCommand('tailcove.fixWithAi', (sourceId: unknown, issueId: unknown) => this.runFixWithAi(sourceId, issueId)),
      vscode.commands.registerCommand('tailcove.connectAssistant', () => this.runConnectAssistant()),
      vscode.commands.registerCommand('tailcove.resolveIssue', (sourceId: unknown, issueId: unknown) => this.runChangeIssue('resolve', sourceId, issueId)),
      vscode.commands.registerCommand('tailcove.ignoreIssue', (sourceId: unknown, issueId: unknown) => this.runChangeIssue('ignore', sourceId, issueId)),
      vscode.window.onDidChangeActiveTextEditor(() => this.onEditorFocus()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.scheduleRender()),
      vscode.workspace.onDidChangeTextDocument((event) => this.onDocumentChange(event)),
      vscode.workspace.onDidOpenTextDocument(() => this.scheduleRender()),
      vscode.workspace.onDidCloseTextDocument((document) => this.onDocumentClose(document)),
      vscode.workspace.onDidChangeConfiguration((event) => this.onConfigurationChange(event)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.onEditorFocus()),
      context.secrets.onDidChange((event) => this.onSecretChange(event.key)),
    );
  }

  async start(): Promise<void> {
    this.token = (await this.context.secrets.get(secretKeyFor(this.settings.apiUrl))) ?? null;
    this.abilities = this.context.globalState.get<string[]>(abilitiesKeyFor(this.settings.apiUrl)) ?? [];
    await this.afterTokenChange();
  }

  dispose(): void {
    this.disposed = true;
    this.signIn?.abort();
    clearTimeout(this.timer);
    clearTimeout(this.renderTimer);
    clearTimeout(this.liveTimer);
    vscode.Disposable.from(...this.disposables).dispose();
  }

  // ---- signing in and out ----------------------------------------------------------------------------------------

  private get canWrite(): boolean {
    return this.abilities.includes(WRITE_ABILITY);
  }

  private async runSignIn(access?: 'write'): Promise<void> {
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
            code = await this.api.startDeviceLogin(os.hostname(), abort.signal, access);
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
          await this.context.globalState.update(abilitiesKeyFor(this.settings.apiUrl), result.account.abilities);

          this.token = result.account.token;
          this.abilities = result.account.abilities;
          const who = result.account.user !== null ? ` as ${result.account.user.name}` : '';
          const team = result.account.team !== null ? ` (${result.account.team.name})` : '';

          if (access === 'write' && !this.canWrite) {
            vscode.window.showWarningMessage(
              `Signed in to Tailcove${who}${team}, but your role can't change issues, so this token only reads. Ask an owner or admin for a role that can.`,
            );
          } else if (access === 'write') {
            vscode.window.showInformationMessage(`Signed in to Tailcove${who}${team}. You can now resolve and ignore issues from the editor.`);
          } else {
            vscode.window.showInformationMessage(`Signed in to Tailcove${who}${team}.`);
          }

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
    this.abilities = [];
    await this.context.secrets.delete(secretKeyFor(this.settings.apiUrl));
    await this.context.globalState.update(abilitiesKeyFor(this.settings.apiUrl), undefined);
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
      this.abilities = token === null ? [] : (this.context.globalState.get<string[]>(abilitiesKeyFor(this.settings.apiUrl)) ?? []);
      await this.afterTokenChange();
    }
  }

  private async afterTokenChange(): Promise<void> {
    clearTimeout(this.timer);
    this.live.stop();
    this.live.reset();
    this.cache.clear();
    this.compareCache.clear();
    this.details.clear();
    this.notices.reset();
    this.pathHints.clear();
    this.sources = null;
    this.sourcesLoading = null;
    await vscode.commands.executeCommand('setContext', 'tailcove.signedIn', this.token !== null);
    await vscode.commands.executeCommand('setContext', 'tailcove.canWrite', this.token !== null && this.canWrite);

    if (this.token === null) {
      this.choice = { kind: 'needsChoice' };
      this.compare = null;
      this.dataChanged();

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

  private rememberedKey(folder: vscode.WorkspaceFolder | undefined, key = SOURCE_KEY): string {
    return `${key}:${folder?.uri.toString() ?? ''}`;
  }

  private folderRemotes(folder: vscode.WorkspaceFolder | undefined): string[] {
    const active = vscode.window.activeTextEditor?.document.uri;

    return this.roots.remotes(active !== undefined && active.scheme === 'file' ? active : folder?.uri);
  }

  private resolveChoice(): SourceChoice {
    if (this.sources === null) {
      return { kind: 'needsChoice' };
    }

    const folder = this.currentFolder();
    const setting = vscode.workspace.getConfiguration('tailcove', folder?.uri).get<string>('source', '');
    const remembered = this.context.workspaceState.get<string>(this.rememberedKey(folder)) ?? null;

    return resolveSource(setting, remembered, this.sources, this.folderRemotes(folder));
  }

  private resolveCompare(): Source | null {
    const primary = this.chosenSource();
    const id = this.context.workspaceState.get<string>(this.rememberedKey(this.currentFolder(), COMPARE_KEY)) ?? null;

    if (primary === null || id === null || id === primary.id) {
      return null;
    }

    return this.sources?.find((source) => source.id === id) ?? null;
  }

  private chosenSource(): Source | null {
    return this.choice.kind === 'chosen' ? this.choice.source : null;
  }

  private async ensureSources(): Promise<Source[] | null> {
    if (this.token === null) {
      await this.offerSignIn();

      return null;
    }

    if (this.sources === null) {
      await this.loadSources();
    }

    if (this.sources === null) {
      vscode.window.showWarningMessage("Couldn't load your Tailcove sources. Check your connection and try again.");

      return null;
    }

    if (this.sources.length === 0) {
      vscode.window.showInformationMessage('Your Tailcove team has no sources yet. Add one on tailcove.dev first.');

      return null;
    }

    return this.sources;
  }

  private sourceItems(sources: readonly Source[], current: string | undefined, folder: vscode.WorkspaceFolder | undefined) {
    return orderForPicker(sources, this.folderRemotes(folder)).map(({ source, matchesRepository }) => ({
      label: source.name,
      description: [source.id, source.id === current ? 'current' : null, matchesRepository ? 'matches this repository' : null].filter((part) => part !== null).join(' · '),
      detail: [source.platform, source.environment].filter((part): part is string => part !== null && part !== '').join(' · ') || undefined,
      source: source as Source | null,
    }));
  }

  private async runChooseSource(): Promise<void> {
    const sources = await this.ensureSources();

    if (sources === null) {
      return;
    }

    const folder = this.currentFolder();
    const setting = vscode.workspace.getConfiguration('tailcove', folder?.uri).get<string>('source', '').trim();
    const picked = await vscode.window.showQuickPick(this.sourceItems(sources, this.chosenSource()?.id, folder), {
      title: 'Choose a Tailcove source',
      placeHolder: folder !== undefined ? `Errors to show for ${folder.name}` : 'Errors to show in this window',
      matchOnDescription: true,
    });

    if (picked === undefined || picked.source === null) {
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

  private async runCompareSource(): Promise<void> {
    const sources = await this.ensureSources();
    const primary = this.chosenSource();

    if (sources === null) {
      return;
    }

    if (primary === null) {
      vscode.window.showInformationMessage('Choose the Tailcove source to show first, then a second one to compare it with.');
      await this.runChooseSource();

      return;
    }

    const folder = this.currentFolder();
    const others = sources.filter((source) => source.id !== primary.id);

    if (others.length === 0) {
      vscode.window.showInformationMessage('Your team has only one source, so there is nothing to compare it with.');

      return;
    }

    const none = { label: '$(close) None', description: 'Show one source only', detail: undefined, source: null as Source | null };
    const picked = await vscode.window.showQuickPick([none, ...this.sourceItems(others, this.compare?.id, folder)], {
      title: `Compare ${primary.name} with`,
      placeHolder: 'Both sources show side by side, for example production and staging',
      matchOnDescription: true,
    });

    if (picked === undefined) {
      return;
    }

    await this.context.workspaceState.update(this.rememberedKey(folder, COMPARE_KEY), picked.source?.id);
    await this.refreshNow();
  }

  // ---- refreshing ------------------------------------------------------------------------------------------------

  private async runRefresh(): Promise<void> {
    if (this.token === null) {
      await this.offerSignIn();

      return;
    }

    this.notices.reset();
    this.details.clear();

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

  /** Fetches the current source's hotspots (and the compared one's) now, then sets the timer for the next time. */
  private async refreshNow(): Promise<void> {
    clearTimeout(this.timer);

    if (this.token === null || this.disposed) {
      this.dataChanged();

      return;
    }

    if (this.sources === null) {
      await this.loadSources();
    }

    this.choice = this.resolveChoice();
    this.compare = this.resolveCompare();
    this.announceChoiceProblems();
    const source = this.chosenSource();
    const compare = this.compare;
    await vscode.commands.executeCommand('setContext', 'tailcove.hasSource', source !== null);

    if (source === null) {
      this.live.setSources([]);
      this.dataChanged();

      if (this.sources === null) {
        this.schedule({ kind: 'offline', message: 'sources not loaded' });
      }

      return;
    }

    this.startLive([source.id, ...(compare !== null ? [compare.id] : [])]);
    this.renderAll();
    const [outcome, compareOutcome] = await Promise.all([
      this.cache.refresh(source.id, this.settings.days),
      compare !== null ? this.compareCache.refresh(compare.id, this.settings.days) : Promise.resolve(null),
    ]);
    await this.handleOutcome(outcome, source, SOURCE_KEY);

    if (compare !== null && compareOutcome !== null && compareOutcome.kind === 'notFound') {
      await this.handleOutcome(compareOutcome, compare, COMPARE_KEY);
    }

    this.dataChanged();
    this.schedule(outcome);
    void this.checkPaths();
  }

  private schedule(outcome: RefreshOutcome): void {
    clearTimeout(this.timer);
    let delay = nextRefreshDelay(outcome, this.settings.refreshMinutes, this.cache.consecutiveFailures);

    if (delay !== null && outcome.kind === 'ok' && this.live.connected) {
      delay = Math.max(delay, LIVE_REFRESH_MS);
    }

    if (delay !== null && !this.disposed && this.token !== null) {
      this.timer = setTimeout(() => void this.refreshNow(), delay);
    }
  }

  /** The live connection came up or went down: the timer's length depends on it. */
  private reschedule(): void {
    if (this.token !== null && this.chosenSource() !== null && this.cache.staleReason === null) {
      this.schedule({ kind: 'ok' });
    }
  }

  private startLive(sourceIds: string[]): void {
    if (!this.settings.liveUpdates || !this.live.available) {
      this.live.stop();

      return;
    }

    this.live.setSources(sourceIds);
    this.live.start();
  }

  /** The server says a source's issues changed: fetch again, at most once every 20 seconds. */
  private onLiveChange(sourceId: string): void {
    if (sourceId !== this.chosenSource()?.id && sourceId !== this.compare?.id) {
      return;
    }

    if (this.liveTimer !== undefined) {
      return;
    }

    const wait = Math.max(0, this.lastLiveRefresh + LIVE_MIN_GAP_MS - Date.now());
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      this.lastLiveRefresh = Date.now();
      this.details.clear();
      void this.refreshNow();
    }, wait);
  }

  private async handleOutcome(outcome: RefreshOutcome, source: Source, memoryKey: string): Promise<void> {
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

        await this.context.workspaceState.update(this.rememberedKey(this.currentFolder(), memoryKey), undefined);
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

  // ---- paths that don't match -----------------------------------------------------------------------------------

  /** Finds a repository-relative path under the open folders. */
  private async resolvePath(path: string): Promise<vscode.Uri | null> {
    if (!isSafeRelativePath(path)) {
      return null;
    }

    for (const root of this.roots.allRoots()) {
      const uri = vscode.Uri.joinPath(root, ...path.split('/'));

      try {
        const stat = await vscode.workspace.fs.stat(uri);

        if ((stat.type & vscode.FileType.File) !== 0) {
          return uri;
        }
      } catch {
        // Not under this root.
      }
    }

    return null;
  }

  /**
   * After a refresh: do the source's paths exist in the open folders? When none of the busiest do (or the server
   * could place nothing), the marks stay empty, so say so once and point at the Code links card.
   */
  private async checkPaths(): Promise<void> {
    const source = this.chosenSource();
    const entry = this.currentEntry();

    if (source === null || entry === null || (vscode.workspace.workspaceFolders ?? []).length === 0) {
      return;
    }

    const paths = [...new Set(entry.result.hotspots.map((hotspot) => hotspot.path))].slice(0, 8);
    let found = 0;

    for (const path of paths) {
      if ((await this.resolvePath(path)) !== null) {
        found++;
        break;
      }
    }

    const wrong = pathsLookWrong({
      placed: entry.result.hotspots.length,
      checked: paths.length,
      found,
      unmatched: entry.result.unmatched.count,
      example: null,
    });
    const example = entry.result.unmatched.examples[0] ?? paths[0] ?? '';

    if (!wrong) {
      if (this.pathHints.delete(source.id)) {
        this.dataChanged();
      }

      return;
    }

    this.pathHints.set(source.id, example);
    this.dataChanged();

    if (this.pathNoticesShown.has(source.id)) {
      return;
    }

    this.pathNoticesShown.add(source.id);
    const open = 'Open Code links';
    const buttons = this.codeLinksUrl() !== null ? [open] : [];
    const answer = await vscode.window.showWarningMessage(
      `Tailcove has errors for ${source.name} but their paths don't match this folder${example !== '' ? `, e.g. ${truncate(example, 80)}` : ''}. Add the part before your repository's path as a prefix on the source's Code links card.`,
      ...buttons,
    );

    if (answer === open) {
      await this.runOpenCodeLinks();
    }
  }

  private codeLinksUrl(): string | null {
    const url = this.currentEntry()?.result.codeLinksUrl ?? null;

    return url !== null && isTrustedIssueUrl(url, this.settings.apiUrl) ? url : null;
  }

  private async runOpenCodeLinks(): Promise<void> {
    const url = this.codeLinksUrl();

    if (url === null) {
      vscode.window.showInformationMessage("Open the source's settings on Tailcove and find the Code links card to add a path prefix.");

      return;
    }

    await vscode.env.openExternal(vscode.Uri.parse(url, true));
  }

  // ---- editor events ---------------------------------------------------------------------------------------------

  private onEditorFocus(): void {
    if (this.token === null || this.sources === null) {
      this.scheduleRender();

      return;
    }

    // Switching files only reads the cache; a different folder with a different source is the one case that fetches.
    const before = this.chosenSource()?.id;
    const compareBefore = this.compare?.id;
    this.choice = this.resolveChoice();
    this.compare = this.resolveCompare();
    const after = this.chosenSource()?.id;

    if ((after !== undefined && after !== before && this.cache.get(after, this.settings.days) === null) || this.compare?.id !== compareBefore) {
      void this.refreshNow();
    } else {
      this.scheduleRender();
    }
  }

  private onDocumentChange(event: vscode.TextDocumentChangeEvent): void {
    if (event.contentChanges.length === 0 || event.document.uri.scheme === ISSUE_SCHEME) {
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

    this.scheduleRender();
  }

  private onDocumentClose(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    this.trackers.delete(key);
    this.diagnostics.delete(document.uri);

    for (const cacheKey of [...this.diffMaps.keys(), ...this.deployedText.keys()]) {
      if (cacheKey.startsWith(key + '|')) {
        this.diffMaps.delete(cacheKey);
        this.deployedText.delete(cacheKey);
      }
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

    if (before.liveUpdates !== this.settings.liveUpdates && !this.settings.liveUpdates) {
      this.live.stop();
    }

    if (
      before.days !== this.settings.days ||
      before.refreshMinutes !== this.settings.refreshMinutes ||
      before.liveUpdates !== this.settings.liveUpdates ||
      event.affectsConfiguration('tailcove.source')
    ) {
      this.notices.reset();
      void this.refreshNow();

      return;
    }

    this.dataChanged();
  }

  // ---- marks -----------------------------------------------------------------------------------------------------

  private currentEntry(): CacheEntry | null {
    const source = this.chosenSource();

    return this.token !== null && source !== null ? this.cache.get(source.id, this.settings.days) : null;
  }

  /** The sources on screen, primary first, with their cached hotspots. */
  private shown(): Shown[] {
    const source = this.chosenSource();

    if (this.token === null || source === null) {
      return [];
    }

    const shown: Shown[] = [{ source, entry: this.cache.get(source.id, this.settings.days) }];

    if (this.compare !== null) {
      shown.push({ source: this.compare, entry: this.compareCache.get(this.compare.id, this.settings.days) });
    }

    return shown;
  }

  private repoPath(document: vscode.TextDocument): string | null {
    if (document.uri.scheme !== 'file' && document.uri.scheme !== 'vscode-remote') {
      return null;
    }

    const root = this.roots.root(document.uri);

    return root === null ? null : repoRelativePath(document.uri.path, [root.path], { caseInsensitive: process.platform === 'win32' || process.platform === 'darwin' });
  }

  private fileHotspots(document: vscode.TextDocument, entry: CacheEntry): FileHotspots | null {
    const path = this.repoPath(document);

    return path === null ? null : hotspotsForFile(entry.index, path, this.settings.minOccurrences);
  }

  /**
   * Where a deployed line is in the document now, through a diff against the deployed commit when git has it, else
   * through the edits made since the file was opened. While git is still reading the deployed text the edits are used,
   * and the marks are drawn again once it's there.
   */
  private placeLine(document: vscode.TextDocument, commit: string | null, deployed: number): { line: number | null; by: 'commit' | 'edits' | 'none' } {
    if (commit !== null) {
      const key = `${document.uri.toString()}|${commit}`;
      const text = this.deployedText.get(key);

      if (text === undefined) {
        this.loadDeployedText(document, commit, key);
      } else if (text !== null) {
        let cached = this.diffMaps.get(key);

        if (cached === undefined || cached.version !== document.version) {
          cached = { version: document.version, map: mapDeployedLines(splitLines(text), splitLines(document.getText())) };
          this.diffMaps.set(key, cached);
        }

        if (cached.map !== null) {
          return { line: mapLine(cached.map, deployed), by: 'commit' };
        }
      }
    }

    const tracker = this.trackers.get(document.uri.toString());

    return tracker !== undefined && tracker.edited ? { line: tracker.map(deployed), by: 'edits' } : { line: deployed, by: 'none' };
  }

  private loadDeployedText(document: vscode.TextDocument, commit: string, key: string): void {
    if (this.deployedLoading.has(key)) {
      return;
    }

    this.deployedLoading.add(key);
    void this.roots.fileAt(document.uri, commit).then((text) => {
      this.deployedLoading.delete(key);
      this.deployedText.set(key, text);

      if (text !== null) {
        this.scheduleRender();
      }
    });
  }

  private marksFor(document: vscode.TextDocument): Mark[] {
    const shown = this.shown();
    const primary = shown[0];

    if (primary === undefined) {
      return [];
    }

    const placed: PlacedHotspot[] = [];

    for (const { source, entry } of shown) {
      const file = entry !== null ? this.fileHotspots(document, entry) : null;

      for (const hotspot of file?.lined ?? []) {
        const deployedLine = (hotspot.line ?? 1) - 1;
        const where = this.placeLine(document, hotspot.commit, deployedLine);
        placed.push({ sourceId: source.id, sourceName: source.name, hotspot, deployedLine, mappedBy: where.by, currentLine: where.line });
      }
    }

    return buildMarks(placed, primary.source.id, document.lineCount);
  }

  // ---- drawing ---------------------------------------------------------------------------------------------------

  private scheduleRender(): void {
    clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => this.renderAll(), RENDER_DELAY_MS);
  }

  /** New counts, another source or a changed setting: everything that shows counts is redrawn. */
  private dataChanged(): void {
    const entry = this.currentEntry();
    this.counts = entry !== null ? countsByPath(entry.result.hotspots, this.settings.minOccurrences) : { files: new Map(), folders: new Map() };
    void vscode.commands.executeCommand('setContext', 'tailcove.hasErrors', entry !== null && entry.result.hotspots.length > 0);
    void vscode.commands.executeCommand('setContext', 'tailcove.pathMismatch', this.pathHint() !== null);
    this.tree.update(this.treeModel());
    this.decorationsChanged.fire(undefined);
    this.lensChanged.fire();
    this.renderAll();
  }

  private pathHint(): string | null {
    const source = this.chosenSource();

    return source === null ? null : (this.pathHints.get(source.id) ?? null);
  }

  private treeModel(): TreeModel | null {
    const shown = this.shown();

    if (shown.length === 0) {
      return null;
    }

    return {
      sources: shown.map(({ source, entry }) => ({ id: source.id, name: source.name, hotspots: entry?.result.hotspots ?? [], days: entry?.result.days ?? this.settings.days })),
      minOccurrences: this.settings.minOccurrences,
      pathHint: this.pathHint(),
      resolve: (path) => this.resolvePath(path),
    };
  }

  private renderAll(): void {
    if (this.disposed) {
      return;
    }

    clearTimeout(this.renderTimer);

    for (const editor of vscode.window.visibleTextEditors) {
      this.renderEditor(editor);
    }

    this.renderProblems();
    this.renderStatus();
  }

  private renderEditor(editor: vscode.TextEditor): void {
    const marks = this.marksFor(editor.document);
    const days = this.currentEntry()?.result.days ?? this.settings.days;
    const options: vscode.DecorationOptions[] = marks.map((mark) => {
      const option: vscode.DecorationOptions = { range: editor.document.lineAt(mark.line).range };

      if (this.settings.showInlineText) {
        option.renderOptions = { after: { contentText: markInlineText(mark, days) } };
      }

      return option;
    });

    editor.setDecorations(this.decoration, options);
  }

  private renderProblems(): void {
    if (!this.settings.showProblems || this.token === null) {
      this.diagnostics.clear();

      return;
    }

    const days = this.currentEntry()?.result.days ?? this.settings.days;

    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme !== 'file' && document.uri.scheme !== 'vscode-remote') {
        continue;
      }

      const diagnostics: vscode.Diagnostic[] = [];

      for (const mark of this.marksFor(document)) {
        const line = document.lineAt(mark.line);
        const range = new vscode.Range(mark.line, line.firstNonWhitespaceCharacterIndex, mark.line, line.range.end.character);

        for (const entry of mark.entries) {
          const diagnostic = new vscode.Diagnostic(range, problemMessage(entry, days), vscode.DiagnosticSeverity.Warning);
          diagnostic.source = 'Tailcove';
          const top = entry.hotspot.issues[0];

          if (top !== undefined && isTrustedIssueUrl(top.url, this.settings.apiUrl)) {
            diagnostic.code = { value: top.id, target: vscode.Uri.parse(top.url, true) };
          }

          diagnostics.push(diagnostic);
        }
      }

      this.diagnostics.set(document.uri, diagnostics);
    }
  }

  private renderStatus(): void {
    const item = this.statusItem;
    item.command = 'tailcove.menu';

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

    const entry = this.currentEntry();
    const editor = vscode.window.activeTextEditor;
    const file = entry !== null && editor !== undefined ? this.fileHotspots(editor.document, entry) : null;
    const compareEntry = this.compare !== null ? this.compareCache.get(this.compare.id, this.settings.days) : null;
    const status = {
      sourceName: choice.source.name,
      days: entry?.result.days ?? this.settings.days,
      file,
      staleReason: this.cache.staleReason,
      fetchedAt: entry?.fetchedAt ?? null,
      now: Date.now(),
      pathHint: this.pathHint(),
      compare: this.compare !== null ? { sourceName: this.compare.name, file: compareEntry !== null && editor !== undefined ? this.fileHotspots(editor.document, compareEntry) : null } : null,
      live: this.live.connected,
    };

    item.text = entry === null && this.cache.staleReason === null ? `$(sync~spin) ${truncate(choice.source.name, 30)}` : statusText(status);
    const tooltip = new vscode.MarkdownString(statusTooltip(status), true);
    tooltip.isTrusted = false;
    item.tooltip = tooltip;
    item.accessibilityInformation = {
      label: file !== null ? `Tailcove, ${choice.source.name}, ${countLabel(file.totalOccurrences, 'error', 'errors')} in this file` : `Tailcove, ${choice.source.name}`,
    };
    item.show();
  }

  // ---- explorer badges, code lenses, hovers -----------------------------------------------------------------------

  private fileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (this.counts.files.size === 0 || (uri.scheme !== 'file' && uri.scheme !== 'vscode-remote')) {
      return undefined;
    }

    const root = this.roots.root(uri);
    const path = root === null ? null : repoRelativePath(uri.path, [root.path], { caseInsensitive: process.platform === 'win32' || process.platform === 'darwin' });

    if (path === null) {
      return undefined;
    }

    const count = this.counts.files.get(path) ?? this.counts.folders.get(path);

    if (count === undefined || count <= 0) {
      return undefined;
    }

    const days = this.currentEntry()?.result.days ?? this.settings.days;

    return new vscode.FileDecoration(badgeText(count), `${countLabel(count, 'error', 'errors')} ${windowLabel(days)} (Tailcove)`, new vscode.ThemeColor('tailcove.explorerForeground'));
  }

  private async provideCodeLenses(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    if (!this.settings.showCodeLens) {
      return [];
    }

    const marks = this.marksFor(document);

    if (marks.length === 0) {
      return [];
    }

    let symbols: Array<vscode.DocumentSymbol | vscode.SymbolInformation> | undefined;

    try {
      symbols = await vscode.commands.executeCommand<Array<vscode.DocumentSymbol | vscode.SymbolInformation>>('vscode.executeDocumentSymbolProvider', document.uri);
    } catch {
      return [];
    }

    if (token.isCancellationRequested || symbols === undefined) {
      return [];
    }

    const days = this.currentEntry()?.result.days ?? this.settings.days;

    return countsBySymbol(functionRanges(symbols), marks).map((count) => {
      const range = new vscode.Range(count.symbol.startLine, 0, count.symbol.startLine, 0);

      return new vscode.CodeLens(range, {
        title: symbolLensTitle(count, days),
        command: 'tailcove.showHotspotsInRange',
        arguments: [document.uri.toString(), count.symbol.startLine, count.symbol.endLine],
      });
    });
  }

  private hoverLinks(): IssueLinks {
    const pair = (command: string) => (sourceId: string, issueId: string) => commandUri(command, [sourceId, issueId]);

    return {
      open: (url) => commandUri('tailcove.openIssue', [url]),
      logs: pair('tailcove.showIssueLogs'),
      copy: pair('tailcove.copyIssueDetails'),
      fix: pair('tailcove.fixWithAi'),
      resolve: this.canWrite ? pair('tailcove.resolveIssue') : null,
      ignore: this.canWrite ? pair('tailcove.ignoreIssue') : null,
      frame: (path, line) => (isSafeRelativePath(path) ? commandUri('tailcove.openFrame', [path, line]) : null),
    };
  }

  private async provideHover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
    const mark = this.marksFor(document).find((candidate) => candidate.line === position.line);

    if (mark === undefined) {
      return undefined;
    }

    const top = [...mark.entries].sort((a, b) => b.hotspot.occurrences - a.hotspot.occurrences)[0];
    const issue = top?.hotspot.issues[0];
    let detail: IssueDetail | null = null;

    if (top !== undefined && issue !== undefined) {
      detail = await Promise.race([this.issueDetail(top.sourceId, issue.id), new Promise<null>((resolve) => setTimeout(() => resolve(null), HOVER_WAIT_MS))]);
    }

    if (token.isCancellationRequested) {
      return undefined;
    }

    const days = this.currentEntry()?.result.days ?? this.settings.days;
    const markdown = new vscode.MarkdownString(markHoverMarkdown(mark, { days, now: Date.now(), links: this.hoverLinks(), detail }), true);
    markdown.isTrusted = { enabledCommands: HOVER_COMMANDS };
    markdown.supportHtml = false;

    return new vscode.Hover(markdown, document.lineAt(mark.line).range);
  }

  // ---- issue details ---------------------------------------------------------------------------------------------

  private isShownSource(sourceId: unknown): sourceId is string {
    return isPublicId(sourceId, 'src') && (sourceId === this.chosenSource()?.id || sourceId === this.compare?.id);
  }

  private sourceName(sourceId: string): string {
    return this.sources?.find((source) => source.id === sourceId)?.name ?? sourceId;
  }

  /** An issue's details, cached for a few minutes; null when they can't be fetched. */
  private issueDetail(sourceId: string, issueId: string, fresh = false): Promise<IssueDetail | null> {
    const key = `${sourceId}/${issueId}`;
    const cached = this.details.get(key);

    if (!fresh && cached !== undefined && Date.now() - cached.at < DETAIL_TTL_MS) {
      return Promise.resolve(cached.detail);
    }

    const loading = this.detailLoading.get(key);

    if (loading !== undefined) {
      return loading;
    }

    const token = this.token;

    if (token === null) {
      return Promise.resolve(null);
    }

    const promise = this.api
      .issueDetail(token, sourceId, issueId)
      .then((detail) => {
        this.details.set(key, { detail, at: Date.now() });

        return detail;
      })
      .catch(() => null)
      .finally(() => this.detailLoading.delete(key));
    this.detailLoading.set(key, promise);

    return promise;
  }

  private issueUri(sourceId: string, issueId: string): vscode.Uri {
    return vscode.Uri.from({ scheme: ISSUE_SCHEME, path: `/${sourceId}/${issueId}.md` });
  }

  private async issueDocumentContent(uri: vscode.Uri): Promise<string> {
    const [, sourceId, file] = uri.path.split('/');
    const issueId = file?.replace(/\.md$/, '');

    if (!this.isShownSource(sourceId) || !isPublicId(issueId)) {
      return 'This issue belongs to a source that is no longer shown.';
    }

    const detail = await this.issueDetail(sourceId, issueId, true);

    return detail === null ? "Couldn't load this issue from Tailcove. Check your connection and run Tailcove: Refresh." : issueDocument(detail, this.sourceName(sourceId));
  }

  private async runShowIssueLogs(sourceId: unknown, issueId: unknown): Promise<void> {
    if (!this.isShownSource(sourceId) || !isPublicId(issueId)) {
      return;
    }

    const uri = this.issueUri(sourceId, issueId);
    this.issueDocChanged.fire(uri);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: true, viewColumn: vscode.ViewColumn.Beside });
  }

  private async runCopyIssueDetails(sourceId: unknown, issueId: unknown): Promise<void> {
    if (!this.isShownSource(sourceId) || !isPublicId(issueId)) {
      return;
    }

    const detail = await this.issueDetail(sourceId, issueId);

    if (detail === null) {
      vscode.window.showWarningMessage("Tailcove: couldn't load that issue's details.");

      return;
    }

    await vscode.env.clipboard.writeText(issueClipboardText(detail, this.sourceName(sourceId)));
    vscode.window.setStatusBarMessage('Tailcove: issue details copied', 3000);
  }

  // ---- AI assistants ---------------------------------------------------------------------------------------------

  /**
   * Fix with AI: the issue, its latest message and stack trace go to the editor's chat as a task. The prompt is copied
   * first, so it is there to paste in an editor whose chat command takes no text.
   */
  private async runFixWithAi(sourceArg: unknown, issueArg: unknown): Promise<void> {
    let sourceId = sourceArg;
    let issueId = issueArg;

    if (sourceArg instanceof LineNode) {
      sourceId = sourceArg.sourceId;
      issueId = await this.pickIssue(sourceArg, 'fix');
    }

    if (!this.isShownSource(sourceId) || !isPublicId(issueId)) {
      return;
    }

    const detail = await this.issueDetail(sourceId, issueId);

    if (detail === null) {
      vscode.window.showWarningMessage("Tailcove: couldn't load that issue's details.");

      return;
    }

    const prompt = fixPrompt(detail, this.sourceName(sourceId));
    const kind = editorKind(vscode.env.uriScheme, vscode.env.appName);
    await vscode.env.clipboard.writeText(prompt);

    const available = new Set(await vscode.commands.getCommands(true));
    const command = chatCommands(kind).find((candidate) => available.has(candidate));

    if (command === 'workbench.action.chat.open') {
      try {
        await vscode.commands.executeCommand(command, { query: prompt, isPartialQuery: true });

        return;
      } catch {
        // An older chat that takes no query: fall through to "paste it".
      }
    } else if (command !== undefined) {
      try {
        await vscode.commands.executeCommand(command);
      } catch {
        // Opening the chat is a convenience; the prompt is on the clipboard either way.
      }
    }

    vscode.window.showInformationMessage(
      command === undefined
        ? "Tailcove: the error and a request to fix it are copied. Paste them into your AI assistant's chat."
        : `Tailcove: the error and a request to fix it are copied. Paste them into the chat (${process.platform === 'darwin' ? 'Cmd' : 'Ctrl'}+V).`,
    );
  }

  /**
   * Connect AI Assistant: adds Tailcove's MCP server to this editor by its URL. VS Code and Cursor get their own install
   * link (they ask to confirm); Windsurf's config file is updated after asking; anything else gets the snippet. The
   * assistant signs in through the browser the first time it uses Tailcove, so no token is written anywhere.
   */
  private async runConnectAssistant(): Promise<void> {
    const kind = editorKind(vscode.env.uriScheme, vscode.env.appName);
    const url = mcpUrl(this.settings.apiUrl);
    const link = installLink(kind, url);
    const label = editorLabel(kind);

    if (link !== null) {
      const opened = await vscode.env.openExternal(vscode.Uri.parse(link, true));

      if (opened) {
        vscode.window.showInformationMessage(`Tailcove: confirm adding the server in ${label}. The first time its AI uses Tailcove, approve it in your browser.`);

        return;
      }
    }

    if (kind === 'windsurf') {
      const file = path.join(os.homedir(), '.codeium', 'windsurf', 'mcp_config.json');
      const update = 'Update the file';

      if ((await vscode.window.showInformationMessage(`Tailcove: add the MCP server to ${file}? Everything else in it stays.`, { modal: true }, update)) !== update) {
        return;
      }

      const existing = await fs.readFile(file, 'utf8').catch(() => '');
      const merged = mergeServerConfig(existing, kind, url);

      if (merged !== null) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, merged, 'utf8');
        vscode.window.showInformationMessage('Tailcove: added. Refresh the MCP servers in Windsurf, then approve Tailcove in your browser when it asks.');

        return;
      }
    }

    await vscode.env.clipboard.writeText(configSnippet(kind, url));
    const docs = 'Open the guide';

    if ((await vscode.window.showInformationMessage(`Tailcove: the MCP server config is copied. Add it to ${label}'s MCP settings; the server is ${url}.`, docs)) === docs) {
      await vscode.env.openExternal(vscode.Uri.parse('https://tailcove.dev/docs/mcp', true));
    }
  }

  // ---- resolving and ignoring -----------------------------------------------------------------------------------

  private async runChangeIssue(action: 'resolve' | 'ignore', sourceArg: unknown, issueArg: unknown): Promise<void> {
    let sourceId = sourceArg;
    let issueId = issueArg;

    // From the sidebar's context menu the argument is the line's node.
    if (sourceArg instanceof LineNode) {
      sourceId = sourceArg.sourceId;
      issueId = await this.pickIssue(sourceArg, action);
    }

    if (!this.isShownSource(sourceId) || !isPublicId(issueId) || this.token === null) {
      return;
    }

    if (!this.canWrite) {
      const allow = 'Allow resolving';

      if ((await vscode.window.showInformationMessage("Tailcove: this token can only read. Sign in again with write access to resolve and ignore issues.", allow)) === allow) {
        await this.runSignIn('write');
      }

      return;
    }

    let ignore: { mode: IgnoreMode; events?: number } | undefined;

    if (action === 'ignore') {
      const picked = await vscode.window.showQuickPick(
        [
          { label: 'Ignore for good', description: 'Until you reopen it', mode: 'forever' as IgnoreMode, events: undefined as number | undefined },
          { label: 'Ignore for a day', description: 'Comes back after 24 hours if it still happens', mode: 'day' as IgnoreMode, events: undefined },
          { label: 'Ignore until 100 more', description: 'Comes back after 100 more occurrences', mode: 'events' as IgnoreMode, events: 100 },
        ],
        { title: 'Ignore this issue' },
      );

      if (picked === undefined) {
        return;
      }

      ignore = picked.events !== undefined ? { mode: picked.mode, events: picked.events } : { mode: picked.mode };
    }

    const title = this.issueTitle(sourceId, issueId);

    try {
      await this.api.changeIssue(this.token, sourceId, issueId, action, ignore);
    } catch (error) {
      if (error instanceof ApiError && error.kind === 'forbidden') {
        vscode.window.showWarningMessage(`Tailcove: ${error.message} Your role may not allow changing issues.`);
      } else if (error instanceof ApiError && error.kind === 'unauthorized') {
        await this.handleSignedOut();
      } else {
        vscode.window.showErrorMessage(`Tailcove: couldn't ${action} the issue: ${errorMessage(error)}`);
      }

      return;
    }

    this.details.delete(`${sourceId}/${issueId}`);
    void this.refreshNow();

    const undo = 'Undo';
    const answer = await vscode.window.showInformationMessage(`${action === 'resolve' ? 'Resolved' : 'Ignored'} "${truncate(title, 80)}".`, undo);

    if (answer === undo && this.token !== null) {
      try {
        await this.api.changeIssue(this.token, sourceId, issueId, 'reopen');
        void this.refreshNow();
      } catch (error) {
        vscode.window.showErrorMessage(`Tailcove: couldn't reopen the issue: ${errorMessage(error)}`);
      }
    }
  }

  private issueTitle(sourceId: string, issueId: string): string {
    const cache = sourceId === this.compare?.id ? this.compareCache : this.cache;

    for (const hotspot of cache.get(sourceId, this.settings.days)?.result.hotspots ?? []) {
      const issue = hotspot.issues.find((candidate) => candidate.id === issueId);

      if (issue !== undefined) {
        return issue.title;
      }
    }

    return 'the issue';
  }

  private async pickIssue(node: LineNode, action: 'resolve' | 'ignore' | 'fix'): Promise<string | undefined> {
    const issues = node.hotspot.issues;

    if (issues.length <= 1) {
      return issues[0]?.id;
    }

    const picked = await vscode.window.showQuickPick(
      issues.map((issue) => ({ label: truncate(issue.title, 100), description: countLabel(issue.occurrences, 'time', 'times'), id: issue.id })),
      { title: action === 'resolve' ? 'Resolve which issue?' : action === 'ignore' ? 'Ignore which issue?' : 'Fix which issue?' },
    );

    return picked?.id;
  }

  // ---- other commands --------------------------------------------------------------------------------------------

  private async runMenu(): Promise<void> {
    if (this.token === null) {
      await vscode.commands.executeCommand('tailcove.signIn');

      return;
    }

    const items: Array<vscode.QuickPickItem & { command: string }> = [];

    if (vscode.window.activeTextEditor !== undefined) {
      items.push({ label: '$(list-flat) Show hotspots in this file', command: 'tailcove.showFileHotspots' });
    }

    items.push(
      { label: '$(pulse) Open the Hotspots view', command: 'tailcove.hotspots.focus' },
      { label: '$(list-selection) Switch source', description: this.chosenSource()?.name, command: 'tailcove.chooseSource' },
      { label: '$(split-horizontal) Compare with another source', description: this.compare?.name, command: 'tailcove.compareSource' },
      { label: '$(refresh) Refresh', command: 'tailcove.refresh' },
    );

    if (this.pathHint() !== null) {
      items.push({ label: "$(info) Fix paths that don't match", command: 'tailcove.openCodeLinks' });
    }

    if (!this.canWrite) {
      items.push({ label: '$(unlock) Allow resolving from the editor', command: 'tailcove.allowWrite' });
    }

    items.push({ label: '$(sparkle) Connect AI assistant', description: 'Claude, Copilot or Cursor chat can read your errors', command: 'tailcove.connectAssistant' });
    items.push({ label: '$(sign-out) Sign out', command: 'tailcove.signOut' });

    const picked = await vscode.window.showQuickPick(items, { title: 'Tailcove' });

    if (picked !== undefined) {
      await vscode.commands.executeCommand(picked.command);
    }
  }

  private async runOpenIssue(arg: unknown): Promise<void> {
    const url = typeof arg === 'string' ? arg : Array.isArray(arg) && typeof arg[0] === 'string' ? arg[0] : null;

    if (url === null || !isTrustedIssueUrl(url, this.settings.apiUrl)) {
      vscode.window.showWarningMessage("Tailcove: that link doesn't point at your Tailcove server, so it wasn't opened.");

      return;
    }

    await vscode.env.openExternal(vscode.Uri.parse(url, true));
  }

  private async runOpenFrame(path: unknown, line: unknown): Promise<void> {
    if (!isSafeRelativePath(path)) {
      return;
    }

    const uri = await this.resolvePath(path);

    if (uri === null) {
      vscode.window.showInformationMessage(`Tailcove: ${truncate(path, 80)} isn't in the open folders.`);

      return;
    }

    const document = await vscode.workspace.openTextDocument(uri);
    const target = typeof line === 'number' && Number.isInteger(line) && line >= 1 ? Math.min(line - 1, document.lineCount - 1) : 0;
    await this.reveal(document, target);
  }

  private async runOpenHotspot(node: unknown): Promise<void> {
    if (!(node instanceof LineNode)) {
      return;
    }

    const top = node.hotspot.issues[0];

    if (node.uri === null || node.hotspot.line === null) {
      if (top !== undefined) {
        await this.runOpenIssue(top.url);
      }

      return;
    }

    const document = await vscode.workspace.openTextDocument(node.uri);
    const deployed = node.hotspot.line - 1;
    const mark = this.marksFor(document).find((candidate) => candidate.entries.some((entry) => entry.sourceId === node.sourceId && entry.deployedLine === deployed));
    const line = mark?.line ?? this.placeLine(document, node.hotspot.commit, deployed).line ?? deployed;
    await this.reveal(document, Math.min(Math.max(0, line), document.lineCount - 1));
  }

  private async reveal(document: vscode.TextDocument, line: number): Promise<void> {
    const editor = await vscode.window.showTextDocument(document, { preview: true });
    const position = new vscode.Position(line, document.lineAt(line).firstNonWhitespaceCharacterIndex);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  private async runShowHotspotsInRange(uriArg: unknown, start: unknown, end: unknown): Promise<void> {
    if (typeof uriArg !== 'string' || typeof start !== 'number' || typeof end !== 'number') {
      return;
    }

    const editor = vscode.window.visibleTextEditors.find((candidate) => candidate.document.uri.toString() === uriArg);

    if (editor !== undefined) {
      await this.showHotspotsPicker(editor, { start, end });
    }
  }

  private async runShowFileHotspots(): Promise<void> {
    const editor = vscode.window.activeTextEditor;

    if (this.token === null) {
      await this.offerSignIn();

      return;
    }

    if (editor === undefined || this.currentEntry() === null) {
      vscode.window.showInformationMessage('Tailcove: open a file from your repository first.');

      return;
    }

    await this.showHotspotsPicker(editor, null);
  }

  private async showHotspotsPicker(editor: vscode.TextEditor, range: { start: number; end: number } | null): Promise<void> {
    const entry = this.currentEntry();
    const days = entry?.result.days ?? this.settings.days;
    const marks = this.marksFor(editor.document).filter((mark) => range === null || (mark.line >= range.start && mark.line <= range.end));
    const file = entry !== null && range === null ? this.fileHotspots(editor.document, entry) : null;
    type Item = vscode.QuickPickItem & { line: number | null; url: string | null };
    const items: Item[] = marks
      .sort((a, b) => a.line - b.line)
      .map((mark) => ({
        label: `$(warning) Line ${mark.line + 1}`,
        description: markInlineText(mark, days, 0).split(' · ')[0],
        detail: mark.entries.flatMap((markEntry) => markEntry.hotspot.issues.map((issue) => truncate(issue.title, 80))).join(' · '),
        line: mark.line,
        url: null,
      }));

    for (const hotspot of file?.unplaced ?? []) {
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

    if (items.length === 0) {
      vscode.window.showInformationMessage(`Tailcove: no errors from this ${range === null ? 'file' : 'function'} ${windowLabel(days)}.`);

      return;
    }

    const picked = await vscode.window.showQuickPick(items, { title: range === null ? 'Tailcove errors in this file' : 'Tailcove errors in this function', matchOnDetail: true });

    if (picked === undefined) {
      return;
    }

    if (picked.url !== null) {
      await this.runOpenIssue(picked.url);

      return;
    }

    if (picked.line !== null && picked.line < editor.document.lineCount) {
      await this.reveal(editor.document, picked.line);
    }
  }

  // ---- helpers ---------------------------------------------------------------------------------------------------

  private readSettings(): Settings {
    const config = vscode.workspace.getConfiguration('tailcove');

    return readSettings((key) => config.get(key));
  }

  private version(): string {
    return String((this.context.extension.packageJSON as { version?: unknown }).version ?? '0.0.0');
  }

  private makeApi(): TailcoveApi {
    return new TailcoveApi({
      baseUrl: this.settings.apiUrl,
      userAgent: userAgent(this.version(), process.platform),
      fetch: (url, init) => fetch(url, init),
    });
  }
}

/** Functions, methods and constructors from a document symbol answer, nested ones included. */
function functionRanges(symbols: ReadonlyArray<vscode.DocumentSymbol | vscode.SymbolInformation>): SymbolRange[] {
  const kinds = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor]);
  const ranges: SymbolRange[] = [];
  const visit = (symbol: vscode.DocumentSymbol | vscode.SymbolInformation): void => {
    const range = 'location' in symbol ? symbol.location.range : symbol.range;

    if (kinds.has(symbol.kind)) {
      ranges.push({ name: symbol.name, startLine: range.start.line, endLine: range.end.line });
    }

    if ('children' in symbol) {
      symbol.children.forEach(visit);
    }
  };

  symbols.forEach(visit);

  return ranges;
}
