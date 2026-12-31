import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AuthRetryableFetchError, AuthSessionMissingError } from '@supabase/supabase-js';
import 'fake-indexeddb/auto';
import {
  db,
  type ChargingPlan,
  type ChargingSession,
  type Provider,
  type ProviderPlanSelection,
  type SyncOutbox,
} from '../../../infra/db';
import type { ProviderConflictRecoveryDescriptor } from '../model/providerConflictRecovery';
import * as providerConflictRecoveryService from './providerConflictRecoveryService';
import { processOutbox } from './syncEngine';
import { startSyncRuntime, type SyncRuntimeDeps } from './syncRuntime';

const { prepareProviderConflictRecovery } = providerConflictRecoveryService;

const supabaseMock = vi.hoisted(() => ({
  auth: { getUser: vi.fn() },
  from: vi.fn(),
}));

vi.mock('../../../infra/supabase', () => ({ supabase: supabaseMock }));

const terminalConflictMessage = 'Provider name already exists remotely (active, case-insensitive)';
type TerminalOutboxWithFailureKind = SyncOutbox & {
  failure_kind?: 'provider-name-conflict';
};

const createRemoteQuery = (data: unknown, error: unknown = null) => {
  return createRemoteQueryFromResult(Promise.resolve({ data, error }));
};

const createRemoteQueryFromResult = (result: Promise<{ data: unknown; error: unknown }>) => {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    is: vi.fn(() => query),
    in: vi.fn(() => query),
    then: result.then.bind(result),
  };
  return query;
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}

const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

const installImmediateWebLocks = (): void => {
  Object.defineProperty(globalThis.navigator, 'locks', {
    configurable: true,
    value: {
      request: async (_name: string, _options: unknown, callback: (lock: unknown) => Promise<unknown>) => callback({}),
    },
  });
};

const installQueuedWebLocks = (): void => {
  const pendingByName = new Map<string, Promise<void>>();
  Object.defineProperty(globalThis.navigator, 'locks', {
    configurable: true,
    value: {
      request: (
        name: string,
        _options: unknown,
        callback: (lock: unknown) => Promise<unknown>,
      ): Promise<unknown> => {
        const run = () => Promise.resolve(callback({}));
        const previous = pendingByName.get(name);
        const result = previous ? previous.then(run) : run();
        pendingByName.set(name, result.then(() => undefined, () => undefined));
        return result;
      },
    },
  });
};

const buildStagedProvider = (overrides: Partial<Provider> = {}): Provider => ({
  id: 'staged-provider',
  user_id: 'user-1',
  name: 'Ionity',
  created_at: new Date('2026-08-25T10:00:00.000Z'),
  updated_at: new Date('2026-08-25T10:00:00.000Z'),
  ...overrides,
});

const buildChargingPlan = (overrides: Partial<ChargingPlan> = {}): ChargingPlan => ({
  id: 'canonical-plan',
  user_id: 'user-1',
  provider_id: 'canonical-provider',
  name: 'Canonical plan',
  valid_from: new Date('2026-08-25T00:00:00.000Z'),
  valid_to: null,
  monthly_base_fee: 0,
  session_fee: 0,
  created_at: new Date('2026-08-25T10:00:00.000Z'),
  updated_at: new Date('2026-08-25T10:00:00.000Z'),
  ...overrides,
});

const buildTerminalOutbox = (
  overrides: Partial<TerminalOutboxWithFailureKind> = {},
): TerminalOutboxWithFailureKind => ({
  table_name: 'providers',
  action: 'INSERT',
  payload: buildStagedProvider(),
  timestamp: new Date('2026-08-25T10:01:00.000Z'),
  retry_count: 1,
  last_attempt_at: new Date('2026-08-25T10:01:01.000Z'),
  next_attempt_at: undefined,
  last_error: terminalConflictMessage,
  failure_kind: 'provider-name-conflict',
  ...overrides,
});

async function seedStagedGraph() {
  const stagedProvider = buildStagedProvider();
  const stagedPlan = buildChargingPlan({ id: 'staged-plan', provider_id: stagedProvider.id });
  const stamp = new Date('2026-08-25T10:00:00.000Z');
  const selection: ProviderPlanSelection = {
    id: 'staged-selection',
    user_id: 'user-1',
    provider_id: stagedProvider.id,
    tariff_plan_id: stagedPlan.id,
    valid_from: stamp,
    valid_to: null,
    price_snapshot: { label: 'Ionity', kWhPrice: 79 },
    created_at: stamp,
    updated_at: stamp,
  };
  const session: Extract<ChargingSession, { session_mode: 'plan' }> = {
    id: 'staged-session',
    user_id: 'user-1',
    provider_id: stagedProvider.id,
    provider_name_snapshot: 'Ionity',
    tariff_plan_id: stagedPlan.id,
    plan_selection_id: null,
    session_timestamp: stamp,
    charging_type: 'DC',
    kwh_billed: 10,
    total_cost: 790,
    session_mode: 'plan',
    applied_session_fee: 0,
    created_at: stamp,
    updated_at: stamp,
  };
  await db.providers.add(stagedProvider);
  await db.charging_plans.add(stagedPlan);
  await db.provider_plan_selections.add(selection);
  await db.sessions.add(session);
  const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
  await db.sync_outbox.bulkAdd([
    { table_name: 'charging_plans', action: 'INSERT', payload: stagedPlan, timestamp: stamp },
    { table_name: 'provider_plan_selections', action: 'INSERT', payload: selection, timestamp: stamp },
    { table_name: 'sessions', action: 'INSERT', payload: session, timestamp: stamp },
  ]);
  const canonical = { provider_id: 'canonical-provider' };
  const remote = {
    providers: buildStagedProvider({ id: canonical.provider_id }),
    charging_plans: { ...stagedPlan, ...canonical },
    provider_plan_selections: { ...selection, ...canonical },
    charging_sessions: { ...session, ...canonical },
  };
  return { terminalOutboxId, stagedPlan, selection, session, remote };
}

/**
 * RED contract tests for read-only provider-conflict recovery preparation.
 *
 * These fixtures define eligibility, ownership, graph, remote-preflight, and
 * review-token safety before Task 6 introduces any implementation behavior.
 */
