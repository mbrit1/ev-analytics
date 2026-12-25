import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { db, type SyncOutbox } from '../../../infra/db';
import {
  getSyncRuntimeHydrationSnapshot,
  subscribeSyncRuntimeHydration
} from '../services/syncRuntime';
import type { SyncRuntimeHydrationSnapshot } from '../model/types';
import { describeUploadRecovery, type UploadRecovery } from '../services/syncEngine';
import { isTypedTerminalProviderNameConflict } from '../model/syncFailure';

/** The concise sync condition rendered by application-level status UI. */
export type SyncDisplayState = 'sync-issue' | 'pending' | 'syncing' | 'synced';

/** Whether a blocking sync failure will retry or requires user resolution. */
export type SyncBlockingErrorKind = 'retryable' | 'terminal';

/**
 * Counts of pending sync mutations grouped by local table.
 */
export interface PendingSyncByTable {
  /** Pending provider mutations. */
  providers: number;
  /** Pending charging-plan mutations. */
  charging_plans: number;
  /** Pending charging session mutations. */
  sessions: number;
  /** Pending provider-plan selection history mutations. */
  provider_plan_selections: number;
}

/**
 * Normalized view of the local sync outbox for UI and diagnostics.
 */
export interface SyncStatus {
  /** Total number of queued sync mutations. */
  queueLength: number;
  /** Whether any local mutations are waiting to sync. */
  hasPendingSync: boolean;
  /** Pending mutation counts grouped by table. */
  pendingByTable: PendingSyncByTable;
  /** Earliest queued mutation timestamp when pending work exists. */
  oldestPendingAt?: Date;
  /** Whether the outbox has a currently actionable item with a recorded sync error. */
  hasBlockingSyncError: boolean;
  /** Whether the blocking error is retryable or is terminal. */
  blockingErrorKind?: SyncBlockingErrorKind;
  /** Safe recovery facts, or an explicit unknown when the queue cannot be verified. */
  recovery?: UploadRecovery | 'unknown';
  /** Reread local state without requesting a sync pass. */
  recheck?: () => void;
  /** A previous uncertain observation is being checked again. */
  isRechecking?: boolean;
  /** Stable local identity of the oldest actionable blocking outbox item. */
  blockingOutboxId?: number;
  /** Durable typed reason when the blocking item is eligible for provider recovery. */
  blockingFailureKind?: 'provider-name-conflict';
  /** Staged provider identity when the blocking item is eligible for recovery. */
  blockingProviderId?: string;
  /** Retry count for the oldest actionable blocking outbox item. */
  retryCount?: number;
  /** Earliest permitted retry for the oldest actionable blocking outbox item. */
  nextRetryAt?: Date;
  /** Per-table state of the latest authenticated remote hydration pass. */
  hydration: SyncRuntimeHydrationSnapshot;
  /** Whether any remote table failed during hydration. */
  hasHydrationFailure: boolean;
  /** Whether any remote table is awaiting or actively performing hydration. */
  isHydrating: boolean;
  /** Overall sync state after applying user-facing status precedence rules. */
  displayState: SyncDisplayState;
  /** Whether the live outbox query has not resolved yet. */
  isLoading: boolean;
}

const emptyPendingByTable: PendingSyncByTable = {
  providers: 0,
  charging_plans: 0,
  sessions: 0,
  provider_plan_selections: 0
};

/**
 * Reads the local sync outbox and returns normalized pending sync status.
 */
