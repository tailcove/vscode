import { ApiError, type DeviceCode, type SignedInAccount, type TokenPoll } from './api';

/**
 * The waiting half of an RFC 8628 device sign-in: poll `/cli/token` every `interval` seconds until the person approves
 * or denies the code in their browser, the code expires, or the caller cancels. The clock and the sleep are passed in
 * so the tests can run it without waiting.
 */

export interface DeviceFlowDeps {
  poll: (deviceCode: string, signal: AbortSignal) => Promise<TokenPoll>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  now: () => number;
}

export type DeviceFlowResult =
  | { kind: 'approved'; account: SignedInAccount }
  | { kind: 'denied' }
  | { kind: 'expired' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; message: string };

/** RFC 8628 3.5: without a new interval in a `slow_down`, add five seconds. */
const SLOW_DOWN_STEP_SECONDS = 5;
const MAX_INTERVAL_SECONDS = 60;
/** A few dropped connections while someone is typing the code shouldn't end the sign-in. */
const MAX_NETWORK_FAILURES_IN_A_ROW = 5;

export async function waitForApproval(code: DeviceCode, signal: AbortSignal, deps: DeviceFlowDeps): Promise<DeviceFlowResult> {
  const deadline = deps.now() + code.expiresIn * 1000;
  let interval = Math.max(1, code.interval);
  let networkFailures = 0;

  while (!signal.aborted) {
    try {
      await deps.sleep(interval * 1000, signal);
    } catch {
      return { kind: 'cancelled' };
    }

    if (signal.aborted) {
      return { kind: 'cancelled' };
    }

    if (deps.now() >= deadline) {
      return { kind: 'expired' };
    }

    let answer: TokenPoll;

    try {
      answer = await deps.poll(code.deviceCode, signal);
    } catch (error) {
      if (signal.aborted) {
        return { kind: 'cancelled' };
      }

      if (error instanceof ApiError && error.kind === 'network' && ++networkFailures < MAX_NETWORK_FAILURES_IN_A_ROW) {
        continue;
      }

      return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
    }

    networkFailures = 0;

    switch (answer.kind) {
      case 'pending':
        break;
      case 'slowDown':
        interval = Math.min(MAX_INTERVAL_SECONDS, answer.interval ?? interval + SLOW_DOWN_STEP_SECONDS);
        break;
      case 'approved':
        return { kind: 'approved', account: answer.account };
      case 'denied':
        return { kind: 'denied' };
      case 'expired':
        return { kind: 'expired' };
      case 'failed':
        return { kind: 'failed', message: answer.message };
    }
  }

  return { kind: 'cancelled' };
}

/** A sleep that rejects as soon as the signal aborts, so a cancelled sign-in stops at once. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('cancelled'));

      return;
    }

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** What to tell the person when the sign-in ends without a token. */
export function describeDeviceFlowEnd(result: Exclude<DeviceFlowResult, { kind: 'approved' }>): string | null {
  switch (result.kind) {
    case 'denied':
      return 'The sign-in was denied in the browser, so the extension is still signed out.';
    case 'expired':
      return 'The sign-in code expired before it was approved. Run "Tailcove: Sign In" to get a new one.';
    case 'cancelled':
      return null;
    case 'failed':
      return `Sign-in failed: ${result.message}`;
  }
}
