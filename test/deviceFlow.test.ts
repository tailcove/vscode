import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { ApiError, type DeviceCode, type TokenPoll } from '../src/api';
import { abortableSleep, describeDeviceFlowEnd, waitForApproval, type DeviceFlowDeps } from '../src/deviceFlow';

const CODE: DeviceCode = {
  deviceCode: 'dev-123',
  userCode: 'BCDF-GHJK',
  verificationUri: 'https://tailcove.dev/cli/activate',
  verificationUriComplete: 'https://tailcove.dev/cli/activate?code=BCDF-GHJK',
  expiresIn: 600,
  interval: 5,
};

const APPROVED: TokenPoll = {
  kind: 'approved',
  account: { token: '1|secret', abilities: ['issues:read'], team: { id: 'team_1', name: 'Acme' }, user: { id: 'usr_1', name: 'Sam' } },
};

/** A clock that only moves when the flow sleeps, and a poll that answers from a list. */
function harness(answers: Array<TokenPoll | Error>, onSleep?: (ms: number) => void) {
  let clock = 0;
  const sleeps: number[] = [];
  const polls: string[] = [];
  const deps: DeviceFlowDeps = {
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      onSleep?.(ms);
    },
    poll: async (deviceCode) => {
      polls.push(deviceCode);
      const answer = answers.shift();

      if (answer === undefined) {
        throw new Error('no answer left');
      }

      if (answer instanceof Error) {
        throw answer;
      }

      return answer;
    },
  };

  return { deps, sleeps, polls };
}

describe('waitForApproval', () => {
  it('polls every interval until approved', async () => {
    const { deps, sleeps, polls } = harness([{ kind: 'pending' }, { kind: 'pending' }, APPROVED]);

    const result = await waitForApproval(CODE, new AbortController().signal, deps);

    assert.deepEqual(result, { kind: 'approved', account: (APPROVED as Extract<TokenPoll, { kind: 'approved' }>).account });
    assert.deepEqual(sleeps, [5000, 5000, 5000]);
    assert.deepEqual(polls, ['dev-123', 'dev-123', 'dev-123']);
  });

  it('uses the interval from slow_down, or adds five seconds without one', async () => {
    const { deps, sleeps } = harness([{ kind: 'slowDown', interval: 12 }, { kind: 'pending' }, { kind: 'slowDown', interval: null }, APPROVED]);

    await waitForApproval(CODE, new AbortController().signal, deps);

    assert.deepEqual(sleeps, [5000, 12000, 12000, 17000]);
  });

  it('stops on access_denied and expired_token', async () => {
    assert.deepEqual(await waitForApproval(CODE, new AbortController().signal, harness([{ kind: 'denied' }]).deps), { kind: 'denied' });
    assert.deepEqual(await waitForApproval(CODE, new AbortController().signal, harness([{ kind: 'pending' }, { kind: 'expired' }]).deps), {
      kind: 'expired',
    });
  });

  it('gives up by itself once the code has expired', async () => {
    const answers: TokenPoll[] = Array.from({ length: 500 }, () => ({ kind: 'pending' }));
    const { deps, polls } = harness(answers);

    const result = await waitForApproval({ ...CODE, expiresIn: 20 }, new AbortController().signal, deps);

    assert.deepEqual(result, { kind: 'expired' });
    assert.equal(polls.length, 3);
  });

  it('stops polling when cancelled', async () => {
    const abort = new AbortController();
    const { deps, polls } = harness([{ kind: 'pending' }, { kind: 'pending' }, APPROVED], () => {
      if (polls.length === 2) {
        abort.abort();
      }
    });

    const result = await waitForApproval(CODE, abort.signal, deps);

    assert.deepEqual(result, { kind: 'cancelled' });
    assert.equal(polls.length, 2);
  });

  it('treats a sleep that throws on abort as a cancel', async () => {
    const abort = new AbortController();
    const deps: DeviceFlowDeps = {
      now: () => 0,
      sleep: async () => {
        abort.abort();
        throw new Error('cancelled');
      },
      poll: async () => APPROVED,
    };

    assert.deepEqual(await waitForApproval(CODE, abort.signal, deps), { kind: 'cancelled' });
  });

  it('rides out a few network errors, then fails', async () => {
    const network = () => new ApiError('network', "Couldn't reach Tailcove: fetch failed");

    const recovered = await waitForApproval(CODE, new AbortController().signal, harness([network(), network(), APPROVED]).deps);
    assert.equal(recovered.kind, 'approved');

    const failed = await waitForApproval(CODE, new AbortController().signal, harness([network(), network(), network(), network(), network()]).deps);
    assert.deepEqual(failed, { kind: 'failed', message: "Couldn't reach Tailcove: fetch failed" });
  });

  it('fails at once on an unexpected answer', async () => {
    const result = await waitForApproval(CODE, new AbortController().signal, harness([{ kind: 'failed', message: 'Server Error' }]).deps);

    assert.deepEqual(result, { kind: 'failed', message: 'Server Error' });
  });
});

describe('abortableSleep', () => {
  it('resolves after the delay with fake timers', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });

    try {
      let done = false;
      const sleeping = abortableSleep(5000, new AbortController().signal).then(() => {
        done = true;
      });

      mock.timers.tick(4999);
      await Promise.resolve();
      assert.equal(done, false);

      mock.timers.tick(1);
      await sleeping;
      assert.equal(done, true);
    } finally {
      mock.timers.reset();
    }
  });

  it('rejects as soon as the signal aborts', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });

    try {
      const abort = new AbortController();
      const sleeping = abortableSleep(60_000, abort.signal);
      abort.abort();

      await assert.rejects(sleeping, /cancelled/);
      await assert.rejects(abortableSleep(10, abort.signal), /cancelled/);
    } finally {
      mock.timers.reset();
    }
  });
});

describe('describeDeviceFlowEnd', () => {
  it('says why the sign-in ended, and nothing for a cancel', () => {
    assert.match(describeDeviceFlowEnd({ kind: 'denied' }) ?? '', /denied/);
    assert.match(describeDeviceFlowEnd({ kind: 'expired' }) ?? '', /expired/);
    assert.match(describeDeviceFlowEnd({ kind: 'failed', message: 'boom' }) ?? '', /boom/);
    assert.equal(describeDeviceFlowEnd({ kind: 'cancelled' }), null);
  });
});
