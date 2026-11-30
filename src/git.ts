import * as vscode from 'vscode';

/** The part of the built-in Git extension's API (`vscode.git`, version 1) this extension reads. */
interface GitRepository {
  readonly rootUri: vscode.Uri;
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
 * enabled, and the workspace folder otherwise.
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
