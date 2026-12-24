import { act, renderHook, waitFor } from '@testing-library/react';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLocalUserData, createSyncOutboxEntry, db, type SyncOutbox } from '../../../infra/db';
import { MOCK_AUTH_SESSION } from '../../../infra/mocks/mockAuth';
import { AuthProvider, useAuth } from './useAuth';

const { auth, dispose, isMockMode } = vi.hoisted(() => ({
  auth: {
    getSession: vi.fn(),
    setSession: vi.fn(),
    onAuthStateChange: vi.fn(),
    signOut: vi.fn(),
  },
  dispose: vi.fn(),
  isMockMode: vi.fn(),
}));

vi.mock('../../../infra/mocks', () => ({ isMockMode }));
vi.mock('../../../infra/supabase', () => ({ supabase: { auth } }));
vi.mock('../../offline-sync', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../offline-sync')>(),
  disposeActiveSyncRuntime: dispose,
}));
vi.mock('../../../infra/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/db')>();
  return { ...actual, clearLocalUserData: vi.fn(actual.clearLocalUserData) };
});

const timestamp = new Date('2026-12-01T12:00:00Z');
const owner = MOCK_AUTH_SESSION.user.id;
const common = { user_id: owner, created_at: timestamp, updated_at: timestamp };
const provider = { ...common, id: 'provider', name: 'Synthetic' };
const plan = {
  ...common, id: 'plan', name: 'Standard', provider_id: provider.id,
  valid_from: timestamp, monthly_base_fee: 0, session_fee: 0,
};
const selection = {
  ...common, id: 'selection', provider_id: provider.id, tariff_plan_id: plan.id,
  valid_from: timestamp, price_snapshot: { label: 'Standard', kWhPrice: 40 },
};
const receipt = {
  ...common, id: 'receipt', provider_id: provider.id, tariff_plan_id: plan.id,
  plan_selection_id: selection.id, provider_name_snapshot: provider.name,
  session_mode: 'plan' as const, charging_type: 'AC' as const, session_timestamp: timestamp,
  kwh_billed: 10, total_cost: 400, price_snapshot: selection.price_snapshot, applied_session_fee: 0,
};
const upload = createSyncOutboxEntry('sessions', 'INSERT', receipt, timestamp);
const failure = { retry_count: 2, last_attempt_at: timestamp, last_error: 'private failure detail' };
const conflict: SyncOutbox = {
  ...createSyncOutboxEntry('providers', 'INSERT', provider, timestamp),
  ...failure, failure_kind: 'provider-name-conflict',
};
const signedIn = { data: { session: MOCK_AUTH_SESSION }, error: null };
const signedOut = { data: { session: null }, error: null };
const other = { ...MOCK_AUTH_SESSION, user: { ...MOCK_AUTH_SESSION.user, id: 'other-owner' } };

async function snapshot() {
  return Promise.all([
    db.providers.toArray(), db.charging_plans.toArray(), db.provider_plan_selections.toArray(),
    db.sessions.toArray(), db.sync_outbox.toArray(), db.provider_reconciliations.toArray(),
  ]);
}

function expectNoSignOut() {
  expect(auth.signOut).not.toHaveBeenCalled();
  expect(dispose).not.toHaveBeenCalled();
  expect(clearLocalUserData).not.toHaveBeenCalled();
}

function holdRead(number: 1 | 2) {
  let release!: (rows: SyncOutbox[]) => void;
  const barrier = new Dexie.Promise<SyncOutbox[]>((resolve) => { release = resolve; });
  const reads = vi.spyOn(db.sync_outbox, 'toArray');
  if (number === 2) reads.mockResolvedValueOnce([]);
  reads.mockReturnValueOnce(barrier);
  return { reads, release };
}

/** Makes the next SDK sign-out stall until the test settles it, after the guard has finished. */
function holdSdkSignOut() {
  let resolve!: (value: { error: null }) => void;
  let reject!: (reason: Error) => void;
  const pending = new Promise<{ error: null }>((res, rej) => { resolve = res; reject = rej; });
  const called = new Promise<void>((entered) => {
    auth.signOut.mockImplementationOnce(() => { entered(); return pending; });
  });
  return { called, resolve, reject };
}

/** Fakes only the timeout functions, so fake IndexedDB keeps its own scheduling. */
function fakeTimeouts() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