describe('prepareProviderConflictRecovery', () => {
  beforeEach(async () => {
    await db.providers.clear();
    await db.charging_plans.clear();
    await db.provider_plan_selections.clear();
    await db.sessions.clear();
    await db.sync_outbox.clear();
    await db.provider_reconciliations.clear();
    vi.clearAllMocks();
    supabaseMock.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null });
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : [],
    ));
    installImmediateWebLocks();
  });

  it('returns a ready descriptor only for the authenticated staged-provider terminal conflict', async () => {
    // Arrange: the local graph contains exactly the recoverable provider insert.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());

    // Act and Assert: preparation returns an opaque descriptor instead of mutating local state.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({
        status: 'ready',
        descriptor: {
          userId: 'user-1',
          terminalOutboxId,
          stagedProviderId: stagedProvider.id,
          canonicalProviderId: expect.any(String),
          reviewVersion: expect.any(String),
        },
      });
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
    expect(await db.providers.get(stagedProvider.id)).toEqual(stagedProvider);
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it('recognizes the durable failure kind even when the safe display message changes', async () => {
    // Arrange: display copy is not a durable recovery discriminator.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox({
      last_error: 'This copy may change without changing recovery eligibility.',
    }));

    // Act and Assert: the typed terminal state, not persisted display text, permits preparation.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready' });
  });

  it('requests these columns from each table it verifies', async () => {
    // Arrange: a staged graph with every record type, each covered by its queued write.
    const { terminalOutboxId } = await seedStagedGraph();
    const requested: Record<string, string> = {};
    supabaseMock.from.mockImplementation((table: string) => {
      const query = createRemoteQuery(
        table === 'providers' ? [buildStagedProvider({ id: 'canonical-provider' })] : [],
      );
      query.select.mockImplementation((...args: unknown[]) => {
        requested[table] = args[0] as string;
        return query;
      });
      return query;
    });

    // Act: run the read-only preparation.
    await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });

    // Assert: recovery asks for the same columns as before.
    const expectedSelects = {
      providers: 'id, user_id, name, created_at, updated_at, deleted_at',
      charging_plans: 'id, user_id, provider_id, name, valid_from, valid_to, ac_price_per_kwh, dc_price_per_kwh, roaming_ac_price_per_kwh, roaming_dc_price_per_kwh, monthly_base_fee, session_fee, affiliation, notes, created_at, updated_at, deleted_at',
      provider_plan_selections: 'id, user_id, provider_id, tariff_plan_id, valid_from, valid_to, price_snapshot, created_at, updated_at, deleted_at',
      charging_sessions: 'id, user_id, session_timestamp, provider_id, provider_name_snapshot, charging_plan_name_snapshot, charging_type, kwh_billed, kwh_added, total_cost, session_mode, tariff_plan_id, ad_hoc_pricing, plan_selection_id, price_snapshot, odometer_km, start_soc_percentage, end_soc_percentage, notes, applied_price_per_kwh, applied_ac_price_per_kwh, applied_dc_price_per_kwh, applied_roaming_ac_price_per_kwh, applied_roaming_dc_price_per_kwh, applied_monthly_base_fee, applied_session_fee, created_at, updated_at, deleted_at',
    };

    expect(requested).toEqual(expectedSelects);
  });

  it('fails closed for a legacy unmarked terminal row even when its old display message matches', async () => {
    // Arrange: old rows have no typed classification and must not be backfilled from copy.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox({
      failure_kind: undefined,
      last_error: terminalConflictMessage,
    }));

    // Act and Assert: recovery remains unavailable until separately approved legacy handling exists.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it.each([
    ['a non-provider row', { table_name: 'charging_plans' as const }],
    ['a non-insert provider action', { action: 'UPDATE' as const }],
    ['a retryable conflict', { next_attempt_at: new Date('2026-08-25T10:02:00.000Z') }],
    ['a terminal row without a failed attempt', { retry_count: 0 }],
    ['a terminal row without an attempt timestamp', { last_attempt_at: undefined }],
    ['an unrecognized terminal error', {
      last_error: 'Unable to sync provider. Please try again.',
      failure_kind: undefined,
    }],
    ['a payload owned by another user', { payload: buildStagedProvider({ user_id: 'user-2' }) }],
  ])('blocks %s without changing the terminal outbox row', async (_label, overrides) => {
    // Arrange: every near miss must remain a generic non-recovery path.
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox(overrides));
    const before = await db.sync_outbox.get(terminalOutboxId);

    // Act and Assert: eligibility failures are safe and side-effect free.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.sync_outbox.get(terminalOutboxId)).toEqual(before);
  });

  it('blocks absent, foreign, or changed authenticated users before remote preflight', async () => {
    // Arrange: a valid local conflict is not enough without one stable authenticated owner.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());

    // Act and Assert: no caller identity may inspect another user’s conflict.
    await expect(prepareProviderConflictRecovery({ userId: '', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    await expect(prepareProviderConflictRecovery({ userId: 'user-2', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
  });

  it.each([
    ['the staged provider is missing', undefined],
    ['the staged provider payload no longer matches local state', buildStagedProvider({ name: 'Changed locally' })],
    ['the staged provider was soft-deleted', buildStagedProvider({ deleted_at: new Date('2026-08-25T10:02:00.000Z') })],
  ])('blocks when %s', async (_label, localStagedProvider) => {
    // Arrange: terminal metadata must still point to one current active local staged provider.
    if (localStagedProvider) await db.providers.add(localStagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());

    // Act and Assert: recovery eligibility is revalidated locally before remote state is read.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(supabaseMock.from).not.toHaveBeenCalled();
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it('blocks a malformed graph rather than inferring provider relationships from ad-hoc text', async () => {
    // Arrange: an ad-hoc session with matching display text must not be treated as affected.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    await db.sessions.add({
      id: 'ad-hoc-session',
      user_id: 'user-1',
      session_timestamp: new Date('2026-08-25T10:00:00.000Z'),
      provider_id: null,
      provider_name_snapshot: stagedProvider.name,
      charging_plan_name_snapshot: 'Ad-Hoc',
      charging_type: 'AC',
      kwh_billed: 10,
      total_cost: 500,
      session_mode: 'ad_hoc',
      pricing_context: 'ad_hoc',
      tariff_plan_id: null,
      plan_selection_id: null,
      ad_hoc_pricing: { pricePerKwh: 50 },
      applied_session_fee: 0,
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    });

    // Act and Assert: preparation must inspect only relational provider IDs.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready' });
    expect((await db.sessions.get('ad-hoc-session'))?.provider_id).toBeNull();
  });

  it.each([
    ['zero', [], 'no-canonical-match'],
    ['multiple', [
      buildStagedProvider({ id: 'canonical-provider-a' }),
      buildStagedProvider({ id: 'canonical-provider-b' }),
    ], 'multiple-canonical-matches'],
  ] as const)('returns a distinct blocked reason for %s active normalized-name canonical matches', async (_label, providerRows, reason) => {
    // Arrange: RLS-visible data must contain exactly one canonical provider, never zero or many.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers' ? providerRows : [],
    ));

    // Act and Assert: each canonical lookup failure remains safely blocked with actionable identity.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toEqual({ status: 'blocked', reason });
    expect(await db.providers.get(stagedProvider.id)).toEqual(stagedProvider);
  });

  it('treats a same-name soft-deleted remote provider as no active canonical match', async () => {
    // Arrange: the only matching remote provider is retired and cannot be selected for recovery.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({
          id: 'deleted-canonical-provider',
          deleted_at: new Date('2026-08-25T10:02:00.000Z'),
        })]
        : [],
    ));

    // Act and Assert: retired records do not masquerade as malformed active canonical state.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toEqual({ status: 'blocked', reason: 'no-canonical-match' });
  });

  it('returns a tariff-ambiguity block when the post-rebind tariff timelines overlap', async () => {
    // Arrange: a staged tariff would overlap the canonical provider's existing logical tariff after rebinding.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({
      id: 'staged-overlapping-plan',
      provider_id: stagedProvider.id,
      name: 'Ionity Flex',
      valid_from: new Date('2026-02-01T00:00:00.000Z'),
    });
    const canonicalPlan = buildChargingPlan({
      id: 'canonical-overlapping-plan',
      provider_id: 'canonical-provider',
      name: 'Ionity Flex',
      valid_to: new Date('2026-03-01T00:00:00.000Z'),
    });
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : [canonicalPlan],
    ));

    // Act and Assert: tariff repair remains separate from generic graph corruption.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toEqual({ status: 'blocked', reason: 'tariff-ambiguity' });
  });

  it('returns a malformed-graph block when a staged selection references no staged tariff', async () => {
    // Arrange: a related row exists but its required local tariff relationship is missing.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    await db.provider_plan_selections.add({
      id: 'orphaned-staged-selection',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      tariff_plan_id: 'missing-staged-plan',
      valid_from: new Date('2026-08-25T00:00:00.000Z'),
      valid_to: null,
      price_snapshot: { label: 'Ionity', kWhPrice: 79 },
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    });
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());

    // Act and Assert: malformed relational data fails closed without a remote recovery attempt.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toEqual({ status: 'blocked', reason: 'malformed-graph' });
    expect(supabaseMock.from).not.toHaveBeenCalled();
  });

  it('blocks provider names rejected by the canonical validation helper', async () => {
    // Arrange: corrupted local and remote names must not become a recovery target.
    const stagedProvider = buildStagedProvider({ name: 'Ionity\u0000' });
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox({ payload: stagedProvider }));
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers' ? [buildStagedProvider({ id: 'canonical-provider', name: stagedProvider.name })] : [],
    ));

    // Act and Assert: provider-name normalization never accepts invalid names.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
  });

  it('blocks unexplained canonical-provider local state that is absent from remote preflight', async () => {
    // Arrange: a locally queued canonical plan cannot be silently omitted from the review graph.
    const stagedProvider = buildStagedProvider();
    const canonicalProvider = buildStagedProvider({ id: 'canonical-provider' });
    await db.providers.bulkAdd([stagedProvider, canonicalProvider]);
    await db.charging_plans.add(buildChargingPlan());
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());

    // Act and Assert: unexplained canonical divergence prevents a misleading ready descriptor.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.charging_plans.get('canonical-plan')).toMatchObject(buildChargingPlan());
  });

  it.each(['created_at', 'updated_at', 'deleted_at'] as const)(
    'blocks an invalid local canonical provider %s without losing the conflict',
    async (key) => {
      // Arrange
      const staged = buildStagedProvider();
      const canonical = buildStagedProvider({ id: 'canonical-provider', [key]: new Date(NaN) });
      await db.providers.bulkAdd([staged, canonical]);
      const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
      const queued = await db.sync_outbox.toArray();

      // Act
      const result = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });

      // Assert
      expect(result).toEqual({ status: 'blocked', reason: 'malformed-graph' });
      expect(await db.providers.get(staged.id)).toStrictEqual(staged);
      expect((await db.providers.get(canonical.id))?.[key]?.getTime()).toBeNaN();
      expect(await db.sync_outbox.toArray()).toStrictEqual(queued);
      expect(await db.provider_reconciliations.count()).toBe(0);
    },
  );

  it('de-duplicates an equivalent canonical local plan during remote preflight', async () => {
    // Arrange: a hydrated canonical row matching the remote record is not unexplained divergence.
    const stagedProvider = buildStagedProvider();
    const canonicalProvider = buildStagedProvider({ id: 'canonical-provider' });
    const canonicalPlan = buildChargingPlan();
    await db.providers.bulkAdd([stagedProvider, canonicalProvider]);
    await db.charging_plans.add(canonicalPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers' ? [canonicalProvider] : [canonicalPlan],
    ));

    // Act and Assert: stable-ID-equivalent state remains eligible for review.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready' });
  });

  it.each([
    ['providers', { name: 'IONITY' }, 'malformed-graph'],
    ['charging_plans', { roaming_dc_price_per_kwh: 0 }, 'tariff-ambiguity'],
    ['provider_plan_selections', { price_snapshot: { label: 'Ionity', kWhPrice: 80 } }, 'malformed-graph'],
    ['charging_sessions', { applied_monthly_base_fee: 0 }, 'malformed-graph'],
    ['charging_sessions', { odometer_km: 0 }, 'malformed-graph'],
  ] as const)('blocks a conflicting decoded value in %s (%#)', async (table, change, reason) => {
    // Arrange
    const { terminalOutboxId, stagedPlan, selection, session, remote } = await seedStagedGraph();
    await db.providers.add(remote.providers);
    const queued = await db.sync_outbox.toArray();
    supabaseMock.from.mockImplementation((name: keyof typeof remote) =>
      createRemoteQuery([name === table ? { ...remote[name], ...change } : remote[name]]));

    // Act
    const result = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });

    // Assert
    expect(result).toEqual({ status: 'blocked', reason });
    expect(await db.providers.get(remote.providers.id)).toStrictEqual(remote.providers);
    expect(await db.charging_plans.get(stagedPlan.id)).toStrictEqual(stagedPlan);
    expect(await db.provider_plan_selections.get(selection.id)).toStrictEqual(selection);
    expect(await db.sessions.get(session.id)).toStrictEqual(session);
    expect(await db.sync_outbox.toArray()).toStrictEqual(queued);
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it('blocks an incompatible remotely persisted selection before rebinding its local graph', async () => {
    // Arrange: a partially synced selection with an invalid remote owner is an integrity conflict.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({
      id: 'partial-plan',
      provider_id: stagedProvider.id,
    });
    const selection: ProviderPlanSelection = {
      id: 'partial-selection',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      tariff_plan_id: stagedPlan.id,
      valid_from: new Date('2026-08-25T00:00:00.000Z'),
      valid_to: null,
      price_snapshot: { label: 'Ionity', kWhPrice: 79 },
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    await db.provider_plan_selections.add(selection);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : table === 'provider_plan_selections'
          ? [{ ...selection, user_id: 'user-2', provider_id: 'canonical-provider' }]
          : [],
    ));

    // Act and Assert: remote partial success must be owner-validated before local rewrites.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.provider_plan_selections.get(selection.id)).toEqual(selection);
  });

  it('accepts a compatible remotely persisted selection as partial prior success', async () => {
    // Arrange: the remote selection already has the canonical provider but otherwise matches the staged row.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({
      id: 'compatible-partial-plan',
      provider_id: stagedProvider.id,
    });
    const selection: ProviderPlanSelection = {
      id: 'compatible-partial-selection',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      tariff_plan_id: stagedPlan.id,
      valid_from: new Date('2026-08-25T00:00:00.000Z'),
      valid_to: null,
      price_snapshot: { label: 'Ionity', kWhPrice: 79 },
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    await db.provider_plan_selections.add(selection);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : table === 'provider_plan_selections'
          ? [{ ...selection, provider_id: 'canonical-provider' }]
          : [],
    ));

    // Act and Assert: the compatible prior remote write is safe to include in the review.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready' });
  });

  it('blocks an affected selection absent remotely without durable replay coverage', async () => {
    // Arrange: the local selection is still unsynced, but no exact outbox payload can replay it.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'missing-selection-plan', provider_id: stagedProvider.id });
    const selection: ProviderPlanSelection = {
      id: 'missing-selection',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      tariff_plan_id: stagedPlan.id,
      valid_from: new Date('2026-08-25T00:00:00.000Z'),
      valid_to: null,
      price_snapshot: { label: 'Ionity', kWhPrice: 79 },
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    await db.provider_plan_selections.add(selection);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const before = await Promise.all([
      db.providers.toArray(), db.charging_plans.toArray(), db.provider_plan_selections.toArray(),
      db.sessions.toArray(), db.sync_outbox.toArray(), db.provider_reconciliations.toArray(),
    ]);
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers' ? [buildStagedProvider({ id: 'canonical-provider' })] : [],
    ));

    // Act: remote selection absence is evaluated as part of recovery preparation.
    const result = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });

    // Assert: recovery cannot delete the staged provider or create evidence for an uncovered row.
    expect(result).toMatchObject({ status: 'blocked' });
    await expect(Promise.all([
      db.providers.toArray(), db.charging_plans.toArray(), db.provider_plan_selections.toArray(),
      db.sessions.toArray(), db.sync_outbox.toArray(), db.provider_reconciliations.toArray(),
    ])).resolves.toEqual(before);
  });

  it('does not treat a mismatched selection outbox payload as durable replay coverage', async () => {
    // Arrange: a same-row outbox entry exists, but its full payload is stale.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'stale-selection-plan', provider_id: stagedProvider.id });
    const selection: ProviderPlanSelection = {
      id: 'stale-selection',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      tariff_plan_id: stagedPlan.id,
      valid_from: new Date('2026-08-25T00:00:00.000Z'),
      valid_to: null,
      price_snapshot: { label: 'Ionity', kWhPrice: 79 },
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    await db.provider_plan_selections.add(selection);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    await db.sync_outbox.add({
      table_name: 'provider_plan_selections',
      action: 'INSERT',
      payload: { ...selection, price_snapshot: { ...selection.price_snapshot, kWhPrice: 80 } },
      timestamp: new Date('2026-08-25T10:02:00.000Z'),
    });
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers' ? [buildStagedProvider({ id: 'canonical-provider' })] : [],
    ));

    // Act and Assert: a stale replay payload does not allow a local-only row through recovery.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
  });

  it('blocks an incompatible remotely persisted plan-mode session before rebinding its local graph', async () => {
    // Arrange: a partially synced plan-mode session must be verified before its provider ID moves.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({
      id: 'partial-session-plan',
      provider_id: stagedProvider.id,
    });
    const session: Extract<ChargingSession, { session_mode: 'plan' }> = {
      id: 'partial-session',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      provider_name_snapshot: 'Ionity',
      tariff_plan_id: stagedPlan.id,
      plan_selection_id: null,
      charging_plan_name_snapshot: 'Ionity plan',
      session_timestamp: new Date('2026-08-25T10:00:00.000Z'),
      charging_type: 'DC',
      kwh_billed: 10,
      total_cost: 790,
      session_mode: 'plan',
      applied_session_fee: 0,
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    await db.sessions.add(session);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : table === 'charging_sessions'
          ? [{ ...session, user_id: 'user-2', provider_id: 'canonical-provider' }]
          : [],
    ));

    // Act and Assert: an owner mismatch in remote partial success blocks local mutation.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.sessions.get(session.id)).toEqual(session);
  });

  it('accepts a compatible remotely persisted plan-mode session as partial prior success', async () => {
    // Arrange: the remote session already uses the canonical provider and otherwise matches local history.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({
      id: 'compatible-session-plan',
      provider_id: stagedProvider.id,
    });
    const session: Extract<ChargingSession, { session_mode: 'plan' }> = {
      id: 'compatible-session',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      provider_name_snapshot: 'Ionity',
      tariff_plan_id: stagedPlan.id,
      plan_selection_id: null,
      charging_plan_name_snapshot: 'Ionity plan',
      session_timestamp: new Date('2026-08-25T10:00:00.000Z'),
      charging_type: 'DC',
      kwh_billed: 10,
      total_cost: 790,
      session_mode: 'plan',
      applied_session_fee: 0,
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    await db.sessions.add(session);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : table === 'charging_sessions'
          ? [{ ...session, provider_id: 'canonical-provider' }]
          : [],
    ));

    // Act and Assert: a canonical remote prior write is included rather than treated as divergence.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready' });
  });

  it('blocks a partial remote plan-mode session response when the omitted row has no replay coverage', async () => {
    // Arrange: two local sessions are affected, but only one has a compatible remote counterpart.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'partial-session-plan', provider_id: stagedProvider.id });
    const buildSession = (id: string): Extract<ChargingSession, { session_mode: 'plan' }> => ({
      id,
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      provider_name_snapshot: 'Ionity',
      tariff_plan_id: stagedPlan.id,
      plan_selection_id: null,
      charging_plan_name_snapshot: 'Ionity plan',
      session_timestamp: new Date('2026-08-25T10:00:00.000Z'),
      charging_type: 'DC',
      kwh_billed: 10,
      total_cost: 790,
      session_mode: 'plan',
      applied_session_fee: 0,
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    });
    const persistedSession = buildSession('persisted-session');
    const missingSession = buildSession('missing-session');
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    await db.sessions.bulkAdd([persistedSession, missingSession]);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : table === 'charging_sessions'
          ? [{ ...persistedSession, provider_id: 'canonical-provider' }]
          : [],
    ));

    // Act and Assert: one compatible response cannot cover a different local session ID.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.sessions.toArray()).toEqual(expect.arrayContaining([persistedSession, missingSession]));
  });

  it('fails closed when the authenticated principal changes during remote preflight', async () => {
    // Arrange: the authenticated user changes after preparation begins.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.auth.getUser
      .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: 'user-2' } }, error: null });

    // Act and Assert: a switched session cannot inspect or prepare recovery.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
  });

  it('does not start the canonical-plan read after the authenticated user changes', async () => {
    // Arrange: the session changes after the provider lookup, before plan preflight.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.auth.getUser
      .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: 'user-2' } }, error: null });

    // Act and Assert: no second remote read occurs with a changed principal.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(supabaseMock.from).toHaveBeenCalledTimes(1);
  });

  it('blocks foreign or malformed remote canonical rows and treats remote transport failure as retryable', async () => {
    // Arrange: remote RLS output is independently shape- and owner-checked.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [{ ...buildStagedProvider({ id: 'canonical-provider' }), user_id: 'user-2' }]
        : [],
    ));

    // Act and Assert: a foreign canonical row is an integrity block.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });

    // Arrange: an operational failure remains retryable rather than being treated as no match.
    supabaseMock.from.mockReturnValue(createRemoteQuery(null, { message: 'offline' }));

    // Act and Assert: transient remote failure writes nothing locally.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'retryable-error' });
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it.each([
    ['duplicate', buildStagedProvider({ id: 'canonical-provider' })],
    ['padded ID', buildStagedProvider({ id: ' other' })],
    ['invalid name', buildStagedProvider({ id: 'other', name: ' ' })],
    ['foreign owner', buildStagedProvider({ id: 'other', name: 'Other', user_id: 'other' })],
    ['missing owner', { id: 'other' }],
    ['invalid timestamp', buildStagedProvider({ id: 'other', updated_at: new Date(NaN) })],
  ])('blocks a valid provider match beside a row with %s', async (_label, invalid) => {
    // Arrange
    await db.providers.add(buildStagedProvider());
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockReturnValueOnce(createRemoteQuery([
      buildStagedProvider({ id: 'canonical-provider' }), invalid,
    ]));

    // Act
    const result = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });

    // Assert
    expect(result).toEqual({ status: 'blocked', reason: 'malformed-graph' });
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it('blocks a malformed remote canonical row without changing local state', async () => {
    // Arrange: an RLS-visible row missing required canonical identity data is not a usable match.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers' ? [{ id: 'canonical-provider', user_id: 'user-1', name: 'Ionity' }] : [],
    ));

    // Act and Assert: malformed remote values fail closed and create no completion proof.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it('blocks an empty staged provider ID even when the local row and payload agree', async () => {
    // Arrange: a typed failure is not enough when the staged identity is not valid for recovery.
    const stagedProvider = buildStagedProvider({ id: '' });
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox({ payload: stagedProvider }));

    // Act and Assert: malformed staged identity never reaches remote preflight.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(supabaseMock.from).not.toHaveBeenCalled();
  });

  it('matches canonical names through trimming, casing, and Unicode normalization', async () => {
    // Arrange: the canonical helper defines equivalence instead of raw source-text equality.
    const stagedProvider = buildStagedProvider({ name: '  TÜV Süd  ' });
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox({ payload: stagedProvider }));
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider', name: 'tüv süd' })]
        : [],
    ));

    // Act and Assert: normalized names yield a reviewable canonical provider.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready', descriptor: { canonicalProviderId: 'canonical-provider' } });
  });

  it('blocks unexplained canonical-provider outbox state before creating a review', async () => {
    // Arrange: an unsynced canonical-provider payload must not be excluded from the reviewed graph.
    const stagedProvider = buildStagedProvider();
    const canonicalProvider = buildStagedProvider({ id: 'canonical-provider' });
    await db.providers.bulkAdd([stagedProvider, canonicalProvider]);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    await db.sync_outbox.add({
      table_name: 'providers',
      action: 'UPDATE',
      payload: canonicalProvider,
      timestamp: new Date('2026-08-25T10:02:00.000Z'),
    });
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers' ? [canonicalProvider] : [],
    ));

    // Act and Assert: canonical local divergence blocks without writing completion evidence.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it('accepts a compatible staged plan that already reached the canonical provider remotely', async () => {
    // Arrange: one plan has the same stable ID and full payload after a prior remote rebind.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'partial-plan', provider_id: stagedProvider.id });
    const remotePlan = { ...stagedPlan, provider_id: 'canonical-provider' };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : [remotePlan],
    ));

    // Act and Assert: compatible partial prior success is not confused with a duplicate tariff conflict.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready' });
  });

  it('matches a remote plan whose affiliation text arrives wrapped and whose cleared fields are null', async () => {
    // Arrange: the server stores the same plan in its wire format.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'partial-plan', provider_id: stagedProvider.id, affiliation: 'Club' });
    const remotePlan = {
      ...stagedPlan,
      provider_id: 'canonical-provider',
      affiliation: { $ev_analytics: 'affiliation-text', version: 1, text: 'Club' },
      notes: null,
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers' ? [buildStagedProvider({ id: 'canonical-provider' })] : [remotePlan],
    ));

    // Act and Assert: the wrapper does not read as a conflicting tariff.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready' });
  });

  it('blocks rather than retries when authentication changes during canonical-plan preflight', async () => {
    // Arrange: the identity changes only after the canonical-plan request has started.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    supabaseMock.auth.getUser
      .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
      .mockResolvedValueOnce({ data: { user: { id: 'user-2' } }, error: null });

    // Act and Assert: an identity switch is a fail-closed integrity block, not an operational retry.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it.each(['selection', 'session'] as const)(
    'blocks when authentication changes during the affected %s remote request',
    async (kind) => {
      // Arrange: force the named remote request to occur after otherwise-valid provider and plan reads.
      const stagedProvider = buildStagedProvider();
      const stagedPlan = buildChargingPlan({ id: `${kind}-auth-plan`, provider_id: stagedProvider.id });
      await db.providers.add(stagedProvider);
      await db.charging_plans.add(stagedPlan);
      if (kind === 'selection') {
        await db.provider_plan_selections.add({
          id: 'selection-auth',
          user_id: 'user-1',
          provider_id: stagedProvider.id,
          tariff_plan_id: stagedPlan.id,
          valid_from: new Date('2026-08-25T00:00:00.000Z'),
          valid_to: null,
          price_snapshot: { label: 'Ionity', kWhPrice: 79 },
          created_at: new Date('2026-08-25T10:00:00.000Z'),
          updated_at: new Date('2026-08-25T10:00:00.000Z'),
        });
      } else {
        await db.sessions.add({
          id: 'session-auth',
          user_id: 'user-1',
          provider_id: stagedProvider.id,
          provider_name_snapshot: 'Ionity',
          tariff_plan_id: stagedPlan.id,
          plan_selection_id: null,
          charging_plan_name_snapshot: stagedPlan.name,
          session_timestamp: new Date('2026-08-25T10:00:00.000Z'),
          charging_type: 'DC',
          kwh_billed: 10,
          total_cost: 790,
          session_mode: 'plan',
          applied_session_fee: 0,
          created_at: new Date('2026-08-25T10:00:00.000Z'),
          updated_at: new Date('2026-08-25T10:00:00.000Z'),
        } as Extract<ChargingSession, { session_mode: 'plan' }>);
      }
      const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
      supabaseMock.auth.getUser
        .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null })
        .mockResolvedValueOnce({ data: { user: { id: 'user-2' } }, error: null });

      // Act and Assert: every remote stage rechecks the authenticated principal.
      await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
        .resolves.toMatchObject({ status: 'blocked' });
      expect(await db.provider_reconciliations.count()).toBe(0);
    },
  );

  it('inspects soft-deleted plans, selections, sessions, and dependent outbox payloads', async () => {
    // Arrange: historical rows remain part of the staged graph even though they are no longer active.
    const deletedAt = new Date('2026-08-25T10:05:00.000Z');
    const stagedProvider = buildStagedProvider();
    const plan = buildChargingPlan({ id: 'soft-plan', provider_id: stagedProvider.id, deleted_at: deletedAt });
    const selection: ProviderPlanSelection = {
      id: 'soft-selection', user_id: 'user-1', provider_id: stagedProvider.id, tariff_plan_id: plan.id,
      valid_from: new Date('2026-08-25T00:00:00.000Z'), valid_to: null,
      price_snapshot: { label: 'Ionity', kWhPrice: 79 }, created_at: deletedAt, updated_at: deletedAt, deleted_at: deletedAt,
    };
    const session = {
      id: 'soft-session', user_id: 'user-1', provider_id: stagedProvider.id, provider_name_snapshot: 'Ionity',
      tariff_plan_id: plan.id, plan_selection_id: selection.id, charging_plan_name_snapshot: plan.name,
      session_timestamp: deletedAt, charging_type: 'DC' as const, kwh_billed: 10, total_cost: 790,
      session_mode: 'plan' as const, applied_session_fee: 0, created_at: deletedAt, updated_at: deletedAt, deleted_at: deletedAt,
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(plan);
    await db.provider_plan_selections.add(selection);
    await db.sessions.add(session);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    await db.sync_outbox.bulkAdd([
      { table_name: 'charging_plans', action: 'DELETE', payload: plan, timestamp: deletedAt },
      { table_name: 'provider_plan_selections', action: 'DELETE', payload: selection, timestamp: deletedAt },
      { table_name: 'sessions', action: 'DELETE', payload: session, timestamp: deletedAt },
    ]);

    // Act and Assert: the UI-safe review includes both provider names and relational history counts.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({
        status: 'ready',
        summary: {
          stagedProviderName: 'Ionity',
          canonicalProviderName: 'Ionity',
          chargingPlanCount: 1,
          selectionCount: 1,
          sessionCount: 1,
          outboxCount: 3,
        },
      });
  });

  it('does not create reconciliation evidence when the user abandons a ready review', async () => {
    // Arrange: preparation is complete but confirmation is deliberately never invoked.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());

    // Act and Assert: cancellation by abandonment leaves only the unresolved terminal state.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'ready' });
    expect(await db.provider_reconciliations.count()).toBe(0);
  });
});

