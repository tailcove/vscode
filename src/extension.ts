import type * as vscode from 'vscode';
import { Controller } from './controller';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const controller = new Controller(context);
  context.subscriptions.push(controller);
  await controller.start();
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