async function start() {
  const hook = renderHook(() => useAuth(), { wrapper: AuthProvider });
  await waitFor(() => expect(hook.result.current.user?.id).toBe(owner));
  auth.getSession.mockClear();
  return hook;
}

/** Exercises both AuthProvider branches against the real Dexie stores in fake IndexedDB. */
describe.each(['production', 'mock'])('%s sign-out guard', (mode) => {
  beforeEach(async () => {
    await clearLocalUserData();
    await db.providers.add(provider);
    await db.charging_plans.add(plan);
    await db.provider_plan_selections.add(selection);
    await db.sessions.add(receipt);
    await db.provider_reconciliations.add({
      terminal_outbox_id: 50, user_id: owner, staged_provider_id: 'old', canonical_provider_id: provider.id,
      affected_row_ids: { charging_plan_ids: [], selection_ids: [], session_ids: [] },
      affected_outbox_ids: [], review_serialization: 'synthetic', completed_at: timestamp,
    });
    vi.clearAllMocks();
    isMockMode.mockReturnValue(mode === 'mock');
    auth.getSession.mockReset().mockResolvedValue(signedIn);
    auth.setSession.mockResolvedValue(signedIn);
    auth.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    auth.signOut.mockResolvedValue({ error: null });
    dispose.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each<[string, SyncOutbox[], string]>([
    ['new receipt', [upload], 'pending'],
    ['provider insert', [createSyncOutboxEntry('providers', 'INSERT', provider, timestamp)], 'pending'],
    ['delayed plan correction', [{
      ...createSyncOutboxEntry('charging_plans', 'UPDATE', plan, timestamp),
      ...failure, next_attempt_at: new Date('2099-01-01T00:00:00Z'),
    }], 'pending'],
    ['selection deletion', [createSyncOutboxEntry('provider_plan_selections', 'DELETE',
      { ...selection, deleted_at: timestamp }, timestamp)], 'pending'],
    ['failed upload', [{ ...upload, ...failure, next_attempt_at: timestamp }], 'pending'],
    ['terminal failure', [{ ...upload, ...failure }], 'pending'],
    ['typed provider conflict', [conflict], 'pending'],
    ['typed conflict and dependents', [conflict, createSyncOutboxEntry('charging_plans', 'INSERT', plan, timestamp),
      createSyncOutboxEntry('provider_plan_selections', 'INSERT', selection, timestamp), upload], 'pending'],
    ['foreign receipt', [{ ...upload, payload: { ...receipt, user_id: other.user.id } }], 'uncertain'],
    ['mixed ownership', [upload, { ...conflict, payload: { ...provider, user_id: other.user.id } }], 'uncertain'],
    ['unknown owner', [{ ...upload, payload: { ...receipt, user_id: '' } }], 'uncertain'],
  ])('preserves every store for %s', async (_label, rows, blocked) => {
    // Arrange
    await db.sync_outbox.bulkAdd(rows);
    const before = await snapshot();
    const { result } = await start();

    // Act
    const response = await act(() => result.current.signOut());

    // Assert
    expectNoSignOut();
    expect(response).toMatchObject({ blocked, error: { message: expect.any(String) } });
    expect(JSON.stringify(response)).not.toMatch(/other-owner|private failure detail|Synthetic/);
    expect(result.current.user?.id).toBe(owner);
    expect(await snapshot()).toEqual(before);
  });

  it.each([1, 2])('blocks an unreadable outbox on read %i', async (read) => {
    // Arrange
    const { result } = await start();
    const before = await snapshot();
    const reads = vi.spyOn(db.sync_outbox, 'toArray');
    if (read === 2) reads.mockResolvedValueOnce([]);
    reads.mockRejectedValueOnce(new Error('private database detail'));

    // Act
    const response = await act(() => result.current.signOut());

    // Assert
    expectNoSignOut();
    expect(reads).toHaveBeenCalledTimes(read);
    expect(response).toMatchObject({ blocked: 'uncertain', error: { message: expect.any(String) } });
    expect(JSON.stringify(response)).not.toContain('private database detail');
    expect(await snapshot()).toEqual(before);
  });

  it('blocks an inconclusive result instead of inferring an empty queue', async () => {
    // Arrange
    const { result } = await start();
    vi.spyOn(db.sync_outbox, 'toArray').mockResolvedValueOnce(undefined as never);

    // Act
    const response = await act(() => result.current.signOut());

    // Assert
    expectNoSignOut();
    expect(response).toMatchObject({ blocked: 'uncertain' });
  });

  it.each([
    ['missing', signedOut],
    ['changed', { data: { session: other }, error: null }],
    ['expired', { data: { session: { ...MOCK_AUTH_SESSION, expires_at: 1 } }, error: null }],
    ['uncertain', { ...signedIn, error: new Error('private auth detail') }],
    ['incomplete', { data: signedIn.data }],
  ])('stops when the final client identity is %s', async (_label, session) => {
    // Arrange
    const { result } = await start();
    auth.getSession.mockResolvedValueOnce(signedIn).mockResolvedValueOnce(session);

    // Act
    const response = await act(() => result.current.signOut());

    // Assert
    expectNoSignOut();
    expect(response).toMatchObject({ blocked: 'uncertain' });
    expect(JSON.stringify(response)).not.toMatch(/other-owner|private auth detail/);
  });

  it('blocks a real insertion committed between the two full reads', async () => {
    // Arrange
    const { result } = await start();
    const reads = vi.spyOn(db.sync_outbox, 'toArray');
    auth.getSession.mockResolvedValueOnce(signedIn).mockImplementationOnce(async () => {
      await db.sync_outbox.add(upload);
      return signedIn;
    });

    // Act
    const response = await act(() => result.current.signOut());

    // Assert
    expectNoSignOut();
    expect(response).toMatchObject({ blocked: 'pending' });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(await db.sync_outbox.toArray()).toMatchObject([upload]);
    expect(await db.sessions.get(receipt.id)).toEqual(receipt);
  });

  it.each([1, 2] as const)('waits for read %i and shares its blocked result across taps', async (number) => {
    // Arrange
    const { result, rerender } = await start();
    const { reads, release } = holdRead(number);

    // Act
    const first = result.current.signOut();
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(number));
    rerender();
    const second = result.current.signOut();
    expectNoSignOut();
    release([upload]);

    // Assert
    expect(second).toBe(first);
    await expect(first).resolves.toMatchObject({ blocked: 'pending' });
    expect(reads).toHaveBeenCalledTimes(number);
    expectNoSignOut();
  });

  it.each(['changed', 'expired', 'changed back', 'unmounted'])(
    'invalidates the final read if the initiating identity is %s', async (reason) => {
      // Arrange
      const { result, unmount } = await start();
      const { reads, release } = holdRead(2);
      const onAuthChange = auth.onAuthStateChange.mock.calls[0][0];

      // Act
      const attempt = result.current.signOut();
      await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
      act(() => {
        if (reason === 'unmounted') unmount();
        else if (reason === 'expired') onAuthChange('SIGNED_OUT', null);
        else {
          onAuthChange('SIGNED_IN', other);
          if (reason === 'changed back') onAuthChange('SIGNED_IN', MOCK_AUTH_SESSION);
        }
      });
      release([]);

      // Assert
      await expect(attempt).resolves.toMatchObject({ blocked: 'uncertain' });
      expectNoSignOut();
      expect(await db.sessions.get(receipt.id)).toEqual(receipt);
    },
  );

  it('rejects a stale control after session expiry without cleaning up', async () => {
    // Arrange
    const { result } = await start();
    const previous = result.current.signOut;

    // Act
    act(() => auth.onAuthStateChange.mock.calls[0][0]('SIGNED_OUT', null));
    const response = await previous();

    // Assert
    expect(response).toMatchObject({ blocked: 'uncertain' });
    expectNoSignOut();
    expect(auth.getSession).not.toHaveBeenCalled();
    expect(await db.sessions.get(receipt.id)).toEqual(receipt);
  });

  it('blocks if the initial client session check rejects', async () => {
    // Arrange
    const { result } = await start();
    auth.getSession.mockRejectedValueOnce(new Error('private auth detail'));

    // Act
    const response = await result.current.signOut();

    // Assert
    expectNoSignOut();
    expect(response).toMatchObject({ blocked: 'uncertain' });
    expect(JSON.stringify(response)).not.toContain('private auth detail');
  });

  it.each<[string, SyncOutbox[], string]>([
    ['new upload', [upload], 'retry'],
    ['retry due', [{ ...upload, ...failure, next_attempt_at: timestamp }], 'retry'],
    ['delayed parent and dependent', [
      { ...conflict, failure_kind: undefined, next_attempt_at: new Date('2099-01-01') },
      upload,
    ], 'delayed'],
    ['later independent upload', [
      { ...upload, ...failure, next_attempt_at: new Date('2099-01-01') },
      createSyncOutboxEntry('providers', 'INSERT', provider, timestamp),
    ], 'retry'],
    ['terminal failure before another write', [
      { ...upload, ...failure }, createSyncOutboxEntry('providers', 'INSERT', provider, timestamp),
    ], 'blocked'],
    ['untyped provider conflict', [{ ...conflict, failure_kind: undefined }, upload], 'blocked'],
    ['known tariff overlap', [{
      ...createSyncOutboxEntry('charging_plans', 'UPDATE', plan, timestamp), ...failure,
      last_error: 'Paid tariff validity overlaps with another active paid tariff for this provider',
    }], 'overlap'],
    ['unrecognized tariff error', [{
      ...createSyncOutboxEntry('charging_plans', 'UPDATE', plan, timestamp), ...failure,
    }], 'blocked'],
  ])('offers safe guidance for %s', async (_label, rows, kind) => {
    // Arrange
    await db.sync_outbox.bulkAdd(rows);
    const { result } = await start();

    // Act
    const response = await result.current.signOut();

    // Assert
    expect(response).toMatchObject({ blocked: 'pending', guidance: { kind } });
    expectNoSignOut();
  });

  it('restricts provider review to both verified identifiers and rechecks ownership', async () => {
    // Arrange
    const terminalOutboxId = await db.sync_outbox.add(conflict);
    const { result } = await start();

    // Act
    const response = await result.current.signOut();
    if (!response.blocked) throw new Error('Expected a blocked attempt');
    await db.sync_outbox.add({ ...upload, payload: { ...receipt, user_id: other.user.id } });

    // Assert
    expect(response.guidance).toEqual({ kind: 'provider', terminalOutboxId, stagedProviderId: provider.id });
    await expect(response.checkAgain()).resolves.toEqual({ kind: 'uncertain' });
    expectNoSignOut();
  });

  it('keeps the warning when a queued session no longer has a local receipt', async () => {
    // Arrange
    await db.sessions.clear();
    await db.sync_outbox.add(upload);
    const { result } = await start();

    // Act
    const response = await result.current.signOut();

    // Assert
    expect(response).toMatchObject({ blocked: 'pending', guidance: { kind: 'missing' } });
    expectNoSignOut();
  });

  it.each([1, 2] as const)('starts a fresh attempt after cancelling outstanding read %i', async number => {
    // Arrange
    const { result } = await start();
    const { reads, release } = holdRead(number);
    const controller = new AbortController();
    const first = result.current.signOut({ signal: controller.signal, onExecuting: vi.fn() });
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(number));

    // Act
    controller.abort();
    await db.sync_outbox.add(upload);
    const second = result.current.signOut();
    expect(result.current.signOut()).toBe(second);
    expect(reads).toHaveBeenCalledTimes(number);
    release([]);
    await first;
    const response = await second;

    // Assert
    expect(response.blocked).toBe('pending');
    if (!response.blocked) throw new Error('Expected the new receipt to block sign-out');
    await db.sync_outbox.clear();
    await expect(response.checkAgain()).resolves.toEqual({ kind: 'empty' });
    expectNoSignOut();
  });

  it.each(['due', 'older', 'mixed', 'delayed'])('checks a %s overlap repair against replay ordering', async mode => {
    // Arrange
    const terminal = {
      ...createSyncOutboxEntry('charging_plans', 'INSERT', plan, timestamp), ...failure,
      last_error: 'Paid tariff validity overlaps with another active paid tariff for this provider',
    };
    const delayed = new Date('2099-01-01');
    const repair = {
      ...createSyncOutboxEntry('charging_plans', 'UPDATE', plan, timestamp), ...failure,
      next_attempt_at: mode === 'delayed' ? delayed : timestamp,
    };
    await db.sync_outbox.bulkAdd([
      ...(mode === 'mixed' ? [{ ...terminal, next_attempt_at: delayed }] : []),
      ...(mode === 'older' ? [repair, terminal] : [terminal, repair]),
      createSyncOutboxEntry('provider_plan_selections', 'INSERT', selection, timestamp),
    ]);
    const { result } = await start();

    // Act
    const response = await result.current.signOut();

    // Assert
    expect(response).toMatchObject({ blocked: 'pending', guidance: { kind: mode === 'due' ? 'retry' : 'overlap' } });
    expectNoSignOut();
  });

  it('can cancel while the final queue read is outstanding', async () => {
    // Arrange
    const { result } = await start();
    const { reads, release } = holdRead(2);
    const controller = new AbortController();
    const onExecuting = vi.fn();

    // Act
    const attempt = result.current.signOut({ signal: controller.signal, onExecuting });
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    controller.abort();
    release([]);
    await attempt;

    // Assert
    expectNoSignOut();
    expect(onExecuting).not.toHaveBeenCalled();
    expect(await db.sessions.get(receipt.id)).toEqual(receipt);
  });

  it('rechecks without signing out, even after recovery, and rejects stale owner results', async () => {
    // Arrange
    const { result } = await start();
    auth.getSession.mockRejectedValueOnce(new Error('private'));
    const attempt = await result.current.signOut();
    if (!attempt.blocked) throw new Error('Expected a blocked attempt');

    // Act
    await db.sync_outbox.add(upload);
    await expect(attempt.checkAgain()).resolves.toMatchObject({ kind: 'pending' });
    await db.sync_outbox.clear();
    await expect(attempt.checkAgain()).resolves.toEqual({ kind: 'empty' });
    act(() => auth.onAuthStateChange.mock.calls[0][0]('SIGNED_IN', other));

    // Assert
    await expect(attempt.checkAgain()).resolves.toEqual({ kind: 'uncertain' });
    expectNoSignOut();
    expect(await db.sessions.get(receipt.id)).toEqual(receipt);
  });

  it('requires a new explicit attempt after the queue empties, then drains and clears once', async () => {
    // Arrange
    const { result } = await start();
    await db.sync_outbox.add(upload);
    await expect(result.current.signOut()).resolves.toMatchObject({ blocked: 'pending' });
    await db.sync_outbox.clear();
    expectNoSignOut();
    const reads = vi.spyOn(db.sync_outbox, 'toArray');
    let drained!: () => void;
    dispose.mockImplementationOnce(() => new Promise<void>((resolve) => { drained = resolve; }));

    // Act
    const attempt = result.current.signOut();
    await waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    expect(result.current.signOut()).toBe(attempt);
    expect(clearLocalUserData).not.toHaveBeenCalled();
    expect(auth.signOut).toHaveBeenCalledTimes(mode === 'production' ? 1 : 0);
    const response = await act(async () => {
      drained();
      return attempt;
    });

    // Assert
    expect(response).toEqual({ error: null });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(auth.signOut).toHaveBeenCalledExactlyOnceWith();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(clearLocalUserData).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledBefore(vi.mocked(clearLocalUserData));
    if (mode === 'production') expect(auth.signOut).toHaveBeenCalledBefore(dispose);
    else expect(clearLocalUserData).toHaveBeenCalledBefore(auth.signOut);
    expect(await snapshot()).toEqual([[], [], [], [], [], []]);
  });

  it.each(['returned', 'rejected'])('retains the existing behavior for a %s SDK error', async (kind) => {
    // Arrange
    const { result } = await start();
    const before = await snapshot();
    const failure = new Error('SDK unavailable');
    if (kind === 'returned') auth.signOut.mockResolvedValueOnce({ error: failure });
    else auth.signOut.mockRejectedValueOnce(failure);

    // Act
    const attempt = result.current.signOut();

    // Assert
    if (kind === 'rejected' && mode === 'production') await expect(attempt).rejects.toBe(failure);
    else await expect(attempt).resolves.toMatchObject({ error: { message: failure.message } });
    expect(auth.signOut).toHaveBeenCalledExactlyOnceWith();
    if (mode === 'production') {
      expect(dispose).not.toHaveBeenCalled();
      expect(clearLocalUserData).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    } else {
      expect(dispose).toHaveBeenCalledBefore(vi.mocked(clearLocalUserData));
      expect(clearLocalUserData).toHaveBeenCalledBefore(auth.signOut);
      expect(await snapshot()).toEqual([[], [], [], [], [], []]);
      expect(result.current.user?.id).toBe(owner);
    }
    await db.sync_outbox.add(upload);
    await expect(result.current.signOut()).resolves.toMatchObject({ blocked: 'pending' });
    expect(auth.signOut).toHaveBeenCalledTimes(1);
  });

  it('stops before clearing when runtime disposal rejects', async () => {
    // Arrange
    const { result } = await start();
    const before = await snapshot();
    dispose.mockRejectedValueOnce(new Error('Disposal failed'));

    // Act
    const response = await result.current.signOut();

    // Assert
    expect(response.error?.message).toBe('Disposal failed');
    expect(auth.signOut).toHaveBeenCalledTimes(mode === 'production' ? 1 : 0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(clearLocalUserData).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('preserves atomic rollback and stops at a cleanup error', async () => {
    // Arrange
    const { result } = await start();
    const before = await snapshot();
    vi.spyOn(db.provider_reconciliations, 'clear').mockRejectedValueOnce(new Error('Cleanup failed'));

    // Act
    const response = await result.current.signOut();

    // Assert
    expect(response.error?.message).toBe('Cleanup failed');
    expect(dispose).toHaveBeenCalledBefore(vi.mocked(clearLocalUserData));
    expect(await snapshot()).toEqual(before);
    if (mode === 'production') expect(auth.signOut).toHaveBeenCalledBefore(dispose);
    else {
      expect(auth.signOut).not.toHaveBeenCalled();
      expect(result.current.user?.id).toBe(owner);
    }
  });

  /** Starts a sign-out whose SDK call stalls, then lets the whole time limit pass. */
  async function stallPastLimit() {
    const { result } = await start();
    const sdk = holdSdkSignOut();
    fakeTimeouts();
    const onSettled = vi.fn();
    const attempt = result.current.signOut();
    void attempt.then(onSettled);
    await sdk.called;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    return { result, sdk, attempt, onSettled };
  }

  it.runIf(mode === 'production')('releases a stalled SDK sign-out after 10 seconds without cleanup', async () => {
    // Arrange
    const { result } = await start();
    const before = await snapshot();
    const sdk = holdSdkSignOut();
    fakeTimeouts();
    const onSettled = vi.fn();

    // Act
    const attempt = result.current.signOut();
    void attempt.then(onSettled);
    await sdk.called;
    await act(() => vi.advanceTimersByTimeAsync(9_999));
    const settledEarly = onSettled.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(1));

    // Assert
    expect(settledEarly).toBe(0);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith({ error: { message: expect.any(String) } });
    expect(dispose).not.toHaveBeenCalled();
    expect(clearLocalUserData).not.toHaveBeenCalled();
    expect(result.current.user?.id).toBe(owner);
    vi.useRealTimers();
    expect(await snapshot()).toEqual(before);
  });

  it.runIf(mode === 'production')('never cleans up when the SDK succeeds after the limit', async () => {
    // Arrange
    const { sdk, onSettled } = await stallPastLimit();
    expect(onSettled).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await db.sync_outbox.add(upload);
    const before = await snapshot();

    // Act
    await act(async () => {
      sdk.resolve({ error: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Assert
    expect(dispose).not.toHaveBeenCalled();
    expect(clearLocalUserData).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
    expect(await db.sync_outbox.toArray()).toMatchObject([upload]);
  });

  it.runIf(mode === 'production')('ignores an SDK rejection that arrives after the limit', async () => {
    // Arrange: Vitest fails the run on any unhandled rejection.
    const { sdk, onSettled } = await stallPastLimit();
    expect(onSettled).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    const before = await snapshot();

    // Act
    await act(async () => {
      sdk.reject(new Error('Late SDK failure'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Assert
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    expect(clearLocalUserData).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it.runIf(mode === 'production')('rechecks on a new attempt after a timeout and cleans up once', async () => {
    // Arrange
    const { result, sdk, attempt, onSettled } = await stallPastLimit();
    expect(onSettled).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    const reads = vi.spyOn(db.sync_outbox, 'toArray');

    // Act
    const next = result.current.signOut();
    const response = await act(() => next);
    await act(async () => {
      sdk.resolve({ error: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Assert
    expect(next).not.toBe(attempt);
    expect(response).toEqual({ error: null });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(auth.signOut).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(clearLocalUserData).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual([[], [], [], [], [], []]);
  });

  it.runIf(mode === 'production')('leaves no timer behind after a normal sign-out', async () => {
    // Arrange
    const { result } = await start();
    const sdk = holdSdkSignOut();
    fakeTimeouts();

    // Act
    const attempt = result.current.signOut();
    await sdk.called;
    const pendingDuringCall = vi.getTimerCount();
    const response = await act(async () => {
      sdk.resolve({ error: null });
      return attempt;
    });

    // Assert
    expect(response).toEqual({ error: null });
    expect(pendingDuringCall).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
