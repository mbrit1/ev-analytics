import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { prepareSession, saveSession, type ChargingSession } from '../../charging-sessions';
import { supabase } from '../../../infra/supabase';
import { useSyncStatus } from '../hooks/useSyncStatus';
import { initialSync, processOutbox } from './syncEngine';
import { db } from '../../../infra/db';
import type { SyncPayload } from '../../../infra/db';
import type { InitialSyncResult } from '../model/types';
import {
  startSyncRuntime,
  createDefaultSyncRuntimeDeps,
  getSyncRuntimeHydrationSnapshot,
  retryActiveSyncRuntime,
  runSyncRuntimeExclusive,
  type SyncRuntimeDeps,
  type SyncEngineModule
} from './syncRuntime';

vi.mock('../../../infra/supabase', () => ({ supabase: { from: vi.fn() } }));

const readyHydrationResult: InitialSyncResult = {
  providers: { status: 'ready' },
  charging_plans: { status: 'ready' },
  sessions: { status: 'ready' },
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, resolve, reject };
};

const installQueuedWebLocks = (): void => {
  const pendingByName = new Map<string, Promise<void>>();

  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (
        name: string,
        optionsOrCallback: unknown,
        callbackArgument?: (lock: { name: string }) => unknown,
      ): Promise<unknown> => {
        const callback = typeof optionsOrCallback === 'function'
          ? optionsOrCallback as (lock: { name: string }) => unknown
          : callbackArgument;
        const runCallback = (): Promise<unknown> => Promise.resolve(callback?.({ name }));
        const previous = pendingByName.get(name);
        const result = previous ? previous.then(runCallback) : runCallback();
        pendingByName.set(name, result.then(() => undefined, () => undefined));
        return result;
      },
    },
  });
};

/**
 * Test suite for the sync runtime orchestrator.
 *
 * Verifies auth-gated startup ordering, browser and outbox triggers, reentrancy
 * protection, rerun semantics, and resilient behavior after failures.
 */
