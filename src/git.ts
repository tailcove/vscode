import * as vscode from 'vscode';
import { repositoryFromRemote } from './remotes';

/** The part of the built-in Git extension's API (`vscode.git`, version 1) this extension reads. */
interface GitRemote {
  readonly fetchUrl?: string;
  readonly pushUrl?: string;
}

interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly state: { readonly remotes: readonly GitRemote[] };
  show(ref: string, path: string): Promise<string>;
}

interface GitApi {
  readonly repositories: readonly GitRepository[];
  getRepository(uri: vscode.Uri): GitRepository | null;
}

interface GitExtension {
  getAPI(version: 1): GitApi;
}

/**
 * Finds the root of the git repository a file belongs to, through the built-in Git extension when it's there and
 * enabled, and the workspace folder otherwise. Also reads remotes (to pick the source) and old versions of a file (to
 * place the marks against the deployed commit).
 */
export class RepositoryRoots {
  private git: GitApi | null | undefined;

  root(uri: vscode.Uri): vscode.Uri | null {
    const repository = this.gitApi()?.getRepository(uri);

    if (repository) {
      return repository.rootUri;
    }

    return vscode.workspace.getWorkspaceFolder(uri)?.uri ?? null;
  }

  /** Every repository root open in the window, or the workspace folders when git isn't available. */
  allRoots(): vscode.Uri[] {
    const roots = new Map<string, vscode.Uri>();

    for (const repository of this.gitApi()?.repositories ?? []) {
      roots.set(repository.rootUri.toString(), repository.rootUri);
    }

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const root = this.root(folder.uri) ?? folder.uri;
      roots.set(root.toString(), root);
    }

    return [...roots.values()];
  }

  /** `owner/name` of each remote of the repository around `uri`, lower case. */
  remotes(uri: vscode.Uri | undefined): string[] {
    const api = this.gitApi();
    const repositories = uri !== undefined ? [api?.getRepository(uri)].filter((repo): repo is GitRepository => repo !== null && repo !== undefined) : (api?.repositories ?? []);
    const found = new Set<string>();

    for (const repository of repositories) {
      for (const remote of repository.state?.remotes ?? []) {
        for (const url of [remote.fetchUrl, remote.pushUrl]) {
          const name = url === undefined ? null : repositoryFromRemote(url);

          if (name !== null) {
            found.add(name);
          }
        }
      }
    }

    return [...found];
  }

  /** The file's text at a commit, or null when git can't say (no such commit locally, no such file then, no git). */
  async fileAt(uri: vscode.Uri, commit: string): Promise<string | null> {
    const repository = this.gitApi()?.getRepository(uri);

    if (!repository || typeof repository.show !== 'function') {
      return null;
    }

    try {
      return await repository.show(commit, uri.fsPath);
    } catch {
      return null;
    }
  }

  private gitApi(): GitApi | null {
    if (this.git !== undefined && this.git !== null) {
      return this.git;
    }

    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');

    if (extension === undefined || !extension.isActive) {
      // Not active yet (or turned off): fall back to the workspace folder for now and look again next time.
      return null;
    }

    try {
      this.git = extension.exports.getAPI(1);
    } catch {
      this.git = null;
    }

    return this.git;
  }
}