async function prepareReadyReview(terminalOutboxId: number): Promise<ProviderConflictRecoveryDescriptor> {
  const result = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
  if (result.status !== 'ready') throw new Error(`Expected a ready review, received ${result.status}`);
  return result.descriptor;
}

/**
 * RED contract tests for all-or-nothing provider conflict confirmation.
 *
 * Confirmation is deliberately specified after read-only preparation so no
 * partial graph rewrite can become the accidental recovery contract.
 */
describe('confirmProviderConflictRecovery', () => {
  beforeEach(async () => {
    await db.providers.clear();
    await db.charging_plans.clear();
    await db.provider_plan_selections.clear();
    await db.sessions.clear();
    await db.sync_outbox.clear();
    await db.provider_reconciliations.clear();
    vi.clearAllMocks();
    supabaseMock.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null });
    supabaseMock.from.mockImplementation((table: string) => createRemoteQuery(
      table === 'providers'
        ? [buildStagedProvider({ id: 'canonical-provider' })]
        : [],
    ));
    installImmediateWebLocks();
  });

  async function expectConflictIntact(terminalOutboxId: number) {
    expect(await db.providers.toArray()).toEqual([buildStagedProvider()]);
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
    expect(await db.provider_reconciliations.count()).toBe(0);
  }

  it('replaces the no-reference staged provider only with durable completion evidence', async () => {
    // Arrange: only a typed terminal insert and its staged provider require reconciliation.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;

    const confirm = (providerConflictRecoveryService as {
      confirmProviderConflictRecovery?: (descriptor: ProviderConflictRecoveryDescriptor) => Promise<unknown>;
    }).confirmProviderConflictRecovery;

    // Act and Assert: confirmation is an explicit, transactional service operation.
    expect(confirm).toBeTypeOf('function');
    if (!confirm) return;
    await confirm(preparation.descriptor);

    expect(await db.providers.get(stagedProvider.id)).toBeUndefined();
    expect(await db.providers.get('canonical-provider')).toMatchObject({
      id: 'canonical-provider',
      user_id: 'user-1',
    });
    expect(await db.sync_outbox.get(terminalOutboxId)).toBeUndefined();
    expect(await db.provider_reconciliations.get(terminalOutboxId)).toMatchObject({
      terminal_outbox_id: terminalOutboxId,
      user_id: 'user-1',
      staged_provider_id: stagedProvider.id,
      canonical_provider_id: 'canonical-provider',
    });
  });

  it.each([
    ['preparation', 1, 'ad_hoc_pricing', { pricePerKwh: 79 }, 'invalid-snapshot'],
    ['confirmation preflight', 2, 'ad_hoc_pricing', { pricePerKwh: 79 }, 'invalid-snapshot'],
    ['confirmation final read', 3, 'ad_hoc_pricing', { pricePerKwh: 79 }, 'invalid-snapshot'],
    ['preparation', 1, 'session_timestamp', '2026-08-025 10:00:00Z', 'invalid-date'],
    ['confirmation final read', 3, 'session_timestamp', '2026-08-025 10:00:00Z', 'invalid-date'],
    ['preparation', 1, 'session_timestamp', '2026-08-25T10:00:00', 'invalid-date'],
    ['confirmation preflight', 2, 'session_timestamp', '2026-08-25 10:00', 'invalid-date'],
    ['confirmation final read', 3, 'session_timestamp', '2026-08-25 10:00:00.5', 'invalid-date'],
  ] as const)('blocks malformed sessions at %s (%#) without changing the graph', async (_phase, invalidRead, field, value, category) => {
    // Arrange
    const { terminalOutboxId, stagedPlan, selection, session, remote } = await seedStagedGraph();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    const queued = await db.sync_outbox.toArray();
    let reads = 0;
    supabaseMock.from.mockImplementation((table: keyof typeof remote) => {
      if (table === 'charging_sessions' && ++reads === invalidRead) {
        return createRemoteQuery([{ ...remote[table], [field]: value }]);
      }
      return createRemoteQuery([remote[table]]);
    });
    const descriptor = invalidRead > 1 ? await prepareReadyReview(terminalOutboxId) : undefined;

    // Act
    const result = descriptor
      ? await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor)
      : await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });

    // Assert
    expect(result).toEqual({ status: 'blocked', reason: 'malformed-graph' });
    expect(reads).toBe(invalidRead);
    expect(log).toHaveBeenCalledExactlyOnceWith({
      entity: 'sessions', field, category,
    });
    expect(await db.providers.toArray()).toStrictEqual([buildStagedProvider()]);
    expect(await db.charging_plans.toArray()).toStrictEqual([stagedPlan]);
    expect(await db.provider_plan_selections.toArray()).toStrictEqual([selection]);
    expect(await db.sessions.toArray()).toStrictEqual([session]);
    expect(await db.sync_outbox.toArray()).toStrictEqual(queued);
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it.each([
    ['session omitted to null', 'charging_sessions', {}, { odometer_km: null }],
    ['provider microseconds', 'providers', { updated_at: '2026-08-25T10:00:00.000001Z' }, { updated_at: '2026-08-25T10:00:00.000002Z' }],
    ['tariff microseconds', 'charging_plans', { updated_at: '2026-08-25T10:00:00.000001Z' }, { updated_at: '2026-08-25T10:00:00.000002Z' }],
    ['selection offset', 'provider_plan_selections', { valid_from: '2026-08-25T10:00:00Z' }, { valid_from: '2026-08-25T12:00:00+02:00' }],
    ['session microseconds', 'charging_sessions', { session_timestamp: '2026-08-25T10:00:00.000001Z' }, { session_timestamp: '2026-08-25T10:00:00.000002Z' }],
    ['missing to null', 'providers', {}, { deleted_at: null }],
    ['null to missing', 'provider_plan_selections', { deleted_at: null }, {}],
    ['omitted to present undefined', 'charging_plans', {}, { deleted_at: undefined }],
  ] as const)('blocks a change in %s after preparation', async (_label, table, before, after) => {
    // Arrange
    const { terminalOutboxId, stagedPlan, selection, session, remote } = await seedStagedGraph();
    let changes: object = before;
    supabaseMock.from.mockImplementation((name: keyof typeof remote) =>
      createRemoteQuery([name === table ? { ...remote[name], ...changes } : remote[name]]));
    const descriptor = await prepareReadyReview(terminalOutboxId);
    const queued = await db.sync_outbox.toArray();

    // Act
    changes = after;
    const result = await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor);

    // Assert
    expect(result.status).toBe('blocked');
    expect(await db.providers.toArray()).toEqual([buildStagedProvider()]);
    expect(await db.charging_plans.toArray()).toEqual([stagedPlan]);
    expect(await db.provider_plan_selections.toArray()).toEqual([selection]);
    expect(await db.sessions.toArray()).toEqual([session]);
    expect(await db.sync_outbox.toArray()).toEqual(queued);
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it.each([
    ['session', 'refreshed preflight', 'charging_sessions', 'session_timestamp', 2],
    ['session', 'final read', 'charging_sessions', 'session_timestamp', 3],
    ['provider', 'final read', 'providers', 'updated_at', 3],
    ['tariff version', 'final read', 'charging_plans', 'updated_at', 3],
  ] as const)('blocks a %s timestamp change visible only during the %s', async (_record, _phase, table, field, changedRead) => {
    // Arrange
    const { terminalOutboxId, remote } = await seedStagedGraph();
    let reads = 0;
    supabaseMock.from.mockImplementation((name: keyof typeof remote) => {
      if (name !== table) return createRemoteQuery([remote[name]]);
      reads += 1;
      const timestamp = reads === changedRead ? '2026-08-25T10:00:00.000002Z' : '2026-08-25T10:00:00.000001Z';
      return createRemoteQuery([{ ...remote[name], [field]: timestamp }]);
    });
    const descriptor = await prepareReadyReview(terminalOutboxId);

    // Act
    const result = await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor);

    // Assert
    expect(result.status).toBe('blocked');
    expect(reads).toBe(changedRead);
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it.each([
    ['null response', null],
    ['non-array response', {}],
    ['invalid sibling', [buildStagedProvider({ id: 'canonical-provider' }), { id: 'other' }]],
    ['invalid name', [buildStagedProvider({ id: 'canonical-provider' }), buildStagedProvider({ name: '' })]],
    ['duplicate', [buildStagedProvider({ id: 'canonical-provider' }), buildStagedProvider({ id: 'canonical-provider' })]],
    ['zoneless date', [{ ...buildStagedProvider({ id: 'canonical-provider' }), updated_at: '2026-08-25T10:00:00' }]],
  ])('blocks %s on the final provider read without rewriting the graph', async (_label, data) => {
    // Arrange
    await db.providers.add(buildStagedProvider());
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const descriptor = await prepareReadyReview(terminalOutboxId);
    supabaseMock.from
      .mockReturnValueOnce(createRemoteQuery([buildStagedProvider({ id: 'canonical-provider' })]))
      .mockReturnValueOnce(createRemoteQuery([]))
      .mockReturnValueOnce(createRemoteQuery(data));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    onTestFinished(() => consoleError.mockRestore());

    // Act
    const result = await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor);

    // Assert
    expect(result).toEqual({ status: 'blocked', reason: 'malformed-graph' });
    expect(consoleError).toHaveBeenCalledOnce();
    expect(Object.keys(consoleError.mock.calls[0][0] as object).sort()).toEqual(['category', 'entity', 'field']);
    expect(consoleError.mock.calls[0][0]).toMatchObject({ entity: 'providers' });
    await expectConflictIntact(terminalOutboxId);
  });

  type Corruption = (row: object) => unknown;
  const withValues = (values: object): Corruption => (row) => [{ ...row, ...values }];
  const malformedReads: Array<[string, 'charging_plans' | 'provider_plan_selections', string, Corruption]> = [
    ['id', 'charging_plans', 'duplicate-id', (row) => [row, row]],
    ['id', 'provider_plan_selections', 'duplicate-id', (row) => [row, row]],
    ['name', 'charging_plans', 'invalid-name', withValues({ name: 7 })],
    ['monthly_base_fee', 'charging_plans', 'invalid-number', withValues({ monthly_base_fee: Infinity })],
    ['valid_from', 'charging_plans', 'invalid-date', withValues({ valid_from: '2026-02-30' })],
    ['price_snapshot', 'provider_plan_selections', 'invalid-snapshot', withValues({ price_snapshot: { kWhPrice: 79 } })],
    ['updated_at', 'charging_plans', 'invalid-date', withValues({ updated_at: '2026-08-25T10:00' })],
    ['valid_to', 'provider_plan_selections', 'invalid-date', withValues({ valid_to: '2026-08-25 10:00:00' })],
    ['tariff_plan_id', 'provider_plan_selections', 'invalid-id', withValues({ tariff_plan_id: ' padded' })],
  ];

  it.each(malformedReads.flatMap(([field, table, category, corrupt]) => [
    ['preparation', field, table, category, corrupt, 1] as const,
    ['confirmation', field, table, category, corrupt, 3] as const,
  ]))('blocks %s on a bad %s in %s and allows a clean retry', async (_phase, field, table, category, corrupt, failingRead) => {
    // Arrange
    const { terminalOutboxId, stagedPlan, selection, session, remote } = await seedStagedGraph();
    const queued = await db.sync_outbox.toArray();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    onTestFinished(() => error.mockRestore());
    let reads = 0;
    supabaseMock.from.mockImplementation((name: keyof typeof remote) => {
      const row = remote[name];
      return createRemoteQuery(name === table && ++reads === failingRead ? corrupt(row) : [row]);
    });

    // Act
    const result = failingRead === 1
      ? await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId })
      : await providerConflictRecoveryService.confirmProviderConflictRecovery(await prepareReadyReview(terminalOutboxId));

    // Assert
    expect(result).toEqual({ status: 'blocked', reason: 'malformed-graph' });
    expect(error).toHaveBeenCalledExactlyOnceWith({ entity: table, field, category });
    expect(await db.providers.toArray()).toEqual([buildStagedProvider()]);
    expect(await db.charging_plans.toArray()).toEqual([stagedPlan]);
    expect(await db.provider_plan_selections.toArray()).toEqual([selection]);
    expect(await db.sessions.toArray()).toEqual([session]);
    expect(await db.sync_outbox.toArray()).toEqual(queued);
    expect(await db.provider_reconciliations.count()).toBe(0);
    const retry = await prepareReadyReview(terminalOutboxId);
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(retry))
      .resolves.toMatchObject({ status: 'reconciled' });
  });

  it('blocks a malformed tariff row that first appears on the final plan read', async () => {
    // Arrange
    await db.providers.add(buildStagedProvider());
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const descriptor = await prepareReadyReview(terminalOutboxId);
    const provider = buildStagedProvider({ id: 'canonical-provider' });
    supabaseMock.from
      .mockReturnValueOnce(createRemoteQuery([provider]))
      .mockReturnValueOnce(createRemoteQuery([]))
      .mockReturnValueOnce(createRemoteQuery([provider]))
      .mockReturnValueOnce(createRemoteQuery([{ id: 'broken' }]));

    // Act
    const result = await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor);

    // Assert
    expect(result).toEqual({ status: 'blocked', reason: 'malformed-graph' });
    await expectConflictIntact(terminalOutboxId);
  });

  it.each([
    ['preparation', 'charging_plans', 1],
    ['preparation', 'provider_plan_selections', 1],
    ['preparation', 'charging_sessions', 1],
    ['confirmation', 'charging_plans', 3],
    ['confirmation', 'provider_plan_selections', 3],
    ['confirmation', 'charging_sessions', 3],
  ] as const)('keeps a rejected %s read of %s retryable', async (phase, table, failingRead) => {
    // Arrange
    const { terminalOutboxId, remote } = await seedStagedGraph();
    const queued = await db.sync_outbox.toArray();
    let reads = 0;
    supabaseMock.from.mockImplementation((name: keyof typeof remote) => {
      if (name === table && ++reads === failingRead) {
        return createRemoteQueryFromResult(Promise.reject(new Error('private request details')));
      }
      return createRemoteQuery([remote[name]]);
    });
    const descriptor = phase === 'confirmation' ? await prepareReadyReview(terminalOutboxId) : undefined;

    // Act
    const result = descriptor
      ? await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor)
      : await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });

    // Assert
    expect(result.status).toBe('retryable-error');
    expect(reads).toBe(failingRead);
    expect(await db.sync_outbox.toArray()).toEqual(queued);
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it.each([
    ['preparation', 'rejected', 'retryable-error'],
    ['confirmation', 'returned', 'retryable-error'],
    ['confirmation', 'rejected', 'retryable-error'],
    ['confirmation', 'account changed', 'blocked'],
    ['confirmation', 'signed out', 'blocked'],
    ['confirmation', 'auth offline', 'retryable-error'],
    ['preparation', 'auth offline', 'retryable-error'],
  ] as const)('handles a %s provider request failure (%s)', async (phase, failure, status) => {
    // Arrange
    await db.providers.add(buildStagedProvider());
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const descriptor = phase === 'confirmation' ? await prepareReadyReview(terminalOutboxId) : undefined;
    if (descriptor) {
      supabaseMock.from
        .mockReturnValueOnce(createRemoteQuery([buildStagedProvider({ id: 'canonical-provider' })]))
        .mockReturnValueOnce(createRemoteQuery([]));
    }
    supabaseMock.from.mockImplementationOnce(() => {
      if (failure === 'account changed') {
        supabaseMock.auth.getUser.mockResolvedValue({ data: { user: { id: 'other' } }, error: null });
      }
      if (failure === 'auth offline' || failure === 'signed out') {
        supabaseMock.auth.getUser.mockResolvedValueOnce({
          data: { user: null },
          error: failure === 'auth offline'
            ? new AuthRetryableFetchError('private request details', 0)
            : new AuthSessionMissingError(),
        });
      }
      const error = new Error('private request details');
      return failure === 'rejected' ? createRemoteQueryFromResult(Promise.reject(error)) : createRemoteQuery(null, error);
    });

    // Act
    const result = descriptor
      ? await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor)
      : await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });

    // Assert
    expect(result.status).toBe(status);
    expect(JSON.stringify(result)).not.toContain('private request details');
    await expectConflictIntact(terminalOutboxId);
  });

  it('confirms unchanged selected fields despite extra columns and preserves completion evidence', async () => {
    // Arrange
    const { terminalOutboxId, stagedPlan, selection, session, remote } = await seedStagedGraph();
    let extra = 'original';
    supabaseMock.from.mockImplementation((name: keyof typeof remote) =>
      createRemoteQuery([{
        ...remote[name],
        updated_at: '2026-08-25T10:00:00.000001Z',
        valid_period: extra,
        pricing_context: extra,
        unexpected: extra,
      }]));
    const descriptor = await prepareReadyReview(terminalOutboxId);
    const queued = await db.sync_outbox.toArray();

    // Act
    extra = 'changed';
    const result = await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor);

    // Assert
    expect(result.status).toBe('reconciled');
    expect(await db.providers.toArray()).toStrictEqual([{ ...remote.providers, deleted_at: undefined }]);
    const rebound = { provider_id: 'canonical-provider' };
    expect(await db.charging_plans.toArray()).toEqual([{ ...stagedPlan, ...rebound }]);
    expect(await db.provider_plan_selections.toArray()).toEqual([{ ...selection, ...rebound }]);
    expect(await db.sessions.toArray()).toEqual([{ ...session, ...rebound }]);
    expect(await db.sync_outbox.toArray()).toEqual(queued
      .filter(({ id }) => id !== terminalOutboxId)
      .map((item) => ({ ...item, payload: { ...item.payload, ...rebound } })));
    expect(await db.provider_reconciliations.get(terminalOutboxId)).toMatchObject({
      affected_row_ids: {
        charging_plan_ids: [stagedPlan.id],
        selection_ids: [selection.id],
        session_ids: [session.id],
      },
      affected_outbox_ids: descriptor.affectedOutboxIds,
      review_serialization: descriptor.reviewVersion,
    });
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor))
      .resolves.toEqual({ status: 'already-reconciled' });
  });

  it('blocks an account change during the last read after provider verification', async () => {
    // Arrange
    await db.providers.add(buildStagedProvider());
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const descriptor = await prepareReadyReview(terminalOutboxId);
    let planReads = 0;
    supabaseMock.from.mockImplementation((table: string) => {
      if (table === 'providers') return createRemoteQuery([buildStagedProvider({ id: 'canonical-provider' })]);
      if (++planReads === 2) {
        supabaseMock.auth.getUser.mockResolvedValue({ data: { user: { id: 'other' } }, error: null });
      }
      return createRemoteQuery([]);
    });

    // Act
    const result = await providerConflictRecoveryService.confirmProviderConflictRecovery(descriptor);

    // Assert
    expect(result.status).toBe('blocked');
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
    expect(await db.provider_reconciliations.count()).toBe(0);
  });

  it('blocks confirmation when the authenticated user changes after the final remote preflight', async () => {
    // Arrange: a no-reference graph has no affected selection or session read to supply a final auth check.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const confirm = providerConflictRecoveryService.confirmProviderConflictRecovery;
    supabaseMock.auth.getUser.mockReset();
    for (let call = 0; call < 6; call += 1) {
      supabaseMock.auth.getUser.mockResolvedValueOnce({ data: { user: { id: 'user-1' } }, error: null });
    }
    supabaseMock.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-2' } }, error: null });

    // Act: the session changes after the last remote response but before the local write transaction.
    const result = await confirm(preparation.descriptor);

    // Assert: no write may be committed under an authenticated identity that was not rechecked.
    expect(result).toMatchObject({ status: 'blocked' });
    expect(await db.providers.get(stagedProvider.id)).toEqual(stagedProvider);
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
    expect(await db.provider_reconciliations.get(terminalOutboxId)).toBeUndefined();
  });

  it('returns a safe retryable result and rolls back every write when evidence persistence fails', async () => {
    // Arrange: inject a late transaction-stage failure after all graph reads and rewrites are ready.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const before = await Promise.all([
      db.providers.toArray(),
      db.charging_plans.toArray(),
      db.provider_plan_selections.toArray(),
      db.sessions.toArray(),
      db.sync_outbox.toArray(),
      db.provider_reconciliations.toArray(),
    ]);
    vi.spyOn(db.provider_reconciliations, 'add').mockRejectedValueOnce(new Error('evidence write failed'));

    // Act: the final local evidence write fails inside the all-table transaction.
    const result = await providerConflictRecoveryService.confirmProviderConflictRecovery(
      preparation.descriptor,
    );

    // Assert: the caller receives no raw storage error and every table returns to its exact prior state.
    expect(result).toMatchObject({ status: 'retryable-error' });
    await expect(Promise.all([
      db.providers.toArray(),
      db.charging_plans.toArray(),
      db.provider_plan_selections.toArray(),
      db.sessions.toArray(),
      db.sync_outbox.toArray(),
      db.provider_reconciliations.toArray(),
    ])).resolves.toEqual(before);
  });

  it.each([
    ['canonical provider write', () => vi.spyOn(db.providers, 'put').mockRejectedValueOnce(new Error('provider write failed'))],
    ['charging-plan write', () => vi.spyOn(db.charging_plans, 'bulkPut').mockRejectedValueOnce(new Error('plan write failed'))],
    ['selection write', () => vi.spyOn(db.provider_plan_selections, 'bulkPut').mockRejectedValueOnce(new Error('selection write failed'))],
    ['session write', () => vi.spyOn(db.sessions, 'bulkPut').mockRejectedValueOnce(new Error('session write failed'))],
    ['terminal outbox delete', () => vi.spyOn(db.sync_outbox, 'delete').mockRejectedValueOnce(new Error('outbox delete failed'))],
    ['staged provider delete', () => vi.spyOn(db.providers, 'delete').mockRejectedValueOnce(new Error('provider delete failed'))],
  ])('rolls back every table when %s fails', async (_label, injectFailure) => {
    // Arrange: every transaction stage must be independently able to abort the same no-reference graph.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const before = await Promise.all([
      db.providers.toArray(),
      db.charging_plans.toArray(),
      db.provider_plan_selections.toArray(),
      db.sessions.toArray(),
      db.sync_outbox.toArray(),
      db.provider_reconciliations.toArray(),
    ]);
    injectFailure();

    // Act and Assert: any stage failure is user-safe and atomically leaves all stores unchanged.
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'retryable-error' });
    await expect(Promise.all([
      db.providers.toArray(),
      db.charging_plans.toArray(),
      db.provider_plan_selections.toArray(),
      db.sessions.toArray(),
      db.sync_outbox.toArray(),
      db.provider_reconciliations.toArray(),
    ])).resolves.toEqual(before);
  });

  it('rolls back a tariff graph when rewriting its dependent outbox payload fails', async () => {
    // Arrange: a dependent plan row makes the per-item outbox rewrite an explicit transaction stage.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'outbox-rewrite-plan', provider_id: stagedProvider.id });
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: stagedPlan,
      timestamp: new Date('2026-08-25T10:02:00.000Z'),
    });
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const before = await Promise.all([
      db.providers.toArray(),
      db.charging_plans.toArray(),
      db.provider_plan_selections.toArray(),
      db.sessions.toArray(),
      db.sync_outbox.toArray(),
      db.provider_reconciliations.toArray(),
    ]);
    vi.spyOn(db.sync_outbox, 'put').mockRejectedValueOnce(new Error('outbox rewrite failed'));

    // Act and Assert: no plan rebind or terminal deletion escapes the failed payload rewrite.
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'retryable-error' });
    await expect(Promise.all([
      db.providers.toArray(),
      db.charging_plans.toArray(),
      db.provider_plan_selections.toArray(),
      db.sessions.toArray(),
      db.sync_outbox.toArray(),
      db.provider_reconciliations.toArray(),
    ])).resolves.toEqual(before);
  });

  it('rebinds a tariff-only graph and preserves its dependent outbox identity', async () => {
    // Arrange: the staged provider has one tariff and an unsynced tariff insert.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({
      id: 'staged-plan',
      provider_id: stagedProvider.id,
    });
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const planOutboxId = await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: stagedPlan,
      timestamp: new Date('2026-08-25T10:02:00.000Z'),
      retry_count: 2,
      last_attempt_at: new Date('2026-08-25T10:03:00.000Z'),
      next_attempt_at: new Date('2026-08-25T10:04:00.000Z'),
      last_error: 'Temporary network error',
      failure_kind: 'provider-name-conflict',
    });
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const confirm = (providerConflictRecoveryService as {
      confirmProviderConflictRecovery?: (descriptor: ProviderConflictRecoveryDescriptor) => Promise<unknown>;
    }).confirmProviderConflictRecovery;
    expect(confirm).toBeTypeOf('function');
    if (!confirm) return;

    // Act: approve the reviewed provider substitution.
    await confirm(preparation.descriptor);

    // Assert: tariff identity is stable while its provider reference and payload are rebound.
    expect(await db.charging_plans.get(stagedPlan.id)).toMatchObject({
      ...stagedPlan,
      provider_id: 'canonical-provider',
    });
    expect(await db.sync_outbox.get(planOutboxId)).toMatchObject({
      id: planOutboxId,
      table_name: 'charging_plans',
      action: 'INSERT',
      timestamp: new Date('2026-08-25T10:02:00.000Z'),
      payload: expect.objectContaining({
        id: stagedPlan.id,
        provider_id: 'canonical-provider',
      }),
    });
    const rewrittenOutbox = await db.sync_outbox.get(planOutboxId);
    expect(rewrittenOutbox).not.toHaveProperty('retry_count');
    expect(rewrittenOutbox).not.toHaveProperty('last_attempt_at');
    expect(rewrittenOutbox).not.toHaveProperty('next_attempt_at');
    expect(rewrittenOutbox).not.toHaveProperty('last_error');
    expect(rewrittenOutbox).not.toHaveProperty('failure_kind');
    expect(await db.providers.get(stagedProvider.id)).toBeUndefined();
    expect(await db.sync_outbox.get(terminalOutboxId)).toBeUndefined();
  });

  it('applies deletion rules when replaying the rows rebuilt by confirmation', async () => {
    // Arrange: Recovery rebuilds the tariff from a local row with a legacy null marker.
    const { terminalOutboxId, stagedPlan, selection, session } = await seedStagedGraph();
    await db.charging_plans.put({ ...stagedPlan, deleted_at: null } as unknown as ChargingPlan);
    const deletedAt = new Date('2026-08-25T10:02:00.000Z');
    const removed = { ...selection, deleted_at: deletedAt };
    await db.provider_plan_selections.put(removed);
    await db.sync_outbox.where('table_name').equals('provider_plan_selections').modify({
      action: 'DELETE', payload: removed,
    });
    await db.sync_outbox.where('table_name').equals('sessions').modify({ action: 'DELETE' });
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    if (preparation.status !== 'ready') throw new Error('Expected a reviewable graph');

    // Act: Only replay uploads the rebound rows.
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'reconciled' });
    const [planEntry, , sessionEntry] = await db.sync_outbox.toArray();
    expect(planEntry.payload.deleted_at).toBeNull();
    const upsert = vi.fn(async (row: unknown) => ({ error: null, data: row }));
    supabaseMock.from.mockReturnValue({ upsert });
    await processOutbox({ userId: 'user-1' });

    // Assert: Preserve the selection snapshot and leave the incomplete session deletion blocked.
    const canonical = { provider_id: 'canonical-provider' };
    const uploads = JSON.parse(JSON.stringify(upsert.mock.calls));
    expect(uploads).toMatchObject([
      [{ ...canonical, id: stagedPlan.id }],
      [{ ...canonical, id: selection.id, price_snapshot: selection.price_snapshot, deleted_at: deletedAt.toISOString() }],
    ]);
    expect(uploads[0][0]).not.toHaveProperty('deleted_at');
    expect(await db.sync_outbox.toArray()).toMatchObject([{
      ...sessionEntry, action: 'DELETE', payload: { ...session, ...canonical },
      retry_count: 1, next_attempt_at: undefined, last_error: expect.stringContaining('Validation failed'),
    }]);
  });

  it('rebinds a soft-deleted tariff reference without reviving its deletion or queue intent', async () => {
    // Arrange: recovery must retain soft-delete history and the corresponding DELETE replay action.
    const stagedProvider = buildStagedProvider();
    const deletedAt = new Date('2026-08-25T10:02:00.000Z');
    const stagedPlan = buildChargingPlan({
      id: 'soft-deleted-plan',
      provider_id: stagedProvider.id,
      deleted_at: deletedAt,
    });
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const planOutboxId = await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'DELETE',
      payload: stagedPlan,
      timestamp: new Date('2026-08-25T10:03:00.000Z'),
    });
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;

    // Act: reconcile the reviewed soft-deleted graph.
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'reconciled' });

    // Assert: only the provider linkage changes; deletion history and mutation intent remain stable.
    expect(await db.charging_plans.get(stagedPlan.id)).toEqual({
      ...stagedPlan,
      provider_id: 'canonical-provider',
    });
    expect(await db.sync_outbox.get(planOutboxId)).toMatchObject({
      id: planOutboxId,
      table_name: 'charging_plans',
      action: 'DELETE',
      timestamp: new Date('2026-08-25T10:03:00.000Z'),
      payload: { ...stagedPlan, provider_id: 'canonical-provider' },
    });
  });

  it('rebinds soft-deleted selections and sessions without reviving snapshots, IDs, or DELETE payloads', async () => {
    // Arrange: every soft-deleted provider reference remains part of the same atomic graph.
    const stagedProvider = buildStagedProvider();
    const deletedAt = new Date('2026-08-25T10:02:00.000Z');
    const plan = buildChargingPlan({ id: 'soft-graph-plan', provider_id: stagedProvider.id, deleted_at: deletedAt });
    const selection: ProviderPlanSelection = {
      id: 'soft-graph-selection', user_id: 'user-1', provider_id: stagedProvider.id,
      tariff_plan_id: plan.id, valid_from: new Date('2026-08-25T00:00:00.000Z'), valid_to: null,
      price_snapshot: { label: 'Historical plan', kWhPrice: 79 }, created_at: deletedAt,
      updated_at: deletedAt, deleted_at: deletedAt,
    };
    const session: Extract<ChargingSession, { session_mode: 'plan' }> = {
      id: 'soft-graph-session', user_id: 'user-1', provider_id: stagedProvider.id,
      provider_name_snapshot: 'Ionity', tariff_plan_id: plan.id, plan_selection_id: selection.id,
      charging_plan_name_snapshot: 'Historical plan', session_timestamp: deletedAt, charging_type: 'DC',
      kwh_billed: 10, total_cost: 790, session_mode: 'plan', applied_session_fee: 0,
      created_at: deletedAt, updated_at: deletedAt, deleted_at: deletedAt,
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(plan);
    await db.provider_plan_selections.add(selection);
    await db.sessions.add(session);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const [planOutboxId, selectionOutboxId, sessionOutboxId] = await db.sync_outbox.bulkAdd([
      { table_name: 'charging_plans', action: 'DELETE', payload: plan, timestamp: deletedAt },
      { table_name: 'provider_plan_selections', action: 'DELETE', payload: selection, timestamp: deletedAt },
      { table_name: 'sessions', action: 'DELETE', payload: session, timestamp: deletedAt },
    ], { allKeys: true }) as number[];
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;

    // Act: confirm the complete soft-deleted graph.
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'reconciled' });

    // Assert: only provider IDs move; soft deletion, stable IDs, snapshots, and DELETE intent are exact.
    const expectedPlan = { ...plan, provider_id: 'canonical-provider' };
    const expectedSelection = { ...selection, provider_id: 'canonical-provider' };
    const expectedSession = { ...session, provider_id: 'canonical-provider' };
    expect(await db.charging_plans.get(plan.id)).toEqual(expectedPlan);
    expect(await db.provider_plan_selections.get(selection.id)).toEqual(expectedSelection);
    expect(await db.sessions.get(session.id)).toEqual(expectedSession);
    expect(await db.sync_outbox.get(planOutboxId)).toMatchObject({ action: 'DELETE', payload: expectedPlan });
    expect(await db.sync_outbox.get(selectionOutboxId)).toMatchObject({ action: 'DELETE', payload: expectedSelection });
    expect(await db.sync_outbox.get(sessionOutboxId)).toMatchObject({ action: 'DELETE', payload: expectedSession });
  });

  it('rejects completion evidence when current postconditions no longer prove reconciliation', async () => {
    // Arrange: complete a normal no-reference reconciliation, then corrupt its current postcondition.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const confirm = (providerConflictRecoveryService as {
      confirmProviderConflictRecovery?: (descriptor: ProviderConflictRecoveryDescriptor) => Promise<unknown>;
    }).confirmProviderConflictRecovery;
    expect(confirm).toBeTypeOf('function');
    if (!confirm) return;
    await confirm(preparation.descriptor);
    await db.providers.delete('canonical-provider');

    // Act: a repeated confirmation may use evidence only after exact state verification.
    const repeated = await confirm(preparation.descriptor);

    // Assert: missing canonical state is not silently reported as already reconciled.
    expect(repeated).toMatchObject({ status: 'blocked' });
  });

  it('rejects completion evidence when an affected outbox payload is no longer canonical', async () => {
    // Arrange: complete a tariff-only reconciliation with one retained dependent outbox row.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'evidence-plan', provider_id: stagedProvider.id });
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const planOutboxId = await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: stagedPlan,
      timestamp: new Date('2026-08-25T10:02:00.000Z'),
    });
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const confirm = (providerConflictRecoveryService as {
      confirmProviderConflictRecovery?: (descriptor: ProviderConflictRecoveryDescriptor) => Promise<unknown>;
    }).confirmProviderConflictRecovery;
    expect(confirm).toBeTypeOf('function');
    if (!confirm) return;
    await confirm(preparation.descriptor);
    await db.sync_outbox.update(planOutboxId, {
      payload: { ...stagedPlan, provider_id: 'unexpected-provider' },
    });

    // Act and Assert: evidence cannot override a current payload mismatch.
    await expect(confirm(preparation.descriptor)).resolves.toMatchObject({ status: 'blocked' });
  });

  it('rejects completion evidence when an affected canonical payload no longer matches its local row', async () => {
    // Arrange: completion evidence requires the retained mutation payload to remain an exact local-row snapshot.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'evidence-payload-plan', provider_id: stagedProvider.id });
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const planOutboxId = await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: stagedPlan,
      timestamp: new Date('2026-08-25T10:02:00.000Z'),
    });
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'reconciled' });
    const canonicalPlan = await db.charging_plans.get(stagedPlan.id);
    if (!canonicalPlan) return;
    await db.sync_outbox.update(planOutboxId, {
      payload: { ...canonicalPlan, name: 'Unexpected stale payload' },
    });

    // Act and Assert: canonical provider identity alone cannot prove exact durable postconditions.
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'blocked' });
  });

  it('verifies durable evidence again after the Dexie connection is recreated', async () => {
    // Arrange: complete a reconciliation, then recreate the local database connection.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'reconciled' });
    db.close();
    await db.open();

    // Act and Assert: reload-safe idempotency requires the evidence and its current postconditions.
    await expect(providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor))
      .resolves.toMatchObject({ status: 'already-reconciled' });
  });

  it('blocks a changed review when the staged provider mutates during a deferred confirm preflight', async () => {
    // Arrange: hold the refreshed canonical lookup after the original review is issued.
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const before = await Promise.all([
      db.providers.toArray(), db.charging_plans.toArray(), db.provider_plan_selections.toArray(),
      db.sessions.toArray(), db.sync_outbox.toArray(), db.provider_reconciliations.toArray(),
    ]);
    const canonicalLookup = createDeferred<{ data: unknown; error: unknown }>();
    supabaseMock.from
      .mockImplementationOnce(() => createRemoteQueryFromResult(canonicalLookup.promise))
      .mockImplementation((table: string) => createRemoteQuery(
        table === 'providers' ? [buildStagedProvider({ id: 'canonical-provider' })] : [],
      ));

    // Act: a concurrent staged-provider edit invalidates the reviewed serialization before commit.
    const confirmation = providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor);
    await Promise.resolve();
    await db.providers.update(stagedProvider.id, { updated_at: new Date('2026-08-25T10:05:00.000Z') });
    canonicalLookup.resolve({ data: [buildStagedProvider({ id: 'canonical-provider' })], error: null });

    // Assert: the deferred race is deterministic and no stale review can write any table.
    await expect(confirmation).resolves.toMatchObject({ status: 'blocked' });
    await expect(Promise.all([
      db.providers.toArray(), db.charging_plans.toArray(), db.provider_plan_selections.toArray(),
      db.sessions.toArray(), db.sync_outbox.toArray(), db.provider_reconciliations.toArray(),
    ])).resolves.toEqual([
      [{ ...stagedProvider, updated_at: new Date('2026-08-25T10:05:00.000Z') }],
      ...before.slice(1),
    ]);
  });

  it('blocks durable evidence alone when no terminal trigger and postcondition exist', async () => {
    // Arrange: completion evidence is proof only when its exact durable state also exists.
    const terminalOutboxId = 999;
    await db.provider_reconciliations.add({
      terminal_outbox_id: terminalOutboxId,
      user_id: 'user-1',
      staged_provider_id: 'staged-provider',
      canonical_provider_id: 'canonical-provider',
      affected_row_ids: { charging_plan_ids: [], selection_ids: [], session_ids: [] },
      affected_outbox_ids: [],
      review_serialization: 'review',
      completed_at: new Date('2026-08-25T10:05:00.000Z'),
    });

    // Act and Assert: a record cannot substitute for the missing terminal/current graph proof.
    await expect(prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId }))
      .resolves.toMatchObject({ status: 'blocked' });
  });

  it('keeps reconnect and outbox-triggered stale deletion outside deferred confirmation exclusivity through logout', async () => {
    // Arrange: confirmation holds the shared lock at a deferred preflight while another runtime queues work.
    installQueuedWebLocks();
    const stagedProvider = buildStagedProvider();
    await db.providers.add(stagedProvider);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const enteredPreflight = createDeferred<void>();
    const releasePreflight = createDeferred<{ data: unknown; error: unknown }>();
    supabaseMock.from
      .mockImplementationOnce(() => {
        enteredPreflight.resolve();
        return createRemoteQueryFromResult(releasePreflight.promise);
      })
      .mockImplementation((table: string) => createRemoteQuery(
        table === 'providers' ? [buildStagedProvider({ id: 'canonical-provider' })] : [],
      ));
    let triggerReconnect: (() => void) | undefined;
    let triggerOutboxCreate: (() => void) | undefined;
    const deletionAttempts = vi.fn(async () => {
      await db.sync_outbox.delete(terminalOutboxId);
    });
    const runtimeDeps: SyncRuntimeDeps = {
      loadSyncEngine: vi.fn(async () => ({
        initialSync: vi.fn(async () => ({
          providers: { status: 'ready' as const },
          charging_plans: { status: 'ready' as const },
          sessions: { status: 'ready' as const },
        })),
        processOutbox: deletionAttempts,
      })),
      addOnlineListener: (listener) => {
        triggerReconnect = listener;
        return () => undefined;
      },
      addVisibleListener: () => () => undefined,
      subscribeOutboxCreates: (listener) => {
        triggerOutboxCreate = listener;
        return () => undefined;
      },
      logger: { error: vi.fn() },
    };

    // Act: once confirmation owns the lock, queue both runtime triggers and dispose before release.
    const confirmation = providerConflictRecoveryService.confirmProviderConflictRecovery(preparation.descriptor);
    await enteredPreflight.promise;
    const dispose = startSyncRuntime({ userId: 'user-1' }, runtimeDeps);
    triggerReconnect?.();
    triggerOutboxCreate?.();
    const logout = dispose();

    // Assert: no queued pass may upload or delete the same terminal item during confirmation.
    expect(deletionAttempts).not.toHaveBeenCalled();
    expect(await db.sync_outbox.get(terminalOutboxId)).toMatchObject(buildTerminalOutbox());
    releasePreflight.resolve({ data: [buildStagedProvider({ id: 'canonical-provider' })], error: null });
    await expect(confirmation).resolves.toMatchObject({ status: 'reconciled' });
    await logout;
    expect(deletionAttempts).not.toHaveBeenCalled();
  });

  it('rebinds selections and plan-mode sessions without changing snapshots or stable IDs', async () => {
    // Arrange: the full staged graph includes one tariff, selection, and plan-priced session.
    const stagedProvider = buildStagedProvider();
    const stagedPlan = buildChargingPlan({ id: 'downstream-plan', provider_id: stagedProvider.id });
    const selection: ProviderPlanSelection = {
      id: 'downstream-selection',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      tariff_plan_id: stagedPlan.id,
      valid_from: new Date('2026-08-25T00:00:00.000Z'),
      valid_to: null,
      price_snapshot: { label: 'Canonical plan', kWhPrice: 79 },
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    };
    const session: Extract<ChargingSession, { session_mode: 'plan' }> = {
      id: 'downstream-session',
      user_id: 'user-1',
      provider_id: stagedProvider.id,
      provider_name_snapshot: 'Ionity',
      tariff_plan_id: stagedPlan.id,
      plan_selection_id: selection.id,
      charging_plan_name_snapshot: 'Canonical plan',
      session_timestamp: new Date('2026-08-25T10:00:00.000Z'),
      charging_type: 'DC',
      kwh_billed: 10,
      total_cost: 790,
      session_mode: 'plan',
      applied_session_fee: 0,
      created_at: new Date('2026-08-25T10:00:00.000Z'),
      updated_at: new Date('2026-08-25T10:00:00.000Z'),
    };
    await db.providers.add(stagedProvider);
    await db.charging_plans.add(stagedPlan);
    await db.provider_plan_selections.add(selection);
    await db.sessions.add(session);
    const terminalOutboxId = await db.sync_outbox.add(buildTerminalOutbox());
    await db.sync_outbox.bulkAdd([
      { table_name: 'charging_plans', action: 'INSERT', payload: stagedPlan, timestamp: new Date('2026-08-25T10:02:00.000Z') },
      { table_name: 'provider_plan_selections', action: 'INSERT', payload: selection, timestamp: new Date('2026-08-25T10:03:00.000Z') },
      { table_name: 'sessions', action: 'INSERT', payload: session, timestamp: new Date('2026-08-25T10:04:00.000Z') },
    ]);
    const preparation = await prepareProviderConflictRecovery({ userId: 'user-1', terminalOutboxId });
    expect(preparation).toMatchObject({ status: 'ready' });
    if (preparation.status !== 'ready') return;
    const confirm = (providerConflictRecoveryService as {
      confirmProviderConflictRecovery?: (descriptor: ProviderConflictRecoveryDescriptor) => Promise<unknown>;
    }).confirmProviderConflictRecovery;
    expect(confirm).toBeTypeOf('function');
    if (!confirm) return;

    // Act: confirm the complete reviewed graph.
    await confirm(preparation.descriptor);

    // Assert: only relational provider IDs move; immutable snapshots and foreign keys stay intact.
    expect(await db.charging_plans.get(stagedPlan.id)).toMatchObject({ provider_id: 'canonical-provider' });
    expect(await db.provider_plan_selections.get(selection.id)).toEqual({
      ...selection,
      provider_id: 'canonical-provider',
    });
    expect(await db.sessions.get(session.id)).toEqual({
      ...session,
      provider_id: 'canonical-provider',
    });
    const rewrittenOutbox = await db.sync_outbox.toArray();
    expect(rewrittenOutbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ payload: expect.objectContaining({ id: stagedPlan.id, provider_id: 'canonical-provider' }) }),
      expect.objectContaining({ payload: expect.objectContaining({ id: selection.id, provider_id: 'canonical-provider' }) }),
      expect.objectContaining({ payload: expect.objectContaining({ id: session.id, provider_id: 'canonical-provider' }) }),
    ]));
  });
});
