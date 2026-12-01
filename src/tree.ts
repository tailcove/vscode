import * as vscode from 'vscode';
import type { Hotspot } from './api';
import { countLabel, truncate, windowLabel } from './format';
import { groupByFile, type FileGroup } from './marks';

/** What the Hotspots view shows for one source. */
export interface TreeSource {
  id: string;
  name: string;
  hotspots: readonly Hotspot[];
  days: number;
}

export interface TreeModel {
  sources: TreeSource[];
  minOccurrences: number;
  /** An example path when the errors' paths don't match the open folder. */
  pathHint: string | null;
  /** Finds a repository-relative path in the open folders. */
  resolve: (path: string) => Promise<vscode.Uri | null>;
}

export class SourceNode {
  constructor(readonly source: TreeSource) {}
}

export class FileNode {
  constructor(
    readonly sourceId: string,
    readonly group: FileGroup,
    readonly days: number,
    readonly uri: vscode.Uri | null,
  ) {}
}

export class LineNode {
  constructor(
    readonly sourceId: string,
    readonly path: string,
    readonly hotspot: Hotspot,
    readonly days: number,
    readonly uri: vscode.Uri | null,
  ) {}
}

export class HintNode {
  constructor(readonly example: string) {}
}

export type Node = SourceNode | FileNode | LineNode | HintNode;

/** Files the view lists per source; the busiest come first, the rest are left for the search page. */
const MAX_FILES = 200;

/**
 * The "Hotspots" view in the Tailcove sidebar: files with errors busiest first, each expanding to its lines. With two
 * sources the top level is the sources. Clicking a line opens it; a file that isn't in the folder opens the issue.
 */
export class HotspotTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private model: TreeModel | null = null;

  update(model: TreeModel | null): void {
    this.model = model;
    this.changed.fire(undefined);
  }

  dispose(): void {
    this.changed.dispose();
  }

  async getChildren(element?: Node): Promise<Node[]> {
    const model = this.model;

    if (model === null) {
      return [];
    }

    if (element === undefined) {
      const sources = model.sources.filter((source) => source.hotspots.length > 0);
      const hint = model.pathHint !== null ? [new HintNode(model.pathHint)] : [];
      const [only] = sources;

      if (sources.length === 0) {
        return hint;
      }

      if (sources.length === 1 && only !== undefined) {
        return [...hint, ...(await this.files(only, model))];
      }

      return [...hint, ...sources.map((source) => new SourceNode(source))];
    }

    if (element instanceof SourceNode) {
      return this.files(element.source, model);
    }

    if (element instanceof FileNode) {
      return element.group.hotspots.map((hotspot) => new LineNode(element.sourceId, element.group.path, hotspot, element.days, element.uri));
    }

    return [];
  }

  getTreeItem(element: Node): vscode.TreeItem {
    if (element instanceof HintNode) {
      const item = new vscode.TreeItem("Paths don't match this folder", vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon('info');
      item.description = truncate(element.example, 60);
      item.tooltip = `Tailcove has errors for this source, but their paths don't match this folder, for example ${element.example}. Add the part before your repository's path as a prefix on the source's Code links card.`;
      item.command = { command: 'tailcove.openCodeLinks', title: 'Open Code links' };

      return item;
    }

    if (element instanceof SourceNode) {
      const total = element.source.hotspots.reduce((sum, hotspot) => sum + hotspot.occurrences, 0);
      const item = new vscode.TreeItem(element.source.name, vscode.TreeItemCollapsibleState.Expanded);
      item.iconPath = new vscode.ThemeIcon('pulse');
      item.description = `${countLabel(total, 'error', 'errors')} ${windowLabel(element.source.days)}`;

      return item;
    }

    if (element instanceof FileNode) {
      const name = element.group.path.split('/').pop() ?? element.group.path;
      const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.Collapsed);
      item.description = `${element.group.occurrences.toLocaleString('en-US')} · ${element.group.path}`;
      item.tooltip = `${element.group.path}\n${countLabel(element.group.occurrences, 'error', 'errors')} ${windowLabel(element.days)}${element.uri === null ? '\nNot found in the open folders.' : ''}`;
      item.contextValue = 'tailcove.file';

      if (element.uri !== null) {
        item.resourceUri = element.uri;
        item.iconPath = vscode.ThemeIcon.File;
      } else {
        item.iconPath = new vscode.ThemeIcon('question');
      }

      return item;
    }

    const hotspot = element.hotspot;
    const top = hotspot.issues[0];
    const label = hotspot.line !== null ? `Line ${hotspot.line}` : 'No line number';
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon('warning');
    item.description = `${hotspot.occurrences.toLocaleString('en-US')}${top !== undefined ? ` · ${truncate(top.title, 80)}` : ''}`;
    item.tooltip = hotspot.issues.map((issue) => `${issue.title} (${countLabel(issue.occurrences, 'time', 'times')})`).join('\n');
    item.contextValue = 'tailcove.line';
    item.command = { command: 'tailcove.openHotspot', title: 'Open', arguments: [element] };

    return item;
  }

  private async files(source: TreeSource, model: TreeModel): Promise<FileNode[]> {
    const groups = groupByFile(source.hotspots, model.minOccurrences).slice(0, MAX_FILES);

    return Promise.all(groups.map(async (group) => new FileNode(source.id, group, source.days, await model.resolve(group.path))));
  }
}