describe('syncRuntime', () => {
  let addOnlineListener: SyncRuntimeDeps['addOnlineListener'];
  let addVisibleListener: SyncRuntimeDeps['addVisibleListener'];
  let subscribeOutboxCreates: SyncRuntimeDeps['subscribeOutboxCreates'];
  let triggerOnline: (() => void) | undefined;
  let triggerOutboxCreate: (() => void) | undefined;
  let triggerVisible: (() => void) | undefined;
  let unsubscribeVisible: () => void;
  let unsubscribeVisibleCount: number;
  let unsubscribeOnline: () => void;
  let unsubscribeOutbox: () => void;
  let unsubscribeOnlineCount: number;
  let unsubscribeOutboxCount: number;
  let originalLocksDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
    installQueuedWebLocks();
    triggerOnline = undefined;
    triggerOutboxCreate = undefined;
    unsubscribeOnlineCount = 0;
    unsubscribeOutboxCount = 0;
    triggerVisible = undefined;
    unsubscribeVisibleCount = 0;
    unsubscribeVisible = () => {
      unsubscribeVisibleCount += 1;
    };
    addVisibleListener = vi.fn((listener: () => void) => {
      triggerVisible = listener;
      return unsubscribeVisible;
    });
    unsubscribeOnline = () => {
      unsubscribeOnlineCount += 1;
    };
    unsubscribeOutbox = () => {
      unsubscribeOutboxCount += 1;
    };

    addOnlineListener = vi.fn((listener: () => void) => {
      triggerOnline = listener;
      return unsubscribeOnline;
    });

    subscribeOutboxCreates = vi.fn((listener: () => void) => {
      triggerOutboxCreate = listener;
      return unsubscribeOutbox;
    });
  });

  afterEach(() => {
    if (originalLocksDescriptor) {
      Object.defineProperty(navigator, 'locks', originalLocksDescriptor);
    } else {
      Reflect.deleteProperty(navigator, 'locks');
    }
    vi.clearAllMocks();
  });

  const createDeps = (engine: SyncEngineModule, logger: Pick<Console, 'error'> = { error: vi.fn() }) => {
    const loadSyncEngine = vi.fn(async () => engine);

    const deps: SyncRuntimeDeps = {
      loadSyncEngine,
      addOnlineListener,
      addVisibleListener,
      subscribeOutboxCreates,
      logger
    };

    return { deps, loadSyncEngine };
  };

  it('runs initialSync before processOutbox when authenticated', async () => {
    // Arrange: Capture call ordering between hydration and outbox processing.
    const callOrder: string[] = [];
    const { deps } = createDeps({
      initialSync: vi.fn(async () => {
        callOrder.push('initialSync');
        return readyHydrationResult;
      }),
      processOutbox: vi.fn(async () => {
        callOrder.push('processOutbox');
      })
    });

    // Act: Start the authenticated runtime and wait one microtask turn.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    dispose();

    // Assert: Initial hydration runs first, then outbox processing.
    expect(callOrder).toEqual(['initialSync', 'processOutbox']);
  });

  it('publishes isolated table hydration failures for UI consumers', async () => {
    // Arrange: Return a failed session hydration alongside successful tariff data.
    const { deps } = createDeps({
      initialSync: vi.fn(async () => ({
        ...readyHydrationResult,
        sessions: { status: 'failed', failureKind: 'invalid_data' } as const,
      })),
      processOutbox: vi.fn(async () => undefined),
    });

    // Act: Run the authenticated startup hydration.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => {
      expect(getSyncRuntimeHydrationSnapshot('user-1').sessions).toEqual({
        status: 'failed',
        failureKind: 'invalid_data',
      });
    });

    // Assert: Successful tables remain independently ready.
    expect(getSyncRuntimeHydrationSnapshot('user-1').charging_plans).toEqual({ status: 'ready' });
    await dispose();
  });

  it('retries failed hydration explicitly and clears the failure only after success', async () => {
    // Arrange: Fail the first session hydration and succeed on retry.
    const initialSync = vi
      .fn<() => Promise<InitialSyncResult>>()
      .mockResolvedValueOnce({
        ...readyHydrationResult,
        sessions: { status: 'failed', failureKind: 'network' },
      })
      .mockResolvedValueOnce(readyHydrationResult);
    const { deps } = createDeps({
      initialSync,
      processOutbox: vi.fn(async () => undefined),
    });
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => {
      expect(getSyncRuntimeHydrationSnapshot('user-1').sessions.status).toBe('failed');
    });

    // Act: Request an explicit retry from the user-facing action.
    retryActiveSyncRuntime();

    // Assert: The retry reruns hydration and publishes the successful result.
    await vi.waitFor(() => {
      expect(initialSync).toHaveBeenCalledTimes(2);
      expect(getSyncRuntimeHydrationSnapshot('user-1').sessions).toEqual({ status: 'ready' });
    });
    await dispose();
  });

  it('resets hydration state after the authenticated runtime is disposed', async () => {
    // Arrange: Complete an authenticated hydration pass.
    const { deps } = createDeps({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox: vi.fn(async () => undefined),
    });
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => {
      expect(getSyncRuntimeHydrationSnapshot('user-1').sessions).toEqual({ status: 'ready' });
    });

    // Act: Dispose the runtime when the authenticated session ends.
    await dispose();

    // Assert: A later user cannot observe the previous hydration outcome.
    expect(getSyncRuntimeHydrationSnapshot('user-1')).toEqual({
      providers: { status: 'idle' },
      charging_plans: { status: 'idle' },
      sessions: { status: 'idle' },
    });
  });

  it('triggers processOutbox on online event after initial run', async () => {
    // Arrange: Start with successful startup sync.
    const processOutbox = vi.fn(async () => undefined);
    const { deps } = createDeps({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox
    });

    // Act: Start runtime, then simulate connectivity restoration.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    triggerOnline?.();
    await vi.waitFor(() => {
      expect(processOutbox).toHaveBeenCalledTimes(2);
    });
    await dispose();

    // Assert: One startup call plus one online-triggered call.
    expect(processOutbox).toHaveBeenCalledTimes(2);
  });

  it('triggers processOutbox when a new outbox entry is created', async () => {
    // Arrange: Start with successful startup sync.
    const processOutbox = vi.fn(async () => undefined);
    const { deps } = createDeps({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox
    });

    // Act: Start runtime, then simulate a new outbox queue insertion.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    triggerOutboxCreate?.();
    await vi.waitFor(() => {
      expect(processOutbox).toHaveBeenCalledTimes(2);
    });
    await dispose();

    // Assert: Startup plus outbox-driven trigger.
    expect(processOutbox).toHaveBeenCalledTimes(2);
  });

  it('triggers processOutbox after outbox commit when using default Dexie subscription', async () => {
    // Arrange: Use the real default outbox subscription and clear local state.
    await db.sync_outbox.clear();
    const processOutbox = vi.fn(async () => {
      const [oldestItem] = await db.sync_outbox.orderBy('timestamp').toArray();
      if (oldestItem?.id !== undefined) {
        await db.sync_outbox.delete(oldestItem.id);
      }
    });
    const deps: SyncRuntimeDeps = {
      ...createDefaultSyncRuntimeDeps(),
      loadSyncEngine: vi.fn(async () => ({
        initialSync: vi.fn(async () => readyHydrationResult),
        processOutbox
      })),
      logger: { error: vi.fn() }
    };

    // Act: Start runtime, then insert a new outbox item.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    expect(processOutbox).toHaveBeenCalledTimes(1);

    await db.sync_outbox.add({
      table_name: 'sessions',
      action: 'INSERT',
      payload: { id: 'post-commit' } as SyncPayload,
      timestamp: new Date()
    });

    await vi.waitFor(async () => {
      expect(await db.sync_outbox.count()).toBe(0);
    });
    dispose();

    // Assert: A post-create run occurs and processes the committed queue item.
    expect(processOutbox).toHaveBeenCalledTimes(2);
  });

  it('prevents parallel runs and performs exactly one rerun when retriggered in-flight', async () => {
    // Arrange: Keep processOutbox pending to simulate an active sync run.
    let release: (() => void) | undefined;
    const processOutbox = vi.fn(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    const { deps } = createDeps({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox
    });

    // Act: Start runtime, retrigger twice while first run is still active.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    triggerOnline?.();
    triggerOutboxCreate?.();
    expect(processOutbox).toHaveBeenCalledTimes(1);

    // Finish the first run, then allow one rerun to start.
    release?.();
    await vi.waitFor(() => {
      expect(processOutbox).toHaveBeenCalledTimes(2);
    });
    release?.();
    await dispose();

    // Assert: Exactly one additional run executes after the in-flight run.
    expect(processOutbox).toHaveBeenCalledTimes(2);
  });

  it('waits for an active cooperative outbox pass before entering recovery exclusivity', async () => {
    // Arrange: Hold the current runtime's cooperative upload after it starts.
    const activePass = createDeferred<void>();
    let receivedSignal: AbortSignal | undefined;
    const processOutbox = vi.fn((options?: { signal?: AbortSignal }) => {
      receivedSignal = options?.signal;
      return activePass.promise;
    });
    const { deps } = createDeps({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox,
    });
    const exclusiveCallback = vi.fn(async () => undefined);
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);

    try {
      await vi.waitFor(() => {
        expect(processOutbox).toHaveBeenCalledTimes(1);
      });

      // Act: Request recovery exclusion without using abort as a quiescence proof.
      const exclusiveWork = runSyncRuntimeExclusive(exclusiveCallback);
      await Promise.resolve();

      // Assert: The in-flight upload remains active and exclusive work waits.
      expect(receivedSignal?.aborted).toBe(false);
      expect(exclusiveCallback).not.toHaveBeenCalled();

      activePass.resolve();
      await exclusiveWork;

      // Assert: The callback can enter only after the cooperative pass settles.
      expect(exclusiveCallback).toHaveBeenCalledTimes(1);
    } finally {
      activePass.resolve();
      await dispose();
    }
  });

  it('holds the shared lock across initialSync, outbox, and coalesced triggers in another runtime', async () => {
    // Arrange: Hold recovery exclusivity before a second runtime starts.
    const releaseExclusive = createDeferred<void>();
    const exclusiveCallback = vi.fn(async () => releaseExclusive.promise);
    const exclusiveWork = runSyncRuntimeExclusive(exclusiveCallback);
    let triggerSecondOnline: (() => void) | undefined;
    let triggerSecondOutbox: (() => void) | undefined;
    const secondInitialSync = vi.fn(async () => readyHydrationResult);
    const secondProcessOutbox = vi.fn(async () => undefined);
    const secondDeps: SyncRuntimeDeps = {
      loadSyncEngine: vi.fn(async () => ({
        initialSync: secondInitialSync,
        processOutbox: secondProcessOutbox,
      })),
      addOnlineListener: (listener) => {
        triggerSecondOnline = listener;
        return () => undefined;
      },
      addVisibleListener: () => () => undefined,
      subscribeOutboxCreates: (listener) => {
        triggerSecondOutbox = listener;
        return () => undefined;
      },
      logger: { error: vi.fn() },
    };

    await vi.waitFor(() => {
      expect(exclusiveCallback).toHaveBeenCalledTimes(1);
    });
    const disposeSecond = startSyncRuntime({ userId: 'user-1' }, secondDeps);

    try {
      // Act: Request two second-runtime passes while recovery owns the database lock.
      triggerSecondOnline?.();
      triggerSecondOutbox?.();
      await Promise.resolve();

      // Assert: The database-scoped lock has no user component, so no write cycle starts.
      expect(secondInitialSync).not.toHaveBeenCalled();
      expect(secondProcessOutbox).not.toHaveBeenCalled();

      releaseExclusive.resolve();
      await exclusiveWork;

      // Assert: The queued startup and triggers collapse into one normal sync after release.
      await vi.waitFor(() => {
        expect(secondInitialSync).toHaveBeenCalledTimes(1);
        expect(secondProcessOutbox).toHaveBeenCalledTimes(1);
      });
    } finally {
      releaseExclusive.resolve();
      await exclusiveWork;
      await disposeSecond();
    }
  });

  it('releases recovery exclusivity after a throwing callback and cancels a disposed queued runtime', async () => {
    // Arrange: Make the first exclusive callback fail, then hold a second callback.
    const failure = new Error('recovery failed');
    const releaseExclusive = createDeferred<void>();
    const secondExclusiveCallback = vi.fn(async () => releaseExclusive.promise);
    const queuedInitialSync = vi.fn(async () => readyHydrationResult);
    const queuedProcessOutbox = vi.fn(async () => undefined);
    const { deps } = createDeps({
      initialSync: queuedInitialSync,
      processOutbox: queuedProcessOutbox,
    });

    // Act: Throw from one callback, then queue and dispose a runtime behind the next one.
    await expect(runSyncRuntimeExclusive(async () => {
      throw failure;
    })).rejects.toThrow(failure);
    const exclusiveWork = runSyncRuntimeExclusive(secondExclusiveCallback);
    await vi.waitFor(() => {
      expect(secondExclusiveCallback).toHaveBeenCalledTimes(1);
    });
    const disposeQueued = startSyncRuntime({ userId: 'user-1' }, deps);
    const queuedDisposal = disposeQueued();
    releaseExclusive.resolve();
    await exclusiveWork;
    await queuedDisposal;

    // Assert: The thrown callback released the lock and disposal prevented queued writes.
    expect(queuedInitialSync).not.toHaveBeenCalled();
    expect(queuedProcessOutbox).not.toHaveBeenCalled();
  });

  it('does not fall back to unlocked synchronization when Web Locks are unavailable', async () => {
    // Arrange: Remove the browser capability required for cooperative exclusion.
    Reflect.deleteProperty(navigator, 'locks');
    const logger = { error: vi.fn() };
    const processOutbox = vi.fn(async () => undefined);
    const { deps } = createDeps({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox,
    }, logger);

    // Act: Start authenticated synchronization without a supported lock manager.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => {
      expect(logger.error).toHaveBeenCalledWith(
        'Sync exclusion is unavailable:',
        expect.objectContaining({ name: 'SyncExclusionUnavailableError' }),
      );
    });
    await dispose();

    // Assert: The runtime reports the unsupported capability and performs no unlocked writes.
    expect(processOutbox).not.toHaveBeenCalled();
  });

  it('aborts an active outbox pass and drops its queued rerun on dispose', async () => {
    // Arrange: Keep the startup outbox pass pending and capture its lifecycle signal.
    let resolveOutbox: (() => void) | undefined;
    let receivedSignal: AbortSignal | undefined;
    const processOutbox = vi.fn((options?: { signal?: AbortSignal }) => {
      receivedSignal = options?.signal;
      return new Promise<void>((resolve) => {
        resolveOutbox = resolve;
      });
    });
    const { deps } = createDeps({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox
    });

    // Act: Queue a rerun, dispose the active pass, then release its remote work.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => {
      expect(processOutbox).toHaveBeenCalledTimes(1);
    });
    triggerOnline?.();
    const disposalPromise = dispose();
    expect(receivedSignal?.aborted).toBe(true);
    resolveOutbox?.();
    await disposalPromise;

    // Assert: The disposed runtime never starts the coalesced follow-up pass.
    expect(processOutbox).toHaveBeenCalledTimes(1);
  });

  it('does not run when unauthenticated', async () => {
    // Arrange: Provide no-op sync dependencies.
    const loadSyncEngine = vi.fn(async () => ({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox: vi.fn(async () => undefined)
    }));
    const deps: SyncRuntimeDeps = {
      loadSyncEngine,
      addOnlineListener,
      addVisibleListener,
      subscribeOutboxCreates,
      logger: { error: vi.fn() }
    };

    // Act: Start runtime without auth and then trigger events.
    const dispose = startSyncRuntime({ userId: undefined }, deps);
    triggerOnline?.();
    triggerOutboxCreate?.();
    await Promise.resolve();
    dispose();

    // Assert: Runtime remains inactive and does not subscribe to triggers.
    expect(addOnlineListener).not.toHaveBeenCalled();
    expect(subscribeOutboxCreates).not.toHaveBeenCalled();
    expect(loadSyncEngine).not.toHaveBeenCalled();
  });

  it('loads syncEngine once on authenticated startup and executes engine functions', async () => {
    // Arrange: Provide a lazy loader returning mock engine functions.
    const initialSync = vi.fn(async () => readyHydrationResult);
    const processOutbox = vi.fn(async () => undefined);
    const loadSyncEngine = vi.fn(async () => ({
      initialSync,
      processOutbox
    }));
    const deps: SyncRuntimeDeps = {
      loadSyncEngine,
      addOnlineListener,
      addVisibleListener,
      subscribeOutboxCreates,
      logger: { error: vi.fn() }
    };

    // Act: Start authenticated runtime and trigger additional reruns.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    triggerOnline?.();
    triggerOutboxCreate?.();
    await vi.waitFor(() => {
      expect(processOutbox).toHaveBeenCalledTimes(2);
    });
    await dispose();

    // Assert: Engine loader runs once and returned functions are executed.
    expect(loadSyncEngine).toHaveBeenCalledTimes(1);
    expect(initialSync).toHaveBeenCalledTimes(1);
    expect(processOutbox).toHaveBeenCalledTimes(2);
  });

  it('does not execute engine functions when disposed before loader resolves', async () => {
    // Arrange: Keep sync engine loader pending until runtime is disposed.
    let resolveLoader: ((engine: SyncEngineModule) => void) | undefined;
    const initialSync = vi.fn(async () => readyHydrationResult);
    const processOutbox = vi.fn(async () => undefined);
    const loadSyncEngine = vi.fn(
      () =>
        new Promise<SyncEngineModule>(resolve => {
          resolveLoader = resolve;
        })
    );
    const deps: SyncRuntimeDeps = {
      loadSyncEngine,
      addOnlineListener,
      addVisibleListener,
      subscribeOutboxCreates,
      logger: { error: vi.fn() }
    };

    // Act: Start runtime, dispose while loader is pending, then resolve loader.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    dispose();
    resolveLoader?.({ initialSync, processOutbox });
    await Promise.resolve();
    await Promise.resolve();

    // Assert: No sync engine function executes after dispose race.
    expect(initialSync).not.toHaveBeenCalled();
    expect(processOutbox).not.toHaveBeenCalled();
  });

  it('does not start outbox processing when disposed during initial hydration', async () => {
    // Arrange: Keep initial hydration pending after the engine has loaded.
    let resolveInitialSync: ((result: InitialSyncResult) => void) | undefined;
    let receivedSignal: AbortSignal | undefined;
    const initialSync = vi.fn((options?: { signal?: AbortSignal }) => {
      receivedSignal = options?.signal;
      return new Promise<InitialSyncResult>((resolve) => {
        resolveInitialSync = resolve;
      });
    });
    const processOutbox = vi.fn(async () => undefined);
    const { deps } = createDeps({ initialSync, processOutbox });

    // Act: Dispose the runtime while hydration is active, then resolve it.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => {
      expect(initialSync).toHaveBeenCalledTimes(1);
    });
    const disposalPromise = dispose();
    expect(receivedSignal?.aborted).toBe(true);
    resolveInitialSync?.(readyHydrationResult);
    await disposalPromise;

    // Assert: Disposal after engine load prevents the subsequent outbox phase.
    expect(processOutbox).not.toHaveBeenCalled();
  });

  it('logs loader failures and retries loading on later trigger', async () => {
    // Arrange: Fail first engine load and succeed on a later trigger.
    const logger = { error: vi.fn() };
    const initialSync = vi.fn(async () => readyHydrationResult);
    const processOutbox = vi.fn(async () => undefined);
    const loadSyncEngine = vi
      .fn<() => Promise<SyncEngineModule>>()
      .mockRejectedValueOnce(new Error('loader failed'))
      .mockResolvedValueOnce({ initialSync, processOutbox });
    const deps: SyncRuntimeDeps = {
      loadSyncEngine,
      addOnlineListener,
      addVisibleListener,
      subscribeOutboxCreates,
      logger
    };

    // Act: Start runtime, then retrigger after the failed initial load.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    triggerOnline?.();
    await vi.waitFor(() => {
      expect(processOutbox).toHaveBeenCalledTimes(1);
    });
    await dispose();

    // Assert: Failure is logged and next trigger retries loader successfully.
    expect(logger.error).toHaveBeenCalledWith('Loading sync engine failed:', expect.any(Error));
    expect(loadSyncEngine).toHaveBeenCalledTimes(2);
    expect(initialSync).toHaveBeenCalledTimes(1);
    expect(processOutbox).toHaveBeenCalledTimes(1);
  });

  it('logs initialSync errors and still attempts processOutbox', async () => {
    // Arrange: Fail initial hydration but keep outbox processing successful.
    const logger = { error: vi.fn() };
    const processOutbox = vi.fn(async () => undefined);
    const { deps } = createDeps(
      {
        initialSync: vi.fn(async () => {
          throw new Error('initial failed');
        }),
        processOutbox
      },
      logger
    );

    // Act: Start runtime and let startup complete.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => {
      expect(processOutbox).toHaveBeenCalledTimes(1);
    });
    await dispose();

    // Assert: Initial failure is logged and outbox processing still runs.
    expect(logger.error).toHaveBeenCalledWith('Initial sync failed:', expect.any(Error));
    expect(processOutbox).toHaveBeenCalledTimes(1);
  });

  it('retries initialSync on a later trigger after an initial failure', async () => {
    // Arrange: Fail first hydration, then succeed on the next trigger.
    const initialSync = vi
      .fn<() => Promise<InitialSyncResult>>()
      .mockRejectedValueOnce(new Error('transient initial sync failure'))
      .mockResolvedValueOnce(readyHydrationResult);
    const { deps } = createDeps({
      initialSync,
      processOutbox: vi.fn(async () => undefined)
    });

    // Act: Start runtime, then trigger a second run via online event.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    triggerOnline?.();
    await vi.waitFor(() => {
      expect(initialSync).toHaveBeenCalledTimes(2);
    });
    await dispose();

    // Assert: Initial sync is attempted again on a later trigger.
    expect(initialSync).toHaveBeenCalledTimes(2);
  });

  it('logs processOutbox errors and retries on later triggers', async () => {
    // Arrange: Fail the first outbox run, succeed the second.
    const logger = { error: vi.fn() };
    const processOutbox = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('flush failed'))
      .mockResolvedValueOnce(undefined);
    const { deps } = createDeps(
      {
        initialSync: vi.fn(async () => readyHydrationResult),
        processOutbox
      },
      logger
    );

    // Act: Start runtime, then retrigger via online event.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    await Promise.resolve();
    triggerOnline?.();
    await vi.waitFor(() => {
      expect(processOutbox).toHaveBeenCalledTimes(2);
    });
    await dispose();

    // Assert: First failure is logged and later trigger executes again.
    expect(logger.error).toHaveBeenCalledWith('Outbox processing failed:', expect.any(Error));
    expect(processOutbox).toHaveBeenCalledTimes(2);
  });

  it('pulls again and then replays the outbox when the app becomes visible', async () => {
    // Arrange: Complete a ready hydration and record the order of later phases.
    const callOrder: string[] = [];
    const signals: AbortSignal[] = [];
    const initialSync = vi.fn(async (options: { signal?: AbortSignal }) => {
      callOrder.push('initialSync');
      signals.push(options.signal!);
      return readyHydrationResult;
    });
    const processOutbox = vi.fn(async () => {
      callOrder.push('processOutbox');
    });
    const { deps } = createDeps({ initialSync, processOutbox });
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(1));

    // Act: The user reopens the app.
    triggerVisible?.();

    // Assert: A full pass runs on the same, still active runtime.
    await vi.waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(2));
    expect(callOrder).toEqual(['initialSync', 'processOutbox', 'initialSync', 'processOutbox']);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    await dispose();
  });

  it('coalesces becoming visible during a pass into one rerun without aborting it', async () => {
    // Arrange: Hold the first outbox pass open.
    const firstPass = createDeferred<void>();
    let activeSignal: AbortSignal | undefined;
    const initialSync = vi.fn(async () => readyHydrationResult);
    const processOutbox = vi.fn(async (options: { signal?: AbortSignal }) => {
      activeSignal ??= options.signal;
      await firstPass.promise;
    });
    const { deps } = createDeps({ initialSync, processOutbox });
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(1));

    // Act: The app becomes visible twice while the pass is in flight.
    triggerVisible?.();
    triggerVisible?.();
    await Promise.resolve();

    // Assert: Nothing runs in parallel, then exactly one full rerun follows.
    expect(initialSync).toHaveBeenCalledTimes(1);
    expect(processOutbox).toHaveBeenCalledTimes(1);
    expect(activeSignal?.aborted).toBe(false);
    firstPass.resolve();
    await vi.waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(initialSync).toHaveBeenCalledTimes(2);
    expect(processOutbox).toHaveBeenCalledTimes(2);
    await dispose();
  });

  it('waits for the online event before pulling when the app becomes visible offline', async () => {
    // Arrange: Complete a ready hydration, then lose connectivity.
    const initialSync = vi.fn(async () => readyHydrationResult);
    const processOutbox = vi.fn(async () => undefined);
    const { deps } = createDeps({ initialSync, processOutbox });
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await vi.waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(1));
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);

    try {
      // Act: Reopen the app without a connection.
      triggerVisible?.();
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Assert: No request is made while offline.
      expect(initialSync).toHaveBeenCalledTimes(1);
      expect(processOutbox).toHaveBeenCalledTimes(1);

      // Act: Connectivity returns.
      onLine.mockReturnValue(true);
      triggerOnline?.();

      // Assert: The deferred pull runs before the replay.
      await vi.waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(2));
      expect(initialSync).toHaveBeenCalledTimes(2);
      expect(initialSync.mock.invocationCallOrder[1])
        .toBeLessThan(processOutbox.mock.invocationCallOrder[1]);
    } finally {
      onLine.mockRestore();
      await dispose();
    }
  });

  it('reports only visible visibility changes from the default listener until cleanup', () => {
    // Arrange: Subscribe through the production dependency.
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const listener = vi.fn();
    const unsubscribe = createDefaultSyncRuntimeDeps().addVisibleListener(listener);
    const change = () => document.dispatchEvent(new Event('visibilitychange'));

    try {
      // Act: Hide, show, then clean up and show again.
      change();
      const callsWhileHidden = listener.mock.calls.length;
      visibility.mockReturnValue('visible');
      change();
      const callsWhileVisible = listener.mock.calls.length;
      unsubscribe();
      change();

      // Assert: Only the subscribed, visible change is reported.
      expect(callsWhileHidden).toBe(0);
      expect(callsWhileVisible).toBe(1);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      visibility.mockRestore();
    }
  });

  it('cleans up listeners on dispose', async () => {
    // Arrange: Start with successful startup sync.
    const { deps } = createDeps({
      initialSync: vi.fn(async () => readyHydrationResult),
      processOutbox: vi.fn(async () => undefined)
    });

    // Act: Start runtime and then dispose.
    const dispose = startSyncRuntime({ userId: 'user-1' }, deps);
    await Promise.resolve();
    dispose();

    // Assert: Every trigger subscription is torn down.
    expect(unsubscribeOnlineCount).toBe(1);
    expect(unsubscribeVisibleCount).toBe(1);
    expect(unsubscribeOutboxCount).toBe(1);
  });

  /** Exercise the real session engine under the runtime's queued database lock. */
  describe('session runtime', () => {
    const owner = { userId: 'user-1' };
    const receipt = prepareSession({
      user_id: owner.userId, session_mode: 'ad_hoc', session_timestamp: new Date('2026-06-01'),
      charging_type: 'AC', billing_provider_name: 'Local', kwh_billed: 10,
      ad_hoc_pricing: { pricePerKwh: 59 }, notes: 'local',
    });

    beforeEach(async () => {
      await db.sessions.clear();
      await db.sync_outbox.clear();
      await saveSession({ session: receipt, mode: 'new' });
    });

    function realEngine(
      select: () => Promise<{ data: ChargingSession[] | null; error: { message: string } | null }>,
      upsert: (payload: ChargingSession) => Promise<{ error: null }>,
    ) {
      vi.mocked(supabase.from).mockImplementation((table: string) => (
        table === 'charging_sessions'
          ? { select, upsert }
          : { select: async () => ({ data: [], error: null }) }
      ) as unknown as ReturnType<typeof supabase.from>);
      const replay = vi.fn(processOutbox);
      const { deps } = createDeps({ initialSync, processOutbox: replay });
      return { deps, replay };
    }

    it('keeps a delayed insert ahead of an edit through startup and a later online trigger', async () => {
      // Arrange: Q1 is still in backoff when startup sees both local writes and a stale pull.
      const retryAt = new Date('2026-06-02');
      let clock = new Date('2026-06-01');
      await db.sync_outbox.toCollection().modify({
        retry_count: 1, last_attempt_at: clock, next_attempt_at: retryAt, last_error: 'offline',
      });
      await saveSession({ session: { ...receipt, notes: 'corrected' }, mode: 'edit' });
      const queue = await db.sync_outbox.toArray();
      const select = vi.fn(async () => ({ data: [{ ...receipt, notes: 'stale' }], error: null }));
      const uploaded: Array<string | undefined> = [];
      const { deps, replay } = realEngine(select, async row => {
        uploaded.push(row.notes);
        return { error: null };
      });
      replay.mockImplementation(options => processOutbox({ ...options, now: () => clock }));

      // Act: Startup cannot acknowledge the newer edit while the insert is ineligible.
      const dispose = startSyncRuntime(owner, deps);
      try {
        await vi.waitFor(() => expect(replay).toHaveBeenCalledOnce());
        await replay.mock.results[0].value;
        expect(uploaded).toEqual([]);
        expect(await db.sync_outbox.toArray()).toStrictEqual(queue);
        clock = retryAt;
        triggerOnline?.();
        await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(2));
        await replay.mock.results[1].value;

        // Assert: One replay-only trigger suffices to drain the ordered pair.
        expect(select).toHaveBeenCalledOnce();
        expect(uploaded).toEqual(['local', 'corrected']);
        expect(await db.sync_outbox.count()).toBe(0);
        expect(await db.sessions.get(receipt.id)).toStrictEqual(queue[1].payload);
      } finally {
        await dispose();
      }
    });

    it('holds a competing startup until the first pull, application and exact acknowledgement finish', async () => {
      // Arrange: Capture the stale response at request time and hold both network waits.
      const pull = createDeferred<void>();
      const upload = createDeferred<void>();
      let remote: ChargingSession = { ...receipt, notes: 'stale' };
      const requests: Array<[string | undefined, number]> = [];
      const select = vi.fn(async () => {
        const captured = structuredClone(remote);
        requests.push([captured.notes, await db.sync_outbox.count()]);
        await pull.promise;
        return { data: [captured], error: null };
      });
      const upsert = vi.fn(async (payload: ChargingSession) => {
        await upload.promise;
        remote = structuredClone(payload);
        return { error: null };
      });
      const { deps, replay } = realEngine(select, upsert);
      const lockRequest = vi.spyOn(navigator.locks, 'request');
      const disposeFirst = startSyncRuntime(owner, deps);
      let disposeSecond: (() => Promise<void>) | undefined;
      try {
        await vi.waitFor(() => expect(requests).toEqual([['stale', 1]]));

        // Act: Force a second lock request while a pre-acknowledgement read is outstanding.
        disposeSecond = startSyncRuntime(owner, deps);
        await vi.waitFor(() => expect(lockRequest).toHaveBeenCalledTimes(2));
        expect(select).toHaveBeenCalledOnce();
        pull.resolve();
        await vi.waitFor(() => expect(upsert).toHaveBeenCalledOnce());
        expect(select).toHaveBeenCalledOnce();
        expect(await db.sessions.get(receipt.id)).toStrictEqual(receipt);
        expect(await db.sync_outbox.count()).toBe(1);
        upload.resolve();

        // Assert: The second request starts only after Q1 is gone and sees the accepted receipt.
        await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(2));
        expect(requests).toEqual([['stale', 1], ['local', 0]]);
        expect(upsert).toHaveBeenCalledOnce();
        expect((await db.sessions.get(receipt.id))?.notes).toBe('local');
      } finally {
        pull.resolve();
        upload.resolve();
        await Promise.all([disposeFirst(), disposeSecond?.()]);
        lockRequest.mockRestore();
      }
    });

    it.each(['failed pull', 'failed pull with delayed work', 'in-flight removal'])('exposes recovery through sync status after %s', async (scenario) => {
      // Arrange: A failed pull cannot be the only guard against sending a missing receipt.
      if (scenario !== 'in-flight removal') await db.sessions.delete(receipt.id);
      if (scenario === 'failed pull with delayed work') {
        await db.sync_outbox.toCollection().modify({ next_attempt_at: new Date('2099-01-01') });
      }
      const queue = await db.sync_outbox.toArray();
      const upsert = vi.fn(async () => {
        await db.sessions.delete(receipt.id);
        return { error: null };
      });
      const { deps, replay } = realEngine(async () => scenario !== 'in-flight removal'
        ? { data: null, error: { message: 'offline' } }
        : { data: [], error: null }, upsert);
      const { result, unmount } = renderHook(() => useSyncStatus('user-1'));

      // Act: Even a successful remote response cannot consume the only remaining evidence.
      const dispose = startSyncRuntime(owner, deps);
      try {
        await waitFor(() => expect(replay).toHaveBeenCalledOnce());

        // Assert: Other tables stay ready and the user never sees a successful sync.
        await waitFor(() => expect(result.current.hydration.sessions).toEqual({
          status: 'failed', failureKind: 'missing_local_session',
        }));
        expect(result.current.displayState).toBe('sync-issue');
        expect(result.current.hydration.providers.status).toBe('ready');
        expect(result.current.hydration.charging_plans.status).toBe('ready');
        expect(upsert).toHaveBeenCalledTimes(scenario !== 'in-flight removal' ? 0 : 1);
        expect(await db.sync_outbox.toArray()).toStrictEqual(queue);
        expect(await db.sessions.count()).toBe(0);
      } finally {
        unmount();
        await dispose();
      }
    });

    it('binds pull and replay to the current account and ignores foreign queue entries', async () => {
      // Arrange: A foreign terminal entry must not stop an owned upload.
      const foreign = { ...receipt, id: 'foreign', user_id: 'user-2' };
      await db.sessions.put(foreign);
      await db.sync_outbox.add({
        table_name: 'sessions', action: 'UPDATE', payload: foreign,
        timestamp: new Date('2025-01-01'), last_attempt_at: new Date('2025-01-02'),
        retry_count: 1, last_error: 'terminal',
      });
      const upsert = vi.fn(async () => ({ error: null }));
      const { deps, replay } = realEngine(async () => ({
        data: [{ ...foreign, id: 'remote-foreign' }], error: null,
      }), upsert);

      // Act: Use the production runtime-to-engine option wiring.
      const dispose = startSyncRuntime(owner, deps);
      try {
        await vi.waitFor(() => expect(replay).toHaveBeenCalledOnce());
        await replay.mock.results[0].value;

        // Assert: The account controls both phases of the same pass.
        expect(await db.sessions.get('remote-foreign')).toBeUndefined();
        expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ user_id: owner.userId }));
        expect((await db.sync_outbox.toArray()).map(item => item.payload)).toEqual([foreign]);
      } finally {
        await dispose();
      }
    });

    it('isolates session status while the next account waits on a disposing runtime', async () => {
      // Arrange: A has a missing receipt and an independent upload holds the shared lock.
      await db.sessions.delete(receipt.id);
      await saveSession({ session: { ...receipt, id: 'independent' }, mode: 'new' });
      const held = createDeferred<void>();
      const upsert = vi.fn(async () => {
        await held.promise;
        return { error: null };
      });
      const { deps } = realEngine(async () => ({ data: [], error: null }), upsert);
      const disposeFirst = startSyncRuntime(owner, deps);
      await vi.waitFor(() => expect(upsert).toHaveBeenCalledOnce());
      const { result, rerender, unmount } = renderHook((id: string) => useSyncStatus(id), {
        initialProps: owner.userId,
      });
      let disposeSecond: (() => Promise<void>) | undefined;
      try {
        await waitFor(() => expect(result.current.pendingByTable.sessions).toBe(2));
        expect(result.current.hydration.sessions).toEqual({ status: 'failed', failureKind: 'missing_local_session' });

        // Act: React renders the next owner before its runtime can acquire the lock.
        rerender('user-2');
        void disposeFirst();
        disposeSecond = startSyncRuntime({ userId: 'user-2' }, deps);

        // Assert: Neither pending counts nor the recovery reason belong to this account.
        expect(result.current.hydration.sessions).toEqual({ status: 'idle' });
        expect(result.current.pendingByTable.sessions).toBe(0);
        expect(result.current.hasPendingSync).toBe(false);
        expect(result.current.displayState).toBe('syncing');
      } finally {
        unmount();
        held.resolve();
        await Promise.all([disposeFirst(), disposeSecond?.()]);
      }
    });

    it('discards a late session response when the authenticated runtime is disposed', async () => {
      // Arrange: Stop while the session network request is outstanding.
      const pull = createDeferred<{ data: ChargingSession[]; error: null }>();
      const select = vi.fn(() => pull.promise);
      const { deps, replay } = realEngine(select, async () => ({ error: null }));
      const dispose = startSyncRuntime(owner, deps);
      await vi.waitFor(() => expect(select).toHaveBeenCalledOnce());

      // Act: A transport can finish after cancellation.
      const disposed = dispose();
      pull.resolve({ data: [{ ...receipt, id: 'late' }], error: null });
      await disposed;

      // Assert: Neither hydration nor replay can commit after disposal.
      expect(await db.sessions.get('late')).toBeUndefined();
      expect(replay).not.toHaveBeenCalled();
      expect(await db.sync_outbox.count()).toBe(1);
    });
  });
});