export function useSyncStatus(userId: string | undefined): SyncStatus {
  const [revision, setRevision] = useState(0);
  const recheck = () => setRevision(value => value + 1);
  const result = useLiveQuery(async () => {
    try {
      const rows = await db.sync_outbox.toArray();
      if (rows.some(row => row.payload?.user_id !== userId)) {
        return { userId, revision, recovery: 'unknown' as const };
      }
      return { userId, revision, rows, recovery: await describeUploadRecovery(rows) };
    } catch {
      return { userId, revision, recovery: 'unknown' as const };
    }
  }, [userId, revision]);
  // Dexie can retain the previous result across a change of account.
  const current = result?.userId === userId ? result : undefined;
  const outboxItems = current?.rows;
  const recovery = current?.recovery;
  const deadline = recovery && recovery !== 'unknown'
    ? Math.min(recovery.firstDelayUntil ?? Infinity, recovery.delayedUntil ?? Infinity)
    : Infinity;
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    // Refresh the presentation only. A deadline must never request replay.
    const timer = window.setTimeout(recheck, Math.min(2_147_483_647, Math.max(0, deadline - Date.now())));
    return () => window.clearTimeout(timer);
  }, [deadline, current?.revision]);

  const getSnapshot = () => getSyncRuntimeHydrationSnapshot(userId);
  const hydration = useSyncExternalStore(subscribeSyncRuntimeHydration, getSnapshot, getSnapshot);
  const hasHydrationFailure = Object.values(hydration).some((table) => table.status === 'failed');
  const isHydrating = Object.values(hydration).some(
    (table) => table.status === 'idle' || table.status === 'loading'
  );

  if (outboxItems === undefined) {
    return {
      queueLength: 0,
      hasPendingSync: false,
      pendingByTable: emptyPendingByTable,
      hasBlockingSyncError: false,
      blockingErrorKind: undefined,
      recovery,
      recheck,
      isRechecking: recovery === 'unknown' && current?.revision !== revision,
      blockingOutboxId: undefined,
      blockingFailureKind: undefined,
      blockingProviderId: undefined,
      retryCount: undefined,
      nextRetryAt: undefined,
      hydration,
      hasHydrationFailure,
      isHydrating,
      displayState: recovery === 'unknown' || hasHydrationFailure ? 'sync-issue' : 'syncing',
      isLoading: !current
    };
  }

  const pendingByTable: PendingSyncByTable = { ...emptyPendingByTable };
  let oldestPendingAt: Date | undefined;
  const now = new Date();
  let blockingItem:
    | (SyncOutbox & {
      blockingErrorKind: SyncBlockingErrorKind;
    })
    | undefined;

  for (const item of outboxItems) {
    pendingByTable[item.table_name] += 1;

    if (oldestPendingAt === undefined || item.timestamp < oldestPendingAt) {
      oldestPendingAt = item.timestamp;
    }

    const isActionableNow = item.next_attempt_at == null || item.next_attempt_at <= now;
    const hasExceededRetryThreshold = (item.retry_count ?? 0) >= 2;
    const isTerminal = item.last_error != null && item.next_attempt_at == null;
    const isRetryableBlocking = item.last_error != null
      && item.next_attempt_at != null
      && isActionableNow
      && hasExceededRetryThreshold;
    if (!isTerminal && !isRetryableBlocking) {
      continue;
    }

    if (blockingItem === undefined || item.timestamp < blockingItem.timestamp) {
      blockingItem = {
        ...item,
        blockingErrorKind: isTerminal ? 'terminal' : 'retryable'
      };
    }
  }

  const queueLength = outboxItems.length;
  const hasBlockingSyncError = blockingItem != null;
  const typedProviderConflict = blockingItem !== undefined
    && isTypedTerminalProviderNameConflict(blockingItem)
    ? blockingItem
    : undefined;
  const displayState: SyncDisplayState = hasHydrationFailure || hasBlockingSyncError
    ? 'sync-issue'
    : queueLength > 0
      ? 'pending'
      : isHydrating
        ? 'syncing'
        : 'synced';

  return {
    queueLength,
    hasPendingSync: queueLength > 0,
    pendingByTable,
    oldestPendingAt,
    hasBlockingSyncError,
    blockingErrorKind: blockingItem?.blockingErrorKind,
    recovery,
    recheck,
    blockingOutboxId: blockingItem?.id,
    blockingFailureKind: typedProviderConflict ? 'provider-name-conflict' : undefined,
    blockingProviderId: typedProviderConflict?.payload.id,
    retryCount: blockingItem?.retry_count,
    nextRetryAt: blockingItem?.next_attempt_at,
    hydration,
    hasHydrationFailure,
    isHydrating,
    displayState,
    isLoading: false
  };
}
