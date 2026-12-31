import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest'
import {
  clearLocalUserData,
  db,
  type Provider,
  type ChargingPlan,
  type ChargingSession,
  type ProviderPlanSelection,
  type SyncOutbox
} from '../../../infra/db'
import Dexie, { type CreatingHookContext, type Transaction } from 'dexie'
import {
  describePendingSync, describeUploadRecovery, processOutbox as replayForOwner, initialSync as pullForOwner,
  type InitialSyncOptions, type ProcessOutboxOptions,
} from './syncEngine'
import { supabase } from '../../../infra/supabase'
import 'fake-indexeddb/auto'
import { changeTariff, getChargingPlanVersions, saveProvider, setActivePlanSelection } from '../../charging-plans'
import { getSessions, saveSession } from '../../charging-sessions'

// Bind service calls to the authenticated fixture owner, including the original loss witness.
const initialSync = (options: Partial<InitialSyncOptions> = {}) => pullForOwner({ userId: 'user-1', ...options })
const processOutbox = (options: Partial<ProcessOutboxOptions> = {}) => replayForOwner({ userId: 'user-1', ...options })

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`)

function buildProvider(overrides: Partial<Provider> = {}): Provider {
  const now = new Date('2026-05-21T00:00:00.000Z')
  return {
    id: 'provider-default',
    user_id: 'user-1',
    name: 'Ionity',
    created_at: now,
    updated_at: now,
    ...overrides
  }
}

function buildChargingPlan(overrides: Partial<ChargingPlan> = {}): ChargingPlan {
  const now = new Date('2026-05-21T00:00:00.000Z')
  return {
    id: 'plan-default',
    user_id: 'user-1',
    provider_id: 'provider-default',
    name: 'Default Plan',
    valid_from: new Date(),
          valid_to: null,
    ac_price_per_kwh: 49, dc_price_per_kwh: 79 ,
      monthly_base_fee: 0,
      session_fee: 0,
    created_at: now,
    updated_at: now,
    ...overrides
  }
}

function buildPrices(overrides: Partial<{
  ac_price_per_kwh: number
  dc_price_per_kwh: number
  roaming_ac_price_per_kwh: number
  roaming_dc_price_per_kwh: number
  monthly_base_fee: number
  session_fee: number
}> = {}) {
  return {
    monthly_base_fee: 0,
    session_fee: 0,
    ...overrides,
  }
}

function normalizePlanDate(value: Date | null | undefined): number {
  return value == null ? Number.POSITIVE_INFINITY : value.getTime()
}

function hasRemoteOverlap(candidate: ChargingPlan, remotePlans: ChargingPlan[]): boolean {
  return remotePlans.some((remotePlan) => {
    if (remotePlan.id === candidate.id || remotePlan.deleted_at) {
      return false
    }

    if (
      remotePlan.user_id !== candidate.user_id
      || remotePlan.provider_id !== candidate.provider_id
      || remotePlan.name.trim().toLowerCase() !== candidate.name.trim().toLowerCase()
    ) {
      return false
    }

    return candidate.valid_from.getTime() < normalizePlanDate(remotePlan.valid_to)
      && remotePlan.valid_from.getTime() < normalizePlanDate(candidate.valid_to)
  })
}

type SessionOverrides =
  | Partial<Extract<ChargingSession, { session_mode: 'plan' }>>
  | Partial<Extract<ChargingSession, { session_mode: 'ad_hoc' }>>

function buildChargingSession(overrides: SessionOverrides = {}): ChargingSession {
  const now = new Date('2026-05-21T00:00:00.000Z')
  return {
    id: 'session-default',
    user_id: 'user-1',
    session_timestamp: new Date('2026-05-21T12:00:00.000Z'),
    provider_id: 'provider-default',
    provider_name_snapshot: 'Ionity',
    tariff_plan_id: 'plan-default',
    charging_plan_name_snapshot: 'Default Plan',
    charging_type: 'DC',
    kwh_billed: 10,
    total_cost: 790,
    session_mode: 'plan',
    applied_dc_price_per_kwh: 79,
    applied_session_fee: 0,
    created_at: now,
    updated_at: now,
    ...overrides
  } as unknown as ChargingSession
}

function buildAdHocChargingSession(
  overrides: Partial<Extract<ChargingSession, { session_mode: 'ad_hoc' }>> = {}
): Extract<ChargingSession, { session_mode: 'ad_hoc' }> {
  const now = new Date('2026-05-21T00:00:00.000Z')
  return {
    id: 'ad-hoc-session-default',
    user_id: 'user-1',
    session_timestamp: new Date('2026-05-21T12:00:00.000Z'),
    provider_id: null,
    provider_name_snapshot: 'Cariqa',
    tariff_plan_id: null,
    charging_plan_name_snapshot: null,
    charging_type: 'DC',
    kwh_billed: 10,
    total_cost: 590,
    session_mode: 'ad_hoc',
    plan_selection_id: null,
    pricing_context: 'ad_hoc',
    ad_hoc_pricing: { cpoName: 'TEAG', pricePerKwh: 59 },
    applied_price_per_kwh: 59,
    applied_session_fee: 0,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

function buildProviderPlanSelection(overrides: Partial<ProviderPlanSelection> = {}): ProviderPlanSelection {
  const now = new Date('2026-05-21T00:00:00.000Z')
  return {
    id: 'pps-default',
    user_id: 'user-1',
    provider_id: 'provider-default',
    tariff_plan_id: 'plan-default',
    valid_from: new Date('2026-05-21T00:00:00.000Z'),
    valid_to: null,
    price_snapshot: { label: 'Default Snapshot', kWhPrice: 79 },
    created_at: now,
    updated_at: now,
    ...overrides
  }
}

// Older replay fixtures supplied only queue entries. Successful session uploads
// also require the corresponding local receipt, as a real offline save would.
async function queueWithLocalSessions(input: SyncOutbox | SyncOutbox[]) {
  const items = Array.isArray(input) ? input : [input]
  const sessions = items.filter(item => item.table_name === 'sessions').map(item => item.payload as ChargingSession)
  if (sessions.length) await db.sessions.bulkPut(sessions)
  return db.sync_outbox.bulkAdd(items)
}

/** An empty server column and an absent local value mean the same thing. */
function withoutNulls(row: object) {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null))
}

type SyncOutboxWithFailureKind = SyncOutbox & {
  failure_kind?: 'provider-name-conflict';
};

// Mock Supabase so tests can assert sync behavior without network access.
vi.mock('../../../infra/supabase', () => ({
  supabase: {
    from: vi.fn(() => ({
      upsert: vi.fn(() => Promise.resolve({ error: null }))
    }))
  }
}))

/**
 * Test suite for the offline sync engine.
 *
 * Verifies ordered outbox replay, retry preservation on Supabase failures,
 * table routing, and initial remote-to-local hydration into Dexie.
 */
describe('syncEngine', () => {
  const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

  beforeEach(async () => {
    // Keep each test's outbox/cache state independent inside fake IndexedDB.
    await db.sync_outbox.clear()
    await db.providers.clear()
    await db.charging_plans.clear()
    await db.provider_plan_selections.clear()
    await db.sessions.clear()
    vi.clearAllMocks()
    vi.mocked(supabase.from).mockReset()
    vi.mocked(supabase.from).mockImplementation(() => ({
      upsert: vi.fn(() => Promise.resolve({ error: null }))
    }) as unknown as ReturnType<typeof supabase.from>)
  })

  afterEach(() => {
    consoleErrorSpy.mockClear()
  })

  it('should process outbox items and upload to Supabase', async () => {
    // Arrange: Queue a local session write for sync.
    const session = buildChargingSession({ id: 's1', user_id: 'u1', total_cost: 100 })
    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: session,
      timestamp: new Date()
    })

    // Act: Process the outbox.
    await processOutbox({ userId: 'u1' })

    // Assert: Sessions sync to Supabase's charging_sessions table.
    expect(supabase.from).toHaveBeenCalledWith('charging_sessions')
    
    // Assert: Successful uploads are removed from the outbox.
    const outboxItems = await db.sync_outbox.toArray()
    expect(outboxItems).toHaveLength(0)
  })

  it('stops an active outbox pass without later items or local bookkeeping after disposal', async () => {
    // Arrange: Queue two ordered writes and keep the first remote upload pending.
    await queueWithLocalSessions([
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'active-upload' }),
        timestamp: new Date('2026-05-21T10:00:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'later-upload' }),
        timestamp: new Date('2026-05-21T10:01:00.000Z')
      }
    ])
    let resolveFirstUpload: (() => void) | undefined
    const mockUpsert = vi.fn((payload: { id: string }) => {
      if (payload.id === 'active-upload') {
        return new Promise<{ error: null }>((resolve) => {
          resolveFirstUpload = () => resolve({ error: null })
        })
      }
      return Promise.resolve({ error: null })
    })
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    const abortController = new AbortController()

    // Act: Abort while the first upload is active, then let its response finish.
    const processingPromise = processOutbox({ signal: abortController.signal })
    await vi.waitFor(() => {
      expect(mockUpsert).toHaveBeenCalledTimes(1)
    })
    abortController.abort()
    resolveFirstUpload?.()
    await processingPromise

    // Assert: Neither deletion/retry bookkeeping nor the later upload executes.
    expect(mockUpsert).toHaveBeenCalledTimes(1)
    const remainingItems = await db.sync_outbox.orderBy('timestamp').toArray()
    expect(remainingItems.map((item) => item.payload.id)).toEqual(['active-upload', 'later-upload'])
    expect(remainingItems[0]).not.toHaveProperty('last_attempt_at')
    expect(remainingItems[0]).not.toHaveProperty('next_attempt_at')
    expect(remainingItems[0]).not.toHaveProperty('last_error')
  })

  it('strips legacy pricing_context before uploading sessions', async () => {
    // Arrange: Queue a legacy session payload that still contains pricing_context.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({
        id: 'legacy-session',
        pricing_context: 'roaming'
      }),
      timestamp: new Date()
    })

    // Act: Process the outbox.
    await processOutbox()

    // Assert: Remote payload omits local-only legacy compatibility columns.
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.not.objectContaining({ pricing_context: expect.anything() })
    )
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('should process outbox items from oldest to newest', async () => {
    // Arrange: Queue items in insertion order that differs from timestamp order.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions([
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'newer' }),
        timestamp: new Date('2026-05-21T10:00:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'older' }),
        timestamp: new Date('2026-05-21T09:00:00.000Z')
      }
    ])

    // Act: Process the outbox.
    await processOutbox()

    // Assert: Uploads preserve local mutation chronology.
    expect(mockUpsert).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: 'older' }))
    expect(mockUpsert).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: 'newer' }))
  })

  it('should not delete outbox item if Supabase returns an error', async () => {
    // Arrange: Make Supabase return a retryable sync error.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: { message: 'Network Error' } }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 's2' }),
      timestamp: new Date()
    })

    // Act: Attempt to process the failing outbox item.
    await processOutbox()

    // Assert: Failed uploads remain queued for a later retry.
    const outboxItems = await db.sync_outbox.toArray()
    expect(outboxItems).toHaveLength(1)
  })

  it('should stop processing after the first failed outbox item', async () => {
    // Arrange: Queue two dependent writes and make the first upload fail.
    const mockUpsert = vi.fn()
      .mockResolvedValueOnce({ error: { message: 'Network Error' } })
      .mockResolvedValueOnce({ error: null })
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions([
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'blocked-first' }),
        timestamp: new Date('2026-05-21T09:00:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'blocked-second' }),
        timestamp: new Date('2026-05-21T10:00:00.000Z')
      }
    ])

    // Act: Attempt to process the outbox.
    await processOutbox()

    // Assert: Later writes are not attempted after an earlier failure.
    expect(mockUpsert).toHaveBeenCalledTimes(1)
    const outboxItems = await db.sync_outbox.orderBy('timestamp').toArray()
    expect(outboxItems.map(item => item.payload.id)).toEqual(['blocked-first', 'blocked-second'])
  })

  it('should upload provider outbox items to the providers table', async () => {
    // Arrange: Queue a provider mutation for sync.
    const provider = buildProvider({ id: 'p1', user_id: 'u1', name: 'Ionity' })
    await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: provider,
      timestamp: new Date()
    })

    // Act: Process the outbox.
    await processOutbox({ userId: 'u1' })

    // Assert: Provider mutations target the matching Supabase table.
    expect(supabase.from).toHaveBeenCalledWith('providers')
  })

  it('uploads only writable provider fields', async () => {
    // Arrange: Queue a provider payload carrying extra non-domain fields.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    const provider = buildProvider({ id: 'provider-allowlist' })

    await db.sync_outbox.add({
      table_name: 'providers',
      action: 'UPDATE',
      payload: {
        ...provider,
        unexpected_remote_flag: true as unknown,
      } as Provider,
      timestamp: new Date()
    })

    // Act: Process the outbox item.
    await processOutbox()

    // Assert: Uploads rebuild providers from the writable column contract.
    expect(mockUpsert).toHaveBeenCalledWith({
      id: provider.id,
      user_id: provider.user_id,
      name: provider.name,
      created_at: provider.created_at,
      updated_at: provider.updated_at,
      deleted_at: provider.deleted_at,
    })
  })

  it('should upload charging plan outbox items to the charging_plans table', async () => {
    // Arrange: Queue a charging plan mutation for sync.
    const plan = buildChargingPlan({ id: 'cp1', user_id: 'u1', provider_id: 'p1', name: 'Drive Free' })
    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: plan,
      timestamp: new Date()
    })

    // Act: Process the outbox.
    await processOutbox({ userId: 'u1' })

    // Assert: Charging-plan mutations target the matching Supabase table.
    expect(supabase.from).toHaveBeenCalledWith('charging_plans')
  })

  it('uploads only writable charging plan fields', async () => {
    // Arrange: Queue a charging plan payload that was cloned from a Supabase-hydrated row.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    const plan = buildChargingPlan({ id: 'generated-column-plan' })

    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'UPDATE',
      payload: {
        ...plan,
        valid_period: '[2026-01-01,infinity)' as unknown,
        unexpected_remote_flag: true as unknown,
      } as ChargingPlan,
      timestamp: new Date()
    })

    // Act: Process the outbox item.
    await processOutbox()

    // Assert: Uploads rebuild the payload from writable columns instead of replaying arbitrary fields.
    expect(mockUpsert).toHaveBeenCalledWith({
      id: plan.id,
      user_id: plan.user_id,
      provider_id: plan.provider_id,
      name: plan.name,
      valid_from: plan.valid_from,
      valid_to: plan.valid_to,
      ac_price_per_kwh: plan.ac_price_per_kwh,
      dc_price_per_kwh: plan.dc_price_per_kwh,
      roaming_ac_price_per_kwh: null,
      roaming_dc_price_per_kwh: null,
      monthly_base_fee: plan.monthly_base_fee,
      session_fee: plan.session_fee,
      affiliation: null,
      notes: null,
      created_at: plan.created_at,
      updated_at: plan.updated_at,
      deleted_at: plan.deleted_at,
    })
  })

  it('should upload provider plan selection outbox items to provider_plan_selections', async () => {
    // Arrange: Queue a provider-plan-selection mutation for sync.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    const selection = buildProviderPlanSelection({ id: 'pps-1' })
    await db.sync_outbox.add({
      table_name: 'provider_plan_selections',
      action: 'INSERT',
      payload: selection,
      timestamp: new Date()
    })

    // Act
    await processOutbox()

    // Assert
    expect(supabase.from).toHaveBeenCalledWith('provider_plan_selections')
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('uploads only writable provider plan selection fields', async () => {
    // Arrange: Queue a provider-plan-selection payload carrying extra fields.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    const selection = buildProviderPlanSelection({ id: 'pps-allowlist' })

    await db.sync_outbox.add({
      table_name: 'provider_plan_selections',
      action: 'UPDATE',
      payload: {
        ...selection,
        unexpected_remote_flag: true as unknown,
      } as ProviderPlanSelection,
      timestamp: new Date()
    })

    // Act: Process the outbox item.
    await processOutbox()

    // Assert: Uploads rebuild selections from the writable column contract.
    expect(mockUpsert).toHaveBeenCalledWith({
      id: selection.id,
      user_id: selection.user_id,
      provider_id: selection.provider_id,
      tariff_plan_id: selection.tariff_plan_id,
      valid_from: selection.valid_from,
      valid_to: selection.valid_to,
      price_snapshot: selection.price_snapshot,
      created_at: selection.created_at,
      updated_at: selection.updated_at,
      deleted_at: selection.deleted_at,
    })
  })

  it('should sync soft-delete outbox items with their deleted_at payload', async () => {
    // Arrange: Queue a soft-deleted charging plan record.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    const deletedAt = new Date('2026-05-21T11:00:00.000Z')
    const plan = buildChargingPlan({
      id: 'cp-deleted',
      user_id: 'u1',
      provider_id: 'p1',
      name: 'Old charging plan',
      deleted_at: deletedAt
    })
    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'DELETE',
      payload: plan,
      timestamp: new Date()
    })

    // Act: Process the outbox.
    await processOutbox({ userId: 'u1' })

    // Assert: Deletes are replayed as soft-delete upserts and then removed.
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'cp-deleted', deleted_at: deletedAt }))
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('should preserve outbox items when Supabase upload throws unexpectedly', async () => {
    // Arrange: Make the Supabase upload throw instead of returning an error.
    const mockUpsert = vi.fn(() => Promise.reject(new Error('Connection lost')))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 's-throw' }),
      timestamp: new Date()
    })

    // Act: Attempt to process the outbox.
    await processOutbox()

    // Assert: Thrown failures are retryable and leave the item queued.
    expect(await db.sync_outbox.count()).toBe(1)
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Unexpected sync failure for table sessions:',
      expect.any(Error)
    )
  })

  it('should record retry metadata and schedule backoff when Supabase returns an error', async () => {
    // Arrange: Make Supabase return a retryable sync error.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const mockUpsert = vi.fn(() => Promise.resolve({ error: { message: 'Network Error' } }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 'retry-me' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z')
    })

    // Act: Attempt to process the failing outbox item.
    await processOutbox({ now: () => now })

    // Assert: The failed item stays queued with first retry metadata.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem).toMatchObject({
      retry_count: 1,
      last_attempt_at: now,
      next_attempt_at: new Date('2026-05-21T12:01:00.000Z'),
      last_error: 'Network Error'
    })
  })

  it('should record retry metadata for charging_plans failures', async () => {
    // Arrange: Make charging-plan upload fail with a retryable Supabase error.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const mockUpsert = vi.fn(() => Promise.resolve({ error: { message: 'Charging-plan network error' } }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: buildChargingPlan({ id: 'cp-retry-1' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z')
    })

    // Act: Attempt to process the failing outbox item.
    await processOutbox({ now: () => now })

    // Assert: Retry metadata is written and item remains queued.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem).toMatchObject({
      retry_count: 1,
      last_attempt_at: now,
      next_attempt_at: new Date('2026-05-21T12:01:00.000Z'),
      last_error: 'Charging-plan network error'
    })
  })

  it('should record thrown error messages as retry metadata', async () => {
    // Arrange: Make Supabase throw instead of returning an error object.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const mockUpsert = vi.fn(() => Promise.reject(new Error('Connection lost')))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 'throwing-item' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z')
    })

    // Act: Attempt to process the throwing outbox item.
    await processOutbox({ now: () => now })

    // Assert: The thrown message is stored without deleting the item.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem.retry_count).toBe(1)
    expect(outboxItem.last_error).toBe('Connection lost')
    expect(outboxItem.next_attempt_at?.toISOString()).toBe('2026-05-21T12:01:00.000Z')
  })

  it('should not process an item whose next retry is scheduled in the future', async () => {
    // Arrange: Queue an item blocked by a future retry time.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 'not-yet' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
      retry_count: 1,
      next_attempt_at: new Date('2026-05-21T12:05:00.000Z')
    })

    // Act: Process before the retry window opens.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Future-scheduled items are left untouched.
    expect(mockUpsert).not.toHaveBeenCalled()
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem.payload).toMatchObject({ id: 'not-yet' })
    expect(outboxItem.retry_count).toBe(1)
  })

  it('should continue scanning and process ready items after delayed items', async () => {
    // Arrange: First item is delayed, second item is ready now.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions([
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'delayed-first' }),
        timestamp: new Date('2026-05-21T11:00:00.000Z'),
        retry_count: 1,
        next_attempt_at: new Date('2026-05-21T12:05:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'ready-second' }),
        timestamp: new Date('2026-05-21T11:01:00.000Z')
      }
    ])

    // Act: Process at a time where only the second item is eligible.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Eligible later items are processed, delayed item remains queued.
    expect(mockUpsert).toHaveBeenCalledTimes(1)
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'ready-second' }))
    const remaining = await db.sync_outbox.toArray()
    expect(remaining).toHaveLength(1)
    expect(remaining[0].payload.id).toBe('delayed-first')
  })

  it('should leave a ready tariff untouched while its provider insert is retry-delayed', async () => {
    // Arrange: Queue a delayed provider insert before its ready dependent tariff.
    const providerUpsert = vi.fn(() => Promise.resolve({ error: null }))
    const chargingPlanUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'providers') {
        return { upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>
      }
      return { upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>
    })

    await db.sync_outbox.bulkAdd([
      {
        table_name: 'providers',
        action: 'INSERT',
        payload: buildProvider({ id: 'provider-delayed' }),
        timestamp: new Date('2026-05-21T11:00:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
        next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
        last_error: 'Provider network error'
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: buildChargingPlan({
          id: 'plan-waiting-for-provider',
          provider_id: 'provider-delayed'
        }),
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
        retry_count: 0
      }
    ])

    // Act: Process while the provider retry window is still closed.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Neither row is attempted and the tariff receives no failure metadata.
    expect(providerUpsert).not.toHaveBeenCalled()
    expect(chargingPlanUpsert).not.toHaveBeenCalled()
    const remaining = await db.sync_outbox.orderBy('timestamp').toArray()
    expect(remaining).toHaveLength(2)
    expect(remaining[1]).toMatchObject({
      table_name: 'charging_plans',
      retry_count: 0
    })
    expect(remaining[1].last_attempt_at).toBeUndefined()
    expect(remaining[1].next_attempt_at).toBeUndefined()
    expect(remaining[1].last_error).toBeUndefined()
  })

  it('should upload a tariff after its provider succeeds earlier in the same pass', async () => {
    // Arrange: Queue one ready provider insert followed by its dependent tariff.
    const uploadOrder: string[] = []
    const providerUpsert = vi.fn(() => {
      uploadOrder.push('providers')
      return Promise.resolve({ error: null })
    })
    const chargingPlanUpsert = vi.fn(() => {
      uploadOrder.push('charging_plans')
      return Promise.resolve({ error: null })
    })
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'providers') {
        return { upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>
      }
      return { upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>
    })

    await db.sync_outbox.bulkAdd([
      {
        table_name: 'providers',
        action: 'INSERT',
        payload: buildProvider({ id: 'provider-ready' }),
        timestamp: new Date('2026-05-21T11:00:00.000Z')
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: buildChargingPlan({
          id: 'plan-ready-after-provider',
          provider_id: 'provider-ready'
        }),
        timestamp: new Date('2026-05-21T11:01:00.000Z')
      }
    ])

    // Act: Process both ready dependency-ordered rows.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Provider success releases the tariff later in the same pass.
    expect(uploadOrder).toEqual(['providers', 'charging_plans'])
    expect(await db.sync_outbox.count()).toBe(0)
  })
  it.each([
    {
      description: 'a provider insert blocks a charging-plan INSERT',
      parentTable: 'providers' as const,
      parentPayload: () => buildProvider({ id: 'pending-provider' }),
      childTable: 'charging_plans' as const,
      childAction: 'INSERT' as const,
      childPayload: () => buildChargingPlan({
        id: 'pending-provider-plan',
        provider_id: 'pending-provider',
      }),
    },
    {
      description: 'a provider insert blocks a selection UPDATE',
      parentTable: 'providers' as const,
      parentPayload: () => buildProvider({ id: 'pending-provider' }),
      childTable: 'provider_plan_selections' as const,
      childAction: 'UPDATE' as const,
      childPayload: () => buildProviderPlanSelection({
        id: 'pending-provider-selection',
        provider_id: 'pending-provider',
      }),
    },
    {
      description: 'a provider insert blocks a session soft-delete',
      parentTable: 'providers' as const,
      parentPayload: () => buildProvider({ id: 'pending-provider' }),
      childTable: 'sessions' as const,
      childAction: 'DELETE' as const,
      childPayload: () => buildChargingSession({
        id: 'pending-provider-session',
        provider_id: 'pending-provider',
      }),
    },
    {
      description: 'a charging-plan insert blocks a selection INSERT',
      parentTable: 'charging_plans' as const,
      parentPayload: () => buildChargingPlan({ id: 'pending-plan' }),
      childTable: 'provider_plan_selections' as const,
      childAction: 'INSERT' as const,
      childPayload: () => buildProviderPlanSelection({
        id: 'pending-plan-selection',
        tariff_plan_id: 'pending-plan',
      }),
    },
    {
      description: 'a charging-plan insert blocks a session UPDATE',
      parentTable: 'charging_plans' as const,
      parentPayload: () => buildChargingPlan({ id: 'pending-plan' }),
      childTable: 'sessions' as const,
      childAction: 'UPDATE' as const,
      childPayload: () => buildChargingSession({
        id: 'pending-plan-session',
        tariff_plan_id: 'pending-plan',
        plan_selection_id: null,
      }),
    },
    {
      description: 'a selection insert blocks a session soft-delete',
      parentTable: 'provider_plan_selections' as const,
      parentPayload: () => buildProviderPlanSelection({ id: 'pending-selection' }),
      childTable: 'sessions' as const,
      childAction: 'DELETE' as const,
      childPayload: () => buildChargingSession({
        id: 'pending-selection-session',
        plan_selection_id: 'pending-selection',
      }),
    },
  ])('$description while the parent is retry-delayed', async ({
    parentTable,
    parentPayload,
    childTable,
    childAction,
    childPayload,
  }) => {
    // Arrange: Leave the parent pending and give the child existing retry metadata.
    const parent = parentPayload()
    const child = childPayload()
    const childRetryMetadata = {
      retry_count: 4,
      last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
      next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
      last_error: 'Previous child failure',
    }
    const childOutboxId = await queueWithLocalSessions({
      table_name: childTable,
      action: childAction,
      payload: child,
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
      ...childRetryMetadata,
    })
    await db.sync_outbox.add({
      table_name: parentTable,
      action: 'INSERT',
      payload: parent,
      timestamp: new Date('2026-05-21T11:01:00.000Z'),
      retry_count: 1,
      last_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
      next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
      last_error: 'Parent retry is not ready',
    })
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Process with the parent still outside its retry window.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: The child is untouched, including all retry metadata.
    expect(mockUpsert).not.toHaveBeenCalledWith(expect.objectContaining({ id: child.id }))
    await expect(db.sync_outbox.get(childOutboxId)).resolves.toMatchObject(childRetryMetadata)
  })

  it.each([
    {
      description: 'a provider insert blocks a selection INSERT',
      parentTable: 'providers' as const,
      parentPayload: () => buildProvider({ id: 'terminal-provider' }),
      childTable: 'provider_plan_selections' as const,
      childAction: 'INSERT' as const,
      childPayload: () => buildProviderPlanSelection({
        id: 'terminal-provider-selection',
        provider_id: 'terminal-provider',
      }),
      parentFailure: {
        last_error: 'Provider name already exists remotely (active, case-insensitive)',
        failure_kind: 'provider-name-conflict' as const,
      },
    },
    {
      description: 'a charging-plan insert blocks a session UPDATE',
      parentTable: 'charging_plans' as const,
      parentPayload: () => buildChargingPlan({ id: 'terminal-plan' }),
      childTable: 'sessions' as const,
      childAction: 'UPDATE' as const,
      childPayload: () => buildChargingSession({
        id: 'terminal-plan-session',
        tariff_plan_id: 'terminal-plan',
        plan_selection_id: null,
      }),
      parentFailure: {
        last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
      },
    },
    {
      description: 'a selection insert blocks a session soft-delete',
      parentTable: 'provider_plan_selections' as const,
      parentPayload: () => buildProviderPlanSelection({ id: 'terminal-selection' }),
      childTable: 'sessions' as const,
      childAction: 'DELETE' as const,
      childPayload: () => buildChargingSession({
        id: 'terminal-selection-session',
        plan_selection_id: 'terminal-selection',
      }),
      parentFailure: {
        last_error: 'Permanent selection failure',
      },
    },
  ])('$description while the parent is terminal', async ({
    parentTable,
    parentPayload,
    childTable,
    childAction,
    childPayload,
    parentFailure,
  }) => {
    // Arrange: Persist a terminal parent insert before its dependent mutation.
    const parent = parentPayload()
    const child = childPayload()
    const childOutboxId = await queueWithLocalSessions({
      table_name: childTable,
      action: childAction,
      payload: child,
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
      retry_count: 3,
      last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
      next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
      last_error: 'Previous child failure',
    })
    await db.sync_outbox.add({
      table_name: parentTable,
      action: 'INSERT',
      payload: parent,
      timestamp: new Date('2026-05-21T11:01:00.000Z'),
      retry_count: 1,
      last_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
      ...parentFailure,
    } as SyncOutbox)
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Process a queue whose parent cannot be retried automatically.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Neither the terminal parent nor its dependent child is uploaded.
    expect(mockUpsert).not.toHaveBeenCalled()
    await expect(db.sync_outbox.get(childOutboxId)).resolves.toMatchObject({
      retry_count: 3,
      last_error: 'Previous child failure',
    })
  })

  it('blocks a selected session on a pending selection but uploads an unselected session whose plan is ready', async () => {
    // Arrange: Keep only the selection pending; both sessions reference the same ready plan.
    const selectedSession = buildChargingSession({
      id: 'selection-dependent-session',
      plan_selection_id: 'selection-pending',
    })
    const unselectedSession = buildChargingSession({
      id: 'plan-only-session',
      plan_selection_id: null,
    })
    const selectedOutboxId = await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: selectedSession,
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
      retry_count: 2,
      last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
      next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
      last_error: 'Previous selected-session failure',
    })
    await queueWithLocalSessions([
      {
        table_name: 'provider_plan_selections',
        action: 'INSERT',
        payload: buildProviderPlanSelection({ id: 'selection-pending' }),
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
        next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
        last_error: 'Selection retry is not ready',
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: unselectedSession,
        timestamp: new Date('2026-05-21T11:02:00.000Z'),
      },
    ])
    const uploadIds: string[] = []
    const mockUpsert = vi.fn((payload: { id: string }) => {
      uploadIds.push(payload.id)
      return Promise.resolve({ error: null })
    })
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Process while the selection insert remains delayed.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Only the plan-only session uploads and the selected session remains unchanged.
    expect(uploadIds).toEqual(['plan-only-session'])
    await expect(db.sync_outbox.get(selectedOutboxId)).resolves.toMatchObject({
      retry_count: 2,
      last_error: 'Previous selected-session failure',
    })
  })

  it('retains a dependency count when one duplicate parent insert succeeds while another remains pending', async () => {
    // Arrange: Queue duplicate provider inserts followed by a plan insert.
    const provider = buildProvider({ id: 'duplicate-provider' })
    const childPlan = buildChargingPlan({
      id: 'duplicate-provider-plan',
      provider_id: provider.id,
    })
    await db.sync_outbox.bulkAdd([
      {
        table_name: 'providers',
        action: 'INSERT',
        payload: provider,
        timestamp: new Date('2026-05-21T11:00:00.000Z'),
      },
      {
        table_name: 'providers',
        action: 'INSERT',
        payload: provider,
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
        next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
        last_error: 'Duplicate provider insert is delayed',
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: childPlan,
        timestamp: new Date('2026-05-21T11:02:00.000Z'),
      },
    ])
    const uploadIds: string[] = []
    const mockUpsert = vi.fn((payload: { id: string }) => {
      uploadIds.push(payload.id)
      return Promise.resolve({ error: null })
    })
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Let the ready duplicate succeed while the second remains delayed.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: The unresolved duplicate continues to block its child.
    expect(uploadIds).toEqual(['duplicate-provider'])
    expect(await db.sync_outbox.where('table_name').equals('charging_plans').count()).toBe(1)
  })

  it('replays a newer plan repair, retires its terminal insert, and releases the dependent selection', async () => {
    // Arrange: A terminal plan insert is followed by a same-ID repair and dependent selection.
    const plan = buildChargingPlan({ id: 'superseded-plan' })
    const repairedPlan = buildChargingPlan({
      id: plan.id,
      name: 'Repaired superseded plan',
    })
    const selection = buildProviderPlanSelection({
      id: 'superseded-plan-selection',
      tariff_plan_id: plan.id,
    })
    await db.sync_outbox.bulkAdd([
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: plan,
        timestamp: new Date('2026-05-21T11:00:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
        last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
      },
      {
        table_name: 'charging_plans',
        action: 'UPDATE',
        payload: repairedPlan,
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
      },
      {
        table_name: 'provider_plan_selections',
        action: 'INSERT',
        payload: selection,
        timestamp: new Date('2026-05-21T11:02:00.000Z'),
      },
    ])
    const uploads: string[] = []
    const uploadedPlanNames: string[] = []
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      upsert: vi.fn((payload: { id: string; name?: string }) => {
        uploads.push(`${tableName}:${payload.id}`)
        if (tableName === 'charging_plans') uploadedPlanNames.push(payload.name ?? '')
        return Promise.resolve({ error: null })
      }),
    }) as unknown as ReturnType<typeof supabase.from>)

    const rows = await db.sync_outbox.toArray()
    expect(await describeUploadRecovery([rows[0]])).toEqual({ overlap: true })
    expect(await describeUploadRecovery(rows)).toEqual({ overlap: true, retry: true })
    // Act: Process the terminal insert, repair, and dependent mutation in one pass.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: The repair replaces the terminal insert before its selection uploads.
    expect(uploads).toEqual([
      'charging_plans:superseded-plan',
      'provider_plan_selections:superseded-plan-selection',
    ])
    expect(uploadedPlanNames).toEqual(['Repaired superseded plan'])
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('stops at a persisted generic plan terminal failure before unrelated ready work', async () => {
    // Arrange: Persist a non-overlap terminal plan failure ahead of a ready unrelated session.
    const unrelatedRetryMetadata = {
      retry_count: 2,
      last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
      next_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
      last_error: 'Previous unrelated session failure',
    }
    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: buildChargingPlan({ id: 'generic-terminal-plan' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
      retry_count: 1,
      last_attempt_at: new Date('2026-05-21T11:50:00.000Z'),
      last_error: 'Validation failed for charging_plans: generic constraint',
    })
    const unrelatedOutboxId = await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 'unrelated-after-generic-terminal' }),
      timestamp: new Date('2026-05-21T11:01:00.000Z'),
      ...unrelatedRetryMetadata,
    })
    const planUpsert = vi.fn(() => Promise.resolve({
      error: { code: '23514', message: 'generic charging-plan constraint' },
    }))
    const sessionUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      upsert: tableName === 'charging_plans' ? planUpsert : sessionUpsert,
    }) as unknown as ReturnType<typeof supabase.from>)

    expect(await describeUploadRecovery(await db.sync_outbox.toArray())).toEqual({ blocked: true })
    // Act: Process the persisted generic terminal state and following ready row.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Generic terminal failures retain the stop policy and do not touch later work.
    expect(planUpsert).not.toHaveBeenCalled()
    expect(sessionUpsert).not.toHaveBeenCalled()
    await expect(db.sync_outbox.get(unrelatedOutboxId)).resolves.toMatchObject(unrelatedRetryMetadata)
  })

  it('stops at a generic terminal plan even when its provider insert is retry-delayed', async () => {
    // Arrange: Queue a delayed provider, its generic terminal plan, and unrelated ad-hoc work.
    const provider = buildProvider({ id: 'delayed-generic-terminal-provider' })
    const terminalPlan = buildChargingPlan({
      id: 'generic-terminal-plan-with-delayed-provider',
      provider_id: provider.id,
    })
    const unrelatedSession = buildAdHocChargingSession({
      id: 'unrelated-ad-hoc-after-generic-terminal',
    })
    await queueWithLocalSessions([
      {
        table_name: 'providers',
        action: 'INSERT',
        payload: provider,
        timestamp: new Date('2026-05-21T11:00:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
        next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
        last_error: 'Provider retry is not ready',
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: terminalPlan,
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:56:00.000Z'),
        last_error: 'Validation failed for charging_plans: generic constraint',
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: unrelatedSession,
        timestamp: new Date('2026-05-21T11:02:00.000Z'),
      },
    ])
    const rowsBefore = await db.sync_outbox.toArray()
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Process the delayed-parent queue containing a generic terminal row.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: The generic terminal stops replay and leaves every persisted row unchanged.
    expect(mockUpsert).not.toHaveBeenCalled()
    expect(await db.sync_outbox.toArray()).toEqual(rowsBefore)
  })

  it('replays a repair after two terminal overlap inserts and releases its selection', async () => {
    // Arrange: Queue two terminal versions of one plan before a repaired update and selection.
    const firstTerminalPlan = buildChargingPlan({ id: 'duplicate-terminal-plan', name: 'First overlap' })
    const secondTerminalPlan = buildChargingPlan({ id: firstTerminalPlan.id, name: 'Second overlap' })
    const repairedPlan = buildChargingPlan({ id: firstTerminalPlan.id, name: 'Repaired duplicate plan' })
    const selection = buildProviderPlanSelection({
      id: 'duplicate-terminal-plan-selection',
      tariff_plan_id: firstTerminalPlan.id,
    })
    await db.sync_outbox.bulkAdd([
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: firstTerminalPlan,
        timestamp: new Date('2026-05-21T11:00:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
        last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: secondTerminalPlan,
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:56:00.000Z'),
        last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
      },
      {
        table_name: 'charging_plans',
        action: 'UPDATE',
        payload: repairedPlan,
        timestamp: new Date('2026-05-21T11:02:00.000Z'),
      },
      {
        table_name: 'provider_plan_selections',
        action: 'INSERT',
        payload: selection,
        timestamp: new Date('2026-05-21T11:03:00.000Z'),
      },
    ])
    const uploads: Array<{ tableName: string; id: string; name?: string }> = []
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      upsert: vi.fn((payload: { id: string; name?: string }) => {
        uploads.push({ tableName, id: payload.id, name: payload.name })
        return Promise.resolve({ error: null })
      }),
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Process the duplicate terminal inserts and newer repair.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Only the repaired plan and then its selection upload, draining all rows.
    expect(uploads).toEqual([
      { tableName: 'charging_plans', id: 'duplicate-terminal-plan', name: 'Repaired duplicate plan' },
      { tableName: 'provider_plan_selections', id: 'duplicate-terminal-plan-selection', name: undefined },
    ])
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('keeps a repair blocked when a same-ID insert remains retry-delayed', async () => {
    // Arrange: Queue one terminal overlap and one retry-delayed insert before a repair and selection.
    const terminalPlan = buildChargingPlan({ id: 'mixed-terminal-delayed-plan', name: 'Terminal overlap' })
    const delayedPlan = buildChargingPlan({ id: terminalPlan.id, name: 'Retry-delayed overlap' })
    const repairedPlan = buildChargingPlan({ id: terminalPlan.id, name: 'Blocked mixed repair' })
    const selection = buildProviderPlanSelection({
      id: 'mixed-terminal-delayed-selection',
      tariff_plan_id: terminalPlan.id,
    })
    await db.sync_outbox.bulkAdd([
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: terminalPlan,
        timestamp: new Date('2026-05-21T11:00:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
        last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: delayedPlan,
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:56:00.000Z'),
        next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
        last_error: 'Retry-delayed insert',
      },
      {
        table_name: 'charging_plans',
        action: 'UPDATE',
        payload: repairedPlan,
        timestamp: new Date('2026-05-21T11:02:00.000Z'),
      },
      {
        table_name: 'provider_plan_selections',
        action: 'INSERT',
        payload: selection,
        timestamp: new Date('2026-05-21T11:03:00.000Z'),
      },
    ])
    const rowsBefore = await db.sync_outbox.toArray()
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Process a queue whose terminal parent cannot retire every same-ID insert.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: The mixed parent state blocks the repair and preserves every outbox payload and retry field.
    expect(mockUpsert).not.toHaveBeenCalled()
    expect(await db.sync_outbox.toArray()).toEqual(rowsBefore)
  })

  it.each([
    {
      description: 'replays when the terminal insert has the lower tied timestamp ID',
      terminalBeforeRepair: true,
      shouldReplay: true,
    },
    {
      description: 'blocks when the terminal insert has the higher tied timestamp ID',
      terminalBeforeRepair: false,
      shouldReplay: false,
    },
  ])('$description', async ({ terminalBeforeRepair, shouldReplay }) => {
    // Arrange: Tie timestamps so Dexie outbox IDs are the only supersession ordering boundary.
    const timestamp = new Date('2026-05-21T11:00:00.000Z')
    const terminalPlan = buildChargingPlan({ id: 'tied-supersession-plan', name: 'Terminal tied plan' })
    const repairedPlan = buildChargingPlan({ id: terminalPlan.id, name: 'Repaired tied plan' })
    const selection = buildProviderPlanSelection({
      id: 'tied-supersession-selection',
      tariff_plan_id: terminalPlan.id,
    })
    const terminalInsert: SyncOutbox = {
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: terminalPlan,
      timestamp,
      retry_count: 1,
      last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
      last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
    }
    const repairUpdate: SyncOutbox = {
      table_name: 'charging_plans',
      action: 'UPDATE',
      payload: repairedPlan,
      timestamp,
    }
    const dependentSelection: SyncOutbox = {
      table_name: 'provider_plan_selections',
      action: 'INSERT',
      payload: selection,
      timestamp,
    }
    await db.sync_outbox.bulkAdd(
      terminalBeforeRepair
        ? [terminalInsert, repairUpdate, dependentSelection]
        : [repairUpdate, terminalInsert, dependentSelection],
    )
    const rowsBefore = await db.sync_outbox.toArray()
    const uploads: Array<{ tableName: string; id: string; name?: string }> = []
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      upsert: vi.fn((payload: { id: string; name?: string }) => {
        uploads.push({ tableName, id: payload.id, name: payload.name })
        return Promise.resolve({ error: null })
      }),
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Process the tied graph once.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Only the higher-ID repair may supersede the lower-ID terminal insert.
    if (shouldReplay) {
      expect(uploads).toEqual([
        { tableName: 'charging_plans', id: 'tied-supersession-plan', name: 'Repaired tied plan' },
        { tableName: 'provider_plan_selections', id: 'tied-supersession-selection', name: undefined },
      ])
      expect(await db.sync_outbox.toArray()).toEqual([])
      return
    }

    expect(uploads).toEqual([])
    expect(await db.sync_outbox.toArray()).toEqual(rowsBefore)
  })

  it('does not let an earlier plan update supersede a later terminal insert', async () => {
    // Arrange: Place a repair before, rather than after, the terminal insert it would need to supersede.
    const terminalPlan = buildChargingPlan({ id: 'later-terminal-plan', name: 'Later terminal plan' })
    const earlyRepair = buildChargingPlan({ id: terminalPlan.id, name: 'Too early repair' })
    const selection = buildProviderPlanSelection({
      id: 'later-terminal-plan-selection',
      tariff_plan_id: terminalPlan.id,
    })
    await db.sync_outbox.bulkAdd([
      {
        table_name: 'charging_plans',
        action: 'UPDATE',
        payload: earlyRepair,
        timestamp: new Date('2026-05-21T11:00:00.000Z'),
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: terminalPlan,
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
        last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
      },
      {
        table_name: 'provider_plan_selections',
        action: 'INSERT',
        payload: selection,
        timestamp: new Date('2026-05-21T11:02:00.000Z'),
      },
    ])
    const rowsBefore = await db.sync_outbox.toArray()
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Process the update that precedes its terminal parent insert.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: The later terminal insert remains a boundary and releases nothing.
    expect(mockUpsert).not.toHaveBeenCalled()
    expect(await db.sync_outbox.toArray()).toEqual(rowsBefore)
  })

  it('replays a reversed and tied plan graph to a fixed point in foreign-key order', async () => {
    // Arrange: Queue session, selection, and plan in reverse order with tied timestamps.
    const timestamp = new Date('2026-05-21T11:00:00.000Z')
    const plan = buildChargingPlan({ id: 'fixed-point-plan' })
    const selection = buildProviderPlanSelection({
      id: 'fixed-point-selection',
      tariff_plan_id: plan.id,
    })
    const session = buildChargingSession({
      id: 'fixed-point-session',
      tariff_plan_id: plan.id,
      plan_selection_id: selection.id,
    })
    await queueWithLocalSessions([
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: session,
        timestamp,
      },
      {
        table_name: 'provider_plan_selections',
        action: 'INSERT',
        payload: selection,
        timestamp,
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: plan,
        timestamp,
      },
    ])
    const uploadTables: string[] = []
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      upsert: vi.fn((payload: { id: string }) => {
        uploadTables.push(`${tableName}:${payload.id}`)
        return Promise.resolve({ error: null })
      }),
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Run one replay pass.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: Deferred children are reconsidered until the graph drains in dependency order.
    expect(uploadTables).toEqual([
      'charging_plans:fixed-point-plan',
      'provider_plan_selections:fixed-point-selection',
      'charging_sessions:fixed-point-session',
    ])
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('reconstructs pending dependency state from the durable outbox on a later pass', async () => {
    // Arrange: Persist a delayed plan and its ready selection.
    const plan = buildChargingPlan({ id: 'reload-plan' })
    const selection = buildProviderPlanSelection({
      id: 'reload-selection',
      tariff_plan_id: plan.id,
    })
    await db.sync_outbox.bulkAdd([
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: plan,
        timestamp: new Date('2026-05-21T11:01:00.000Z'),
        retry_count: 1,
        last_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
        next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
        last_error: 'Plan retry is not ready',
      },
      {
        table_name: 'provider_plan_selections',
        action: 'INSERT',
        payload: selection,
        timestamp: new Date('2026-05-21T11:02:00.000Z'),
      },
    ])
    const uploadIds: string[] = []
    const mockUpsert = vi.fn((payload: { id: string }) => {
      uploadIds.push(payload.id)
      return Promise.resolve({ error: null })
    })
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: First pass sees no progress; releasing the parent simulates a reloaded runtime.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })
    const [parent] = await db.sync_outbox.where('table_name').equals('charging_plans').toArray()
    await db.sync_outbox.update(parent.id!, {
      retry_count: 0,
      last_attempt_at: undefined,
      next_attempt_at: undefined,
      last_error: undefined,
    })
    await processOutbox({ now: () => new Date('2026-05-21T12:06:00.000Z') })

    // Assert: The first pass did not touch the child and the second pass drains both.
    expect(uploadIds).toEqual(['reload-plan', 'reload-selection'])
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('terminates a no-progress pass without retrying terminal parents or descendants', async () => {
    // Arrange: The terminal selection and dependent session cannot make progress.
    const session = buildChargingSession({
      id: 'no-progress-session',
      plan_selection_id: 'no-progress-selection',
    })
    const sessionOutboxId = await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: session,
      timestamp: new Date('2026-05-21T11:01:00.000Z'),
      retry_count: 5,
      last_attempt_at: new Date('2026-05-21T11:55:00.000Z'),
      next_attempt_at: new Date('2026-05-21T12:05:00.000Z'),
      last_error: 'Previous session failure',
    })
    await db.sync_outbox.add({
      table_name: 'provider_plan_selections',
      action: 'INSERT',
      payload: buildProviderPlanSelection({ id: 'no-progress-selection' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
      retry_count: 1,
      last_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
      last_error: 'Terminal selection failure',
    })
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({
      upsert: mockUpsert,
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Run repeated passes; a fixed point must terminate deterministically.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })
    await processOutbox({ now: () => new Date('2026-05-21T12:01:00.000Z') })

    // Assert: No item is retried and the child metadata remains unchanged.
    expect(mockUpsert).not.toHaveBeenCalled()
    await expect(db.sync_outbox.get(sessionOutboxId)).resolves.toMatchObject({
      retry_count: 5,
      last_error: 'Previous session failure',
    })
  })


  it('should retain a provider-name conflict, block its tariff, and sync unrelated ready work', async () => {
    // Arrange: Reject the provider with the named remote uniqueness constraint.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const providerUpsert = vi.fn(() => Promise.resolve({
      error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "providers_user_name_active_unique"'
      }
    }))
    const chargingPlanUpsert = vi.fn(() => Promise.resolve({ error: null }))
    const chargingSessionUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'providers') {
        return { upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>
      }
      if (tableName === 'charging_plans') {
        return { upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>
      }
      return { upsert: chargingSessionUpsert } as unknown as ReturnType<typeof supabase.from>
    })

    await queueWithLocalSessions([
      {
        table_name: 'providers',
        action: 'INSERT',
        payload: buildProvider({ id: 'provider-name-conflict' }),
        timestamp: new Date('2026-05-21T11:00:00.000Z')
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: buildChargingPlan({
          id: 'plan-blocked-by-provider-conflict',
          provider_id: 'provider-name-conflict'
        }),
        timestamp: new Date('2026-05-21T11:01:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'unrelated-ready-session' }),
        timestamp: new Date('2026-05-21T11:02:00.000Z')
      }
    ])

    // Act: Process the pass containing the terminal provider conflict.
    await processOutbox({ now: () => now })

    // Assert: The conflict is terminal, its tariff is untouched, and unrelated work drains.
    expect(providerUpsert).toHaveBeenCalledTimes(1)
    expect(chargingPlanUpsert).not.toHaveBeenCalled()
    expect(chargingSessionUpsert).toHaveBeenCalledTimes(1)
    const remaining = await db.sync_outbox.orderBy('timestamp').toArray()
    expect(remaining).toHaveLength(2)
    expect(remaining[0]).toMatchObject({
      table_name: 'providers',
      retry_count: 1,
      last_attempt_at: now,
      last_error: 'Provider name already exists remotely (active, case-insensitive)',
      failure_kind: 'provider-name-conflict',
    })
    expect(remaining[0].next_attempt_at).toBeUndefined()
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(
      expect.any(String),
      'duplicate key value violates unique constraint "providers_user_name_active_unique"',
    )
    expect(remaining[1]).toMatchObject({
      table_name: 'charging_plans'
    })
    expect(remaining[1].retry_count).toBeUndefined()
    expect(remaining[1].last_attempt_at).toBeUndefined()
    expect(remaining[1].next_attempt_at).toBeUndefined()
    expect(remaining[1].last_error).toBeUndefined()
  })

  it('should retain a generic provider sync failure without exposing backend details in outbox metadata', async () => {
    // Arrange: Return an unexpected provider error whose raw detail is diagnostic-only.
    const rawErrorMessage = 'database backend detail for provider sync';
    const providerUpsert = vi.fn(() => Promise.resolve({ error: { message: rawErrorMessage } }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'providers') {
        return { upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>
      }
      return { upsert: vi.fn(() => Promise.resolve({ error: null })) } as unknown as ReturnType<typeof supabase.from>
    })
    await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: buildProvider({ id: 'provider-generic-error' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })

    // Act: Process the unexpected provider failure.
    await processOutbox()

    // Assert: User-facing metadata is stable while the console retains raw diagnostics.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem.last_error).toBe('Unable to sync provider. Please try again.')
    expect(consoleErrorSpy).toHaveBeenCalledWith('Sync error for table providers:', rawErrorMessage)
  })

  it('clears a stale provider-name failure kind when a later live error is generic', async () => {
    // Arrange: a new non-conflict response must not preserve a prior typed classification.
    const providerUpsert = vi.fn(() => Promise.resolve({ error: { message: 'temporary gateway failure' } }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      upsert: tableName === 'providers' ? providerUpsert : vi.fn(() => Promise.resolve({ error: null }))
    }) as unknown as ReturnType<typeof supabase.from>)
    await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: buildProvider({ id: 'provider-clear-failure-kind' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
      retry_count: 1,
      last_attempt_at: new Date('2026-05-21T11:01:00.000Z'),
      next_attempt_at: new Date('2026-05-21T11:59:00.000Z'),
      last_error: 'Provider name already exists remotely (active, case-insensitive)',
      failure_kind: 'provider-name-conflict',
    } as SyncOutboxWithFailureKind)

    // Act: the current remote response is not the recognized uniqueness conflict.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: only the safe generic error remains durable after the attempt.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem).toMatchObject({
      last_error: 'Unable to sync provider. Please try again.',
      next_attempt_at: new Date('2026-05-21T12:02:00.000Z'),
    })
    expect(outboxItem).not.toHaveProperty('failure_kind')
  })

  it.each([
    ['the wrong PostgreSQL code', { code: '23514', message: 'providers_user_name_active_unique', details: 'raw-details', hint: 'raw-hint' }],
    ['the wrong uniqueness constraint', { code: '23505', message: 'other_unique_constraint', details: 'raw-details', hint: 'raw-hint' }],
    ['a non-string message', { code: '23505', message: { constraint: 'providers_user_name_active_unique' }, details: 'raw-details', hint: 'raw-hint' }],
  ])('keeps %s generic without persisting raw PostgreSQL metadata', async (_label, error) => {
    // Arrange: only the exact live uniqueness response may receive durable conflict classification.
    const providerUpsert = vi.fn(() => Promise.resolve({ error }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>)
    await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: buildProvider({ id: `near-miss-${String(error.code)}` }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })

    // Act: process the near-miss response.
    await processOutbox()

    // Assert: durable state contains only the generic safe provider failure.
    const [item] = await db.sync_outbox.toArray()
    expect(item).toMatchObject({ last_error: 'Unable to sync provider. Please try again.' })
    expect(item).not.toHaveProperty('failure_kind')
    expect(JSON.stringify(item)).not.toContain('raw-details')
    expect(JSON.stringify(item)).not.toContain('raw-hint')
  })

  it('persists and logs only safe data for the recognized live provider-name conflict', async () => {
    // Arrange: Supabase returns raw PostgreSQL diagnostics that must not survive the known-conflict boundary.
    const providerUpsert = vi.fn(() => Promise.resolve({
      error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "providers_user_name_active_unique"',
        details: 'raw-details',
        hint: 'raw-hint',
        constraint: 'providers_user_name_active_unique',
      },
    }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>)
    await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: buildProvider({ id: 'recognized-safe-conflict' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })

    // Act: process the recognized response.
    await processOutbox()

    // Assert: the typed discriminator and safe text replace every raw diagnostic value.
    const [item] = await db.sync_outbox.toArray()
    expect(item).toMatchObject({
      failure_kind: 'provider-name-conflict',
      last_error: 'Provider name already exists remotely (active, case-insensitive)',
      retry_count: 1,
      last_attempt_at: expect.any(Date),
    })
    expect(item.next_attempt_at).toBeUndefined()
    const logText = consoleErrorSpy.mock.calls.flat().map(String).join('\n')
    expect(JSON.stringify(item)).not.toContain('raw-details')
    expect(logText).not.toContain('raw-details')
    expect(logText).not.toContain('raw-hint')
  })

  it('discards a stale successful remote result when the captured outbox row changes', async () => {
    // Arrange: keep the upload unresolved until a local writer replaces its payload and timestamp.
    let resolveUpload: ((result: { error: null }) => void) | undefined
    const providerUpsert = vi.fn(() => new Promise<{ error: null }>((resolve) => {
      resolveUpload = resolve
    }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      upsert: tableName === 'providers' ? providerUpsert : vi.fn(() => Promise.resolve({ error: null }))
    }) as unknown as ReturnType<typeof supabase.from>)
    const outboxId = await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: buildProvider({ id: 'provider-stale-result', name: 'Original' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })

    // Act: mutate the exact row while the remote call is in flight, then resolve it successfully.
    const processing = processOutbox()
    await vi.waitFor(() => expect(providerUpsert).toHaveBeenCalledTimes(1))
    await db.sync_outbox.update(outboxId, {
      payload: buildProvider({ id: 'provider-stale-result', name: 'Replacement' }),
      timestamp: new Date('2026-05-21T11:01:00.000Z'),
    })
    resolveUpload?.({ error: null })
    await processing

    // Assert: a stale acknowledgement may not delete the newer local mutation.
    await expect(db.sync_outbox.get(outboxId)).resolves.toMatchObject({
      payload: expect.objectContaining({ name: 'Replacement' }),
      timestamp: new Date('2026-05-21T11:01:00.000Z'),
    })
  })

  it.each([
    ['table name', (id: number) => db.sync_outbox.update(id, { table_name: 'sessions' as never })],
    ['action', (id: number) => db.sync_outbox.update(id, { action: 'UPDATE' })],
    ['timestamp', (id: number) => db.sync_outbox.update(id, { timestamp: new Date('2026-05-21T11:01:00.000Z') })],
    ['full payload', (id: number) => db.sync_outbox.update(id, { payload: buildProvider({ id: 'stale-full-payload', name: 'Replacement' }) })],
  ])('discards a stale successful result when its attempted %s changes', async (_label, mutate) => {
    // Arrange: hold the remote response while a current-row identity field changes.
    let resolveUpload: ((result: { error: null }) => void) | undefined
    const providerUpsert = vi.fn(() => new Promise<{ error: null }>((resolve) => { resolveUpload = resolve }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>)
    const outboxId = await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: buildProvider({ id: `stale-${_label}` }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })

    // Act: mutate the captured row before the remote success resolves.
    const processing = processOutbox()
    await vi.waitFor(() => expect(providerUpsert).toHaveBeenCalledTimes(1))
    await mutate(outboxId)
    resolveUpload?.({ error: null })
    await processing

    // Assert: no stale acknowledgement may delete or decorate a changed current row.
    await expect(db.sync_outbox.get(outboxId)).resolves.toBeDefined()
  })

  it('discards a stale successful result when another writer deletes the attempted row', async () => {
    // Arrange: the remote response resolves after the local row was intentionally removed.
    let resolveUpload: ((result: { error: null }) => void) | undefined
    const providerUpsert = vi.fn(() => new Promise<{ error: null }>((resolve) => { resolveUpload = resolve }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>)
    const outboxId = await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: buildProvider({ id: 'deleted-stale-row' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })

    // Act: delete the row while the remote request is pending.
    const processing = processOutbox()
    await vi.waitFor(() => expect(providerUpsert).toHaveBeenCalledTimes(1))
    await db.sync_outbox.delete(outboxId)
    resolveUpload?.({ error: null })
    await processing

    // Assert: stale success never recreates a deleted local mutation.
    await expect(db.sync_outbox.get(outboxId)).resolves.toBeUndefined()
  })

  it('should retain a provider constraint failure without exposing backend details in outbox metadata', async () => {
    // Arrange: Return a non-retryable provider constraint error with raw database detail.
    const rawErrorMessage = 'new row violates check constraint "providers_name_contract_check"';
    const providerUpsert = vi.fn(() => Promise.resolve({ error: { code: '23514', message: rawErrorMessage } }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'providers') {
        return { upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>
      }
      return { upsert: vi.fn(() => Promise.resolve({ error: null })) } as unknown as ReturnType<typeof supabase.from>
    })
    await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: buildProvider({ id: 'provider-constraint-error' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })

    // Act: Process the provider constraint failure.
    await processOutbox()

    // Assert: User-facing metadata remains stable while the console retains raw diagnostics.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem.last_error).toBe('Unable to sync provider. Please try again.')
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Non-retryable sync validation error for table providers:',
      rawErrorMessage,
    )
  })

  it('should not retry a known terminal provider-name conflict on later passes', async () => {
    // Arrange: Queue a provider conflict and its dependent tariff.
    const providerUpsert = vi.fn(() => Promise.resolve({
      error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "providers_user_name_active_unique"'
      }
    }))
    const chargingPlanUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'providers') {
        return { upsert: providerUpsert } as unknown as ReturnType<typeof supabase.from>
      }
      return { upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>
    })

    await db.sync_outbox.bulkAdd([
      {
        table_name: 'providers',
        action: 'INSERT',
        payload: buildProvider({ id: 'provider-terminal-conflict' }),
        timestamp: new Date('2026-05-21T11:00:00.000Z')
      },
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: buildChargingPlan({
          id: 'plan-still-blocked',
          provider_id: 'provider-terminal-conflict'
        }),
        timestamp: new Date('2026-05-21T11:01:00.000Z')
      }
    ])

    // Act: Process the original conflict and another pass after a normal retry delay.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })
    await processOutbox({ now: () => new Date('2026-05-21T12:02:00.000Z') })

    // Assert: Neither the terminal provider nor its tariff is reissued.
    expect(providerUpsert).toHaveBeenCalledTimes(1)
    expect(chargingPlanUpsert).not.toHaveBeenCalled()
    expect(await db.sync_outbox.count()).toBe(2)
  })

  it.each([
    { id: undefined, providerId: 'staged' },
    { id: 42, providerId: '' },
  ])('withholds review when the typed conflict lacks either identity ($id, $providerId)', async ({ id, providerId }) => {
    // Arrange
    const conflict: SyncOutbox = {
      id, table_name: 'providers', action: 'INSERT', payload: buildProvider({ id: providerId }),
      timestamp: utc('2026-06-01'), retry_count: 1, last_attempt_at: utc('2026-06-02'),
      failure_kind: 'provider-name-conflict',
    }

    // Act
    const recovery = await describeUploadRecovery([conflict])

    // Assert
    expect(recovery).toEqual({ legacy: true })
  })

  it('quarantines an untyped legacy terminal provider insert without resending or retiring it', async () => {
    // Arrange: historical terminal copy is not durable evidence and cannot authorize a resend.
    const providerUpsert = vi.fn(() => Promise.resolve({ error: null }))
    const chargingPlanUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      upsert: tableName === 'providers' ? providerUpsert : chargingPlanUpsert,
    }) as unknown as ReturnType<typeof supabase.from>)
    const legacyProvider = buildProvider({ id: 'legacy-terminal-provider', name: 'Historical name' })
    const repairedProvider = buildProvider({
      id: legacyProvider.id,
      name: 'Renamed after the terminal failure',
    })
    const legacyOutboxId = await db.sync_outbox.add({
      table_name: 'providers',
      action: 'INSERT',
      payload: legacyProvider,
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
      retry_count: 1,
      last_attempt_at: new Date('2026-05-21T11:01:00.000Z'),
      next_attempt_at: undefined,
      last_error: 'Historical terminal provider failure',
    })
    const dependentPlanOutboxId = await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: buildChargingPlan({
        id: 'plan-blocked-by-legacy-provider',
        provider_id: legacyProvider.id,
      }),
      timestamp: new Date('2026-05-21T11:01:00.000Z'),
    })
    const updateOutboxId = await db.sync_outbox.add({
      table_name: 'providers',
      action: 'UPDATE',
      payload: repairedProvider,
      timestamp: new Date('2026-05-21T11:02:00.000Z'),
    })

    const rows = await db.sync_outbox.toArray()
    expect(await describeUploadRecovery(rows.slice(0, 2))).toEqual({ legacy: true })
    expect(await describeUploadRecovery(rows)).toEqual({ legacy: true, retry: true })
    // Act: a later provider update must not supersede the retained terminal INSERT.
    await processOutbox({ now: () => new Date('2026-05-21T12:00:00.000Z') })

    // Assert: only the independent UPDATE may replay; legacy terminal state stays generic and blocks its plan.
    expect(providerUpsert).toHaveBeenCalledTimes(1)
    expect(providerUpsert).toHaveBeenCalledWith(expect.objectContaining(repairedProvider))
    expect(chargingPlanUpsert).not.toHaveBeenCalled()
    await expect(db.sync_outbox.get(legacyOutboxId)).resolves.toEqual(expect.objectContaining({
      payload: legacyProvider,
      last_error: 'Historical terminal provider failure',
    }))
    expect(await db.sync_outbox.get(legacyOutboxId)).not.toHaveProperty('failure_kind')
    await expect(db.sync_outbox.get(dependentPlanOutboxId)).resolves.toBeDefined()
    await expect(db.sync_outbox.get(updateOutboxId)).resolves.toBeUndefined()
  })

  it('should keep unknown table_name items queued with retry metadata', async () => {
    // Arrange: Insert an outbox row with an unsupported table name.
    const now = new Date('2026-05-21T12:00:00.000Z')
    await db.sync_outbox.add({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 'unknown-table-item' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z')
    })
    const [row] = await db.sync_outbox.toArray()
    await db.sync_outbox.update(row.id!, { table_name: 'unknown_table' as never })

    // Act: Process the outbox.
    await processOutbox({ now: () => now })

    // Assert: Unsupported table names are treated as failures.
    expect(supabase.from).not.toHaveBeenCalled()
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem).toMatchObject({
      retry_count: 1,
      last_attempt_at: now,
      next_attempt_at: new Date('2026-05-21T12:01:00.000Z'),
      last_error: 'Unsupported sync table: unknown_table'
    })
  })

  it('supports every declared SyncOutbox table_name and drains successful rows', async () => {
    // Arrange: Queue one row for each supported table_name.
    const entries: Array<{ table: SyncOutbox['table_name']; payload: SyncOutbox['payload'] }> = [
      { table: 'providers', payload: buildProvider({ id: 'contract-provider' }) },
      { table: 'charging_plans', payload: buildChargingPlan({ id: 'contract-plan' }) },
      { table: 'provider_plan_selections', payload: buildProviderPlanSelection({ id: 'contract-pps' }) },
      { table: 'sessions', payload: buildChargingSession({ id: 'contract-session' }) }
    ]
    await queueWithLocalSessions(
      entries.map((entry, index) => ({
        table_name: entry.table,
        action: 'INSERT',
        payload: entry.payload,
        timestamp: new Date(`2026-05-21T10:0${index}:00.000Z`)
      }))
    )

    // Act
    await processOutbox()

    // Assert: All known tables route successfully and queue drains.
    expect(supabase.from).toHaveBeenCalledWith('providers')
    expect(supabase.from).toHaveBeenCalledWith('charging_plans')
    expect(supabase.from).toHaveBeenCalledWith('provider_plan_selections')
    expect(supabase.from).toHaveBeenCalledWith('charging_sessions')
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('processes provider_plan_selections before sessions without blocking on unsupported-table errors', async () => {
    // Arrange: Queue provider-plan-selection first, then a session.
    await queueWithLocalSessions([
      {
        table_name: 'provider_plan_selections',
        action: 'INSERT',
        payload: buildProviderPlanSelection({ id: 'pps-before-session' }),
        timestamp: new Date('2026-05-21T09:00:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'session-after-pps' }),
        timestamp: new Date('2026-05-21T09:01:00.000Z')
      }
    ])

    // Act
    await processOutbox()

    // Assert
    expect(supabase.from).toHaveBeenNthCalledWith(1, 'provider_plan_selections')
    expect(supabase.from).toHaveBeenNthCalledWith(2, 'charging_sessions')
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('drains outbox for real plan-selection + session service flow', async () => {
    // Arrange: Create real outbox rows via service calls.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    const now = new Date('2026-05-21T12:00:00.000Z')
    await db.providers.add(buildProvider())
    await db.charging_plans.add(buildChargingPlan({ valid_from: new Date('2026-05-01T00:00:00.000Z') }))

    const selection = await setActivePlanSelection({
      userId: 'user-1',
      providerId: 'provider-default',
      tariffPlanId: 'plan-default',
      validFrom: now,
      priceSnapshot: { label: 'Default Snapshot', kWhPrice: 79 }
    })

    await saveSession({
      session: buildChargingSession({
        id: 'service-flow-session',
        user_id: 'user-1',
        provider_id: 'provider-default',
        tariff_plan_id: 'plan-default',
        plan_selection_id: selection.id
      }),
      mode: 'new',
    })

    // Act
    await processOutbox()

    // Assert
    expect(supabase.from).toHaveBeenCalledWith('provider_plan_selections')
    expect(supabase.from).toHaveBeenCalledWith('charging_sessions')
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('uploads only writable charging session fields', async () => {
    // Arrange: Queue a session payload carrying local-only and stray fields.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    const session = buildChargingSession({ id: 'session-allowlist', pricing_context: 'roaming' })

    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'UPDATE',
      payload: {
        ...session,
        unexpected_remote_flag: true as unknown,
      } as unknown as ChargingSession,
      timestamp: new Date()
    })

    // Act: Process the outbox item.
    await processOutbox()

    // Assert: Uploads rebuild sessions from the writable column contract.
    expect(mockUpsert).toHaveBeenCalledWith({
      id: session.id,
      user_id: session.user_id,
      session_timestamp: session.session_timestamp,
      provider_id: session.provider_id,
      provider_name_snapshot: session.provider_name_snapshot,
      tariff_plan_id: session.tariff_plan_id,
      charging_plan_name_snapshot: session.charging_plan_name_snapshot ?? null,
      charging_type: session.charging_type,
      kwh_billed: session.kwh_billed,
      kwh_added: session.kwh_added ?? null,
      total_cost: session.total_cost,
      session_mode: session.session_mode,
      plan_selection_id: session.plan_selection_id ?? null,
      price_snapshot: session.price_snapshot,
      ad_hoc_pricing: session.ad_hoc_pricing ?? null,
      odometer_km: session.odometer_km ?? null,
      start_soc_percentage: session.start_soc_percentage ?? null,
      end_soc_percentage: session.end_soc_percentage ?? null,
      notes: session.notes ?? null,
      applied_price_per_kwh: session.applied_price_per_kwh ?? null,
      applied_ac_price_per_kwh: session.applied_ac_price_per_kwh ?? null,
      applied_dc_price_per_kwh: session.applied_dc_price_per_kwh ?? null,
      applied_roaming_ac_price_per_kwh: session.applied_roaming_ac_price_per_kwh ?? null,
      applied_roaming_dc_price_per_kwh: session.applied_roaming_dc_price_per_kwh ?? null,
      applied_monthly_base_fee: session.applied_monthly_base_fee ?? null,
      applied_session_fee: session.applied_session_fee,
      created_at: session.created_at,
      updated_at: session.updated_at,
      deleted_at: session.deleted_at,
    })
  })

  it('uploads every value an edit cleared as null so the server drops it too', async () => {
    // Arrange: Save a session with every optional value, then clear them in an offline edit.
    const mockUpsert = vi.fn<(payload: Record<string, unknown>) => Promise<{ error: null }>>(
      () => Promise.resolve({ error: null }),
    )
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    const stored = buildAdHocChargingSession({
      id: 'cleared-values',
      kwh_added: 9,
      odometer_km: 12000,
      start_soc_percentage: 20,
      end_soc_percentage: 60,
      notes: 'Bay 4',
    })
    await db.sessions.put(stored)
    await saveSession({
      session: {
        ...stored,
        kwh_added: undefined,
        odometer_km: undefined,
        start_soc_percentage: undefined,
        end_soc_percentage: undefined,
        notes: undefined,
        // A repriced receipt can lose any of these price snapshots.
        applied_price_per_kwh: undefined,
        applied_ac_price_per_kwh: undefined,
        applied_dc_price_per_kwh: undefined,
        applied_roaming_ac_price_per_kwh: undefined,
        applied_roaming_dc_price_per_kwh: undefined,
        applied_monthly_base_fee: undefined,
      },
      mode: 'edit',
    })

    // Act
    await processOutbox()

    // Assert: An upsert keeps omitted columns, so each cleared one is sent as null.
    expect(mockUpsert).toHaveBeenCalledTimes(1)
    const uploaded = mockUpsert.mock.calls[0][0]
    expect(uploaded).toMatchObject({
      kwh_added: null,
      odometer_km: null,
      start_soc_percentage: null,
      end_soc_percentage: null,
      notes: null,
      applied_price_per_kwh: null,
      applied_ac_price_per_kwh: null,
      applied_dc_price_per_kwh: null,
      applied_roaming_ac_price_per_kwh: null,
      applied_roaming_dc_price_per_kwh: null,
      applied_monthly_base_fee: null,
    })
    // A null deleted_at would revive a session deleted elsewhere.
    expect(uploaded.deleted_at).toBeUndefined()
    // The device keeps a cleared measurement absent, never zero.
    expect((await db.sessions.get('cleared-values'))?.odometer_km).toBeUndefined()
  })

  it('uploads explicit provider identities for plan and ad-hoc sessions', async () => {
    // Arrange: Queue one linked plan session and one unlinked ad-hoc session.
    const mockUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)
    await queueWithLocalSessions([
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({
          id: 'plan-provider-upload', provider_id: 'provider-plan', charging_plan_name_snapshot: undefined,
        }),
        timestamp: new Date('2026-05-21T12:00:00.000Z'),
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildAdHocChargingSession({ id: 'ad-hoc-provider-upload' }),
        timestamp: new Date('2026-05-21T12:01:00.000Z'),
      },
    ])

    // Act: Upload both canonical session variants.
    await processOutbox()

    // Assert: Plan linkage is preserved and ad-hoc identity remains snapshot-only.
    expect(mockUpsert).toHaveBeenNthCalledWith(1, expect.objectContaining({
      id: 'plan-provider-upload',
      provider_id: 'provider-plan',
      charging_plan_name_snapshot: null,
      plan_selection_id: null,
      ad_hoc_pricing: null,
    }))
    expect(mockUpsert).toHaveBeenNthCalledWith(2, expect.objectContaining({
      id: 'ad-hoc-provider-upload',
      provider_id: null,
      provider_name_snapshot: 'Cariqa',
    }))
  })

  it('should treat check-constraint violations as non-retryable validation failures', async () => {
    // Arrange: Return a Supabase check violation for a session payload.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const mockUpsert = vi.fn(() => Promise.resolve({
      error: { code: '23514', message: 'new row for relation "charging_sessions" violates check constraint' }
    }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 'check-fail' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z')
    })

    // Act
    await processOutbox({ now: () => now })

    // Assert: item remains queued with no next retry and actionable error text.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem.retry_count).toBe(1)
    expect(outboxItem.last_attempt_at).toEqual(now)
    expect(outboxItem.next_attempt_at).toBeUndefined()
    expect(outboxItem.last_error).toContain('Validation failed for sessions:')
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Non-retryable sync validation error for table sessions:',
      'new row for relation "charging_sessions" violates check constraint'
    )
  })

  it('should treat charging-plan exclusion violations as non-retryable overlap conflicts', async () => {
    // Arrange: Return a Supabase exclusion violation for charging plans.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const mockUpsert = vi.fn(() => Promise.resolve({
      error: { code: '23P01', message: 'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_active_versions"' }
    }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: buildChargingPlan({ id: 'overlap-conflict' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z')
    })

    // Act
    await processOutbox({ now: () => now })

    // Assert: item remains queued without retry scheduling and with domain error text.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem.retry_count).toBe(1)
    expect(outboxItem.last_attempt_at).toEqual(now)
    expect(outboxItem.next_attempt_at).toBeUndefined()
    expect(outboxItem.last_error).toBe('Tariff validity overlaps with an existing active version for this provider and name')
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Non-retryable sync validation error for table charging_plans:',
      'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_active_versions"'
    )
  })

  it('does not replay blocked charging-plan overlap entries on later outbox passes', async () => {
    // Arrange: Queue one overlap conflict that Supabase rejects as non-retryable.
    const firstAttempt = new Date('2026-05-21T12:00:00.000Z')
    const secondAttempt = new Date('2026-05-21T12:01:00.000Z')
    const chargingPlanUpsert = vi.fn(() => Promise.resolve({
      error: { code: '23P01', message: 'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_active_versions"' },
    }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>)
    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: buildChargingPlan({ id: 'blocked-overlap-plan' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })

    // Act: Process the original conflict, then run a later outbox pass without a repair.
    await processOutbox({ now: () => firstAttempt })
    await processOutbox({ now: () => secondAttempt })

    // Assert: The blocked row remains diagnostic state and is not retried indefinitely.
    expect(chargingPlanUpsert).toHaveBeenCalledTimes(1)
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem.retry_count).toBe(1)
    expect(outboxItem.last_attempt_at).toEqual(firstAttempt)
    expect(outboxItem.next_attempt_at).toBeUndefined()
  })

  it('clears an older blocked charging-plan entry after a newer same-row repair succeeds', async () => {
    // Arrange: Make the first version overlap remotely and accept its newer repair.
    const firstAttempt = new Date('2026-05-21T12:00:00.000Z')
    const repairAttempt = new Date('2026-05-21T12:02:00.000Z')
    const chargingPlanUpsert = vi.fn((plan: ChargingPlan) => Promise.resolve(
      plan.ac_price_per_kwh === 49
        ? { error: { code: '23P01', message: 'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_active_versions"' } }
        : { error: null },
    ))
    vi.mocked(supabase.from).mockReturnValue({ upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>)
    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: buildChargingPlan({ id: 'repairable-overlap-plan', ac_price_per_kwh: 49 }),
      timestamp: new Date('2026-05-21T11:00:00.000Z'),
    })
    await processOutbox({ now: () => firstAttempt })
    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'UPDATE',
      payload: buildChargingPlan({ id: 'repairable-overlap-plan', ac_price_per_kwh: 55 }),
      timestamp: new Date('2026-05-21T11:01:00.000Z'),
    })

    // Act: Process the repair in a later pass.
    await processOutbox({ now: () => repairAttempt })

    // Assert: The repair uploads once and supersedes the older blocked payload without replaying it.
    expect(chargingPlanUpsert).toHaveBeenCalledTimes(2)
    expect(chargingPlanUpsert.mock.calls.map(([plan]) => [plan.id, plan.ac_price_per_kwh])).toEqual([
      ['repairable-overlap-plan', 49],
      ['repairable-overlap-plan', 55],
    ])
    expect(await db.sync_outbox.count()).toBe(0)
  })

  it('should treat provider-level paid-tariff exclusion violations as non-retryable overlap conflicts', async () => {
    // Arrange: Return the provider-level paid-tariff exclusion violation from Supabase.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const mockUpsert = vi.fn(() => Promise.resolve({
      error: { code: '23P01', message: 'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_paid_provider_versions"' }
    }))
    vi.mocked(supabase.from).mockReturnValue({ upsert: mockUpsert } as unknown as ReturnType<typeof supabase.from>)

    await db.sync_outbox.add({
      table_name: 'charging_plans',
      action: 'INSERT',
      payload: buildChargingPlan({ id: 'paid-provider-overlap-conflict' }),
      timestamp: new Date('2026-05-21T11:00:00.000Z')
    })

    // Act: Process the provider-level overlap failure.
    await processOutbox({ now: () => now })

    // Assert: The item stays queued without a retry schedule and names the actionable domain conflict.
    const [outboxItem] = await db.sync_outbox.toArray()
    expect(outboxItem.retry_count).toBe(1)
    expect(outboxItem.last_attempt_at).toEqual(now)
    expect(outboxItem.next_attempt_at).toBeUndefined()
    expect(outboxItem.last_error).toBe('Paid tariff validity overlaps with another active paid tariff for this provider')
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Non-retryable sync validation error for table charging_plans:',
      'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_paid_provider_versions"'
    )
  })

  it('should continue processing later ready items after non-retryable charging-plan overlap failure', async () => {
    // Arrange: first item fails with non-retryable charging-plan overlap, second item is syncable.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const chargingPlanUpsert = vi.fn(() => Promise.resolve({
      error: { code: '23P01', message: 'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_active_versions"' }
    }))
    const chargingSessionUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'charging_plans') return { upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>
      if (tableName === 'charging_sessions') return { upsert: chargingSessionUpsert } as unknown as ReturnType<typeof supabase.from>
      return { upsert: vi.fn(() => Promise.resolve({ error: null })) } as unknown as ReturnType<typeof supabase.from>
    })

    await queueWithLocalSessions([
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: buildChargingPlan({ id: 'blocked-overlap-plan' }),
        timestamp: new Date('2026-05-21T11:00:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'ready-session' }),
        timestamp: new Date('2026-05-21T11:01:00.000Z')
      }
    ])

    // Act
    await processOutbox({ now: () => now })

    // Assert: failed charging plan remains with non-retryable metadata, later session still syncs.
    expect(chargingPlanUpsert).toHaveBeenCalledTimes(1)
    expect(chargingSessionUpsert).toHaveBeenCalledTimes(1)
    const outboxItems = await db.sync_outbox.orderBy('timestamp').toArray()
    expect(outboxItems).toHaveLength(1)
    expect(outboxItems[0].table_name).toBe('charging_plans')
    expect(outboxItems[0].retry_count).toBe(1)
    expect(outboxItems[0].last_attempt_at).toEqual(now)
    expect(outboxItems[0].next_attempt_at).toBeUndefined()
    expect(outboxItems[0].last_error).toBe('Tariff validity overlaps with an existing active version for this provider and name')
  })

  it('should continue processing later ready items after provider-level paid-tariff overlap failure', async () => {
    // Arrange: The first item has a provider-level paid-tariff conflict and the later item is ready.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const chargingPlanUpsert = vi.fn(() => Promise.resolve({
      error: { code: '23P01', message: 'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_paid_provider_versions"' }
    }))
    const chargingSessionUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'charging_plans') return { upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>
      if (tableName === 'charging_sessions') return { upsert: chargingSessionUpsert } as unknown as ReturnType<typeof supabase.from>
      return { upsert: vi.fn(() => Promise.resolve({ error: null })) } as unknown as ReturnType<typeof supabase.from>
    })

    await queueWithLocalSessions([
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: buildChargingPlan({ id: 'blocked-paid-provider-overlap-plan' }),
        timestamp: new Date('2026-05-21T11:00:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'ready-after-paid-provider-overlap' }),
        timestamp: new Date('2026-05-21T11:01:00.000Z')
      }
    ])

    // Act: Process the outbox after the item-local provider-level overlap conflict.
    await processOutbox({ now: () => now })

    // Assert: The blocked plan remains queued while the later ready item is uploaded.
    expect(chargingPlanUpsert).toHaveBeenCalledTimes(1)
    expect(chargingSessionUpsert).toHaveBeenCalledTimes(1)
    const outboxItems = await db.sync_outbox.orderBy('timestamp').toArray()
    expect(outboxItems).toHaveLength(1)
    expect(outboxItems[0].table_name).toBe('charging_plans')
    expect(outboxItems[0].retry_count).toBe(1)
    expect(outboxItems[0].last_attempt_at).toEqual(now)
    expect(outboxItems[0].next_attempt_at).toBeUndefined()
    expect(outboxItems[0].last_error).toBe('Paid tariff validity overlaps with another active paid tariff for this provider')
  })

  it('replays the June Lidl promo and SWM successor rows in deterministic timestamp order', async () => {
    // Arrange: Seed the same pre-June baselines locally and remotely.
    await db.providers.bulkAdd([
      {
        id: 'provider-lidl',
        user_id: 'user-1',
        name: 'Lidl',
        created_at: utc('2026-01-01'),
        updated_at: utc('2026-01-01'),
      },
      {
        id: 'provider-swm',
        user_id: 'user-1',
        name: 'SWM',
        created_at: utc('2026-01-01'),
        updated_at: utc('2026-01-01'),
      },
    ])
    const remotePlans: ChargingPlan[] = [
      buildChargingPlan({
        id: 'lidl-baseline',
        provider_id: 'provider-lidl',
        name: 'Lidl',
        valid_from: utc('2026-01-01'),
        valid_to: null,
        ac_price_per_kwh: 49,
      }),
      buildChargingPlan({
        id: 'swm-baseline',
        provider_id: 'provider-swm',
        name: 'SWM',
        valid_from: utc('2026-01-01'),
        valid_to: null,
        ac_price_per_kwh: 59,
      }),
    ]

    await db.charging_plans.bulkAdd(remotePlans)

    // Both changes are entered in May, before the prices they add start.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-21T12:00:00.000Z') })
    onTestFinished(() => { vi.useRealTimers() })
    await changeTariff({
      kind: 'add-promotion',
      tariff: {
        userId: 'user-1',
        providerId: 'provider-lidl',
        name: 'Lidl',
        openedVersions: [{ id: 'lidl-baseline', updated_at: remotePlans[0].updated_at, valid_from: utc('2026-01-01'), valid_to: null }],
      },
      firstDay: utc('2026-06-01'),
      lastDay: utc('2026-06-30'),
      prices: buildPrices({ ac_price_per_kwh: 39 }),
    })
    await changeTariff({
      kind: 'add-version',
      tariff: {
        userId: 'user-1',
        providerId: 'provider-swm',
        name: 'SWM',
        openedVersions: [{ id: 'swm-baseline', updated_at: remotePlans[1].updated_at, valid_from: utc('2026-01-01'), valid_to: null }],
      },
      validFrom: utc('2026-07-01'),
      validTo: null,
      affiliation: undefined,
      notes: undefined,
      prices: buildPrices({ ac_price_per_kwh: 65 }),
    })

    const queuedItems = await db.sync_outbox.orderBy('timestamp').toArray()
    const chargingPlanUpsert = vi.fn(async (payload: ChargingPlan) => {
      // Simulate Supabase's exclusion constraint against already-persisted rows.
      if (hasRemoteOverlap(payload, remotePlans)) {
        return {
          error: {
            code: '23P01',
            message: 'conflicting key value violates exclusion constraint "charging_plans_no_overlapping_active_versions"',
          },
        }
      }

      const index = remotePlans.findIndex((plan) => plan.id === payload.id)
      if (index >= 0) {
        remotePlans[index] = payload
      } else {
        remotePlans.push(payload)
      }

      return { error: null }
    })
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'charging_plans') {
        return { upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>
      }

      return { upsert: vi.fn(() => Promise.resolve({ error: null })) } as unknown as ReturnType<typeof supabase.from>
    })

    // Act: Replay the queued tariff rows through the sync engine.
    await processOutbox()

    // Assert: One transaction can share a timestamp, but replay still preserves insertion order.
    expect(new Set(queuedItems.slice(0, 3).map((item) => item.timestamp.toISOString())).size).toBe(1)
    expect(new Set(queuedItems.slice(3).map((item) => item.timestamp.toISOString())).size).toBe(1)
    expect(
      queuedItems.map((item) => {
        const payload = item.payload as ChargingPlan
        return [
          item.action,
          payload.provider_id,
          payload.name,
          payload.valid_from.toISOString(),
          payload.valid_to?.toISOString() ?? null,
        ]
      })
    ).toEqual([
      ['UPDATE', 'provider-lidl', 'Lidl', '2026-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z'],
      ['INSERT', 'provider-lidl', 'Lidl', '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'],
      ['INSERT', 'provider-lidl', 'Lidl', '2026-07-01T00:00:00.000Z', null],
      ['UPDATE', 'provider-swm', 'SWM', '2026-01-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'],
      ['INSERT', 'provider-swm', 'SWM', '2026-07-01T00:00:00.000Z', null],
    ])
    expect(chargingPlanUpsert).toHaveBeenCalledTimes(5)
    expect(
      chargingPlanUpsert.mock.calls.map(([payload]) => [
        payload.id,
        payload.provider_id,
        payload.name,
        payload.valid_from.toISOString(),
        payload.valid_to?.toISOString() ?? null,
      ])
    ).toEqual(
      queuedItems.map((item) => {
        const payload = item.payload as ChargingPlan
        return [
          payload.id,
          payload.provider_id,
          payload.name,
          payload.valid_from.toISOString(),
          payload.valid_to?.toISOString() ?? null,
        ]
      })
    )
    expect(await db.sync_outbox.count()).toBe(0)
    expect(
      remotePlans
        .map((plan) => [
          plan.provider_id,
          plan.name,
          plan.valid_from.toISOString(),
          plan.valid_to?.toISOString() ?? null,
          plan.ac_price_per_kwh,
        ])
        .sort((left, right) => `${left[0]}:${left[2]}`.localeCompare(`${right[0]}:${right[2]}`))
    ).toEqual([
      ['provider-lidl', 'Lidl', '2026-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 49],
      ['provider-lidl', 'Lidl', '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', 39],
      ['provider-lidl', 'Lidl', '2026-07-01T00:00:00.000Z', null, 49],
      ['provider-swm', 'SWM', '2026-01-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', 59],
      ['provider-swm', 'SWM', '2026-07-01T00:00:00.000Z', null, 65],
    ])
  })

  it('should stop processing after non-overlap non-retryable charging-plan failure', async () => {
    // Arrange: first charging-plan item fails non-retryable for a different validation reason.
    const now = new Date('2026-05-21T12:00:00.000Z')
    const chargingPlanUpsert = vi.fn(() => Promise.resolve({
      error: { code: '23514', message: 'new row for relation "charging_plans" violates check constraint "charging_plans_name_not_empty"' }
    }))
    const chargingSessionUpsert = vi.fn(() => Promise.resolve({ error: null }))
    vi.mocked(supabase.from).mockImplementation((tableName: string) => {
      if (tableName === 'charging_plans') return { upsert: chargingPlanUpsert } as unknown as ReturnType<typeof supabase.from>
      if (tableName === 'charging_sessions') return { upsert: chargingSessionUpsert } as unknown as ReturnType<typeof supabase.from>
      return { upsert: vi.fn(() => Promise.resolve({ error: null })) } as unknown as ReturnType<typeof supabase.from>
    })

    await queueWithLocalSessions([
      {
        table_name: 'charging_plans',
        action: 'INSERT',
        payload: buildChargingPlan({ id: 'blocked-non-overlap-plan' }),
        timestamp: new Date('2026-05-21T11:00:00.000Z')
      },
      {
        table_name: 'sessions',
        action: 'INSERT',
        payload: buildChargingSession({ id: 'should-not-sync' }),
        timestamp: new Date('2026-05-21T11:01:00.000Z')
      }
    ])

    // Act
    await processOutbox({ now: () => now })

    // Assert: queue does not continue for non-overlap charging-plan validation failure.
    expect(chargingPlanUpsert).toHaveBeenCalledTimes(1)
    expect(chargingSessionUpsert).not.toHaveBeenCalled()
    const outboxItems = await db.sync_outbox.orderBy('timestamp').toArray()
    expect(outboxItems).toHaveLength(2)
    expect(outboxItems[0].table_name).toBe('charging_plans')
    expect(outboxItems[0].retry_count).toBe(1)
    expect(outboxItems[0].last_attempt_at).toEqual(now)
    expect(outboxItems[0].next_attempt_at).toBeUndefined()
    expect(outboxItems[0].last_error).toContain('Validation failed for charging_plans:')
  })

  it.each([
    ['null', null, 'invalid-batch', undefined],
    ['non-array', {}, 'invalid-batch', undefined],
    ['missing owner', [{}], 'invalid-id', 'user_id'],
    ['duplicate', [buildChargingPlan(), buildChargingPlan()], 'duplicate-id', 'id'],
    ['invalid fee', [buildChargingPlan(), buildChargingPlan({ id: 'other', session_fee: Infinity })], 'invalid-number', 'session_fee'],
    ['invalid reference', [buildChargingPlan({ provider_id: ' padded' })], 'invalid-id', 'provider_id'],
    ['non-string name', [{ ...buildChargingPlan(), name: 7 }], 'invalid-name', 'name'],
  ] as const)('isolates a tariff batch with %s', async (_label, data, category, field) => {
    // Arrange
    vi.mocked(supabase.from).mockImplementation((table: string) => ({
      select: async () => ({ data: table === 'providers' ? [buildProvider()] : table === 'charging_plans' ? data : [buildChargingSession()], error: null }),
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act
    const result = await initialSync()

    // Assert
    expect(result).toEqual({
      providers: { status: 'ready' },
      charging_plans: { status: 'failed', failureKind: 'invalid_data' },
      sessions: { status: 'ready' },
    })
    expect(await db.charging_plans.count()).toBe(0)
    expect(await db.sessions.count()).toBe(1)
    expect(await db.providers.count()).toBe(1)
    expect(supabase.from).not.toHaveBeenCalledWith('provider_plan_selections')
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith({ entity: 'charging_plans', category, field })
  })

  it.each([
    ['providers', 'providers', 'updated_at'],
    ['charging_plans', 'charging_plans', 'valid_from'],
    ['charging_sessions', 'sessions', 'session_timestamp'],
  ] as const)('keeps local %s when a download has a time without a zone', async (remoteTable, localTable, field) => {
    // Arrange
    const local = {
      providers: buildProvider(),
      charging_plans: buildChargingPlan(),
      sessions: buildChargingSession(),
    }
    await db.providers.add(local.providers)
    await db.charging_plans.add(local.charging_plans)
    await db.sessions.add(local.sessions)
    const downloaded = {
      providers: { ...local.providers, name: 'Remote provider' },
      charging_sessions: { ...local.sessions, provider_name_snapshot: 'Remote provider' },
      charging_plans: { ...local.charging_plans, name: 'Remote tariff' },
    }
    vi.mocked(supabase.from).mockImplementation((table: string) => ({
      select: async () => {
        const row = downloaded[table as keyof typeof downloaded]
        return { data: [table === remoteTable ? { ...row, [field]: '2026-05-21T10:00:00' } : row], error: null }
      },
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act
    const result = await initialSync()

    // Assert
    const failed = { status: 'failed', failureKind: 'invalid_data' }
    const ready = { status: 'ready' }
    expect(result).toEqual({
      providers: localTable === 'providers' ? failed : ready,
      charging_plans: localTable === 'charging_plans' ? failed : ready,
      sessions: localTable === 'sessions' ? failed : ready,
    })
    expect((await db.providers.get(local.providers.id))?.name)
      .toBe(localTable === 'providers' ? local.providers.name : 'Remote provider')
    expect((await db.charging_plans.get(local.charging_plans.id))?.name)
      .toBe(localTable === 'charging_plans' ? local.charging_plans.name : 'Remote tariff')
    expect((await db.sessions.get(local.sessions.id))?.provider_name_snapshot)
      .toBe(localTable === 'sessions' ? local.sessions.provider_name_snapshot : 'Remote provider')
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith({ entity: localTable, category: 'invalid-date', field })
  })

  describe('provider refresh', () => {
    function serveProviders(rows: unknown) {
      const download = vi.fn(async () => ({ data: await rows, error: null }))
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        select: table === 'providers' ? download : async () => ({ data: [], error: null }),
        upsert: async () => ({ error: null }),
      }) as unknown as ReturnType<typeof supabase.from>)
      return download
    }

    it.each([
      ['null', null, 'invalid-batch', undefined],
      ['object', {}, 'invalid-batch', undefined],
      ['missing owner', [{}], 'invalid-id', 'user_id'],
      ['invalid owner', [{ user_id: ' other' }], 'invalid-id', 'user_id'],
      ['identical duplicate', [buildProvider(), buildProvider()], 'duplicate-id', 'id'],
      ['foreign duplicate', [buildProvider(), buildProvider({ user_id: 'other' })], 'duplicate-id', 'id'],
      ['invalid date', [buildProvider(), { ...buildProvider({ id: 'hidden' }), updated_at: 'private' }], 'invalid-date', 'updated_at'],
    ] as const)('rejects a provider batch with %s and refreshes the other tables', async (_label, data, category, field) => {
      // Arrange
      const plan = buildChargingPlan()
      const session = buildChargingSession()
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        select: async () => ({ data: table === 'providers' ? data : table === 'charging_plans' ? [plan] : [session], error: null }),
      }) as unknown as ReturnType<typeof supabase.from>)

      // Act
      const result = await initialSync()

      // Assert
      expect(result).toEqual({
        providers: { status: 'failed', failureKind: 'invalid_data' },
        charging_plans: { status: 'ready' },
        sessions: { status: 'ready' },
      })
      expect(await db.providers.count()).toBe(0)
      expect(await db.charging_plans.get(plan.id)).toBeDefined()
      expect(await db.sessions.get(session.id)).toBeDefined()
      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith({ entity: 'providers', category, field })
    })

    it('reports a local write failure without exposing database details', async () => {
      // Arrange
      serveProviders([buildProvider()])
      function failWrite() { throw new Error('private database details') }
      db.providers.hook('creating', failWrite)
      onTestFinished(() => db.providers.hook('creating').unsubscribe(failWrite))

      // Act
      const result = await initialSync()

      // Assert
      expect(result.providers).toEqual({ status: 'failed', failureKind: 'invalid_data' })
      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith({ entity: 'providers', category: 'write' })
    })

    it('isolates a rejected provider request without logging its contents', async () => {
      // Arrange
      serveProviders([]).mockRejectedValueOnce(new Error('private request details'))

      // Act
      const result = await initialSync()

      // Assert
      expect(result).toEqual({
        providers: { status: 'failed', failureKind: 'network' },
        charging_plans: { status: 'ready' },
        sessions: { status: 'ready' },
      })
      expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith({ entity: 'providers', category: 'network' })
    })

    it('skips foreign provider details and stores only selected domain fields', async () => {
      // Arrange
      const provider = buildProvider()
      serveProviders([{ user_id: 'other' }, { ...provider, deleted_at: null, extra: 'discard' }])

      // Act
      const result = await initialSync()

      // Assert
      expect(result.providers.status).toBe('ready')
      expect(await db.providers.toArray()).toStrictEqual([{ ...provider, deleted_at: undefined }])
    })

    it('protects a provider saved with its tariff during a download, even in backoff', async () => {
      // Arrange: Hold the response until the offline save has committed.
      const now = utc('2026-05-22')
      vi.useFakeTimers({ toFake: ['Date'], now })
      onTestFinished(() => { vi.useRealTimers() })
      let finishDownload!: (rows: Provider[]) => void
      const download = serveProviders(new Promise(resolve => { finishDownload = resolve }))
      const pull = initialSync()
      await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())

      // Act: Save both inserts and delay the parent before returning a synthetic stale copy.
      const provider = buildProvider()
      const plan = buildChargingPlan({ valid_from: utc('2026-05-21') })
      await changeTariff({ kind: 'add', newProvider: provider, plan })
      await db.sync_outbox.where('table_name').equals('providers').modify({
        retry_count: 1, last_attempt_at: now, next_attempt_at: new Date(now.getTime() + 60_000),
        last_error: 'offline',
      })
      const queue = await db.sync_outbox.toArray()
      expect(queue).toMatchObject([
        { table_name: 'providers', action: 'INSERT', payload: { id: provider.id }, retry_count: 1 },
        { table_name: 'charging_plans', action: 'INSERT', payload: { id: plan.id, provider_id: provider.id } },
      ])
      const unrelated = buildProvider({ id: 'other', name: 'Elli' })
      finishDownload([buildProvider({ name: 'Older name' }), unrelated])
      const result = await pull

      // Assert: Only the unrelated provider refreshes. Both payloads and retry state survive.
      expect(result.providers.status).toBe('ready')
      expect(await db.providers.get(provider.id)).toStrictEqual(queue[0].payload)
      expect(await db.charging_plans.get(plan.id)).toStrictEqual(queue[1].payload)
      expect(await db.sync_outbox.toArray()).toStrictEqual(queue)
      expect(await db.providers.get(unrelated.id)).toEqual(unrelated)
    })

    it('cannot lose a save that starts while the protection check is running', async () => {
      // Arrange: An unrelated queued write gives the check an outbox row to read.
      const provider = buildProvider({ name: 'Before' })
      await db.providers.add(provider)
      await db.sync_outbox.add({
        table_name: 'providers', action: 'INSERT', timestamp: utc('2026-05-21'),
        payload: buildProvider({ id: 'queued', name: 'Shell' }),
      })
      serveProviders([{ ...provider, name: 'Remote' }])
      let save: Promise<void> | undefined
      function saveDuringCheck(item: SyncOutbox) {
        // A separate transaction, requested while the check holds its own.
        save ??= Dexie.ignoreTransaction(() => saveProvider({ ...provider, name: 'Local edit' }))
        return item
      }
      db.sync_outbox.hook('reading', saveDuringCheck)
      onTestFinished(() => db.sync_outbox.hook('reading').unsubscribe(saveDuringCheck))

      // Act
      const result = await initialSync()
      expect(save).toBeDefined()
      await save

      // Assert: The save runs after the refresh instead of between its check and write.
      expect(result.providers.status).toBe('ready')
      expect(await db.providers.get(provider.id)).toMatchObject({ name: 'Local edit' })
    })

    it('skips foreign rows and local owner collisions but ignores a foreign queued write', async () => {
      // Arrange
      const collision = buildProvider({ id: 'collision', user_id: 'other' })
      const eligible = buildProvider({ id: 'eligible', name: 'Elli' })
      await db.providers.bulkAdd([collision, { ...eligible, name: 'Before' }])
      await db.sync_outbox.add({
        table_name: 'providers', action: 'UPDATE', timestamp: utc('2026-05-21'),
        payload: { ...eligible, user_id: 'other' },
      })
      const queue = await db.sync_outbox.toArray()
      serveProviders([
        buildProvider({ id: 'foreign', user_id: 'other' }),
        buildProvider({ id: collision.id }),
        eligible,
      ])

      // Act
      const result = await initialSync()

      // Assert
      expect(result.providers.status).toBe('ready')
      expect(await db.providers.toArray()).toEqual([collision, eligible])
      expect(await db.sync_outbox.toArray()).toStrictEqual(queue)
    })

    it('rolls back the provider batch if the account changes before commit', async () => {
      // Arrange: Cancel after IndexedDB accepts a write, while the transaction is still open.
      const controller = new AbortController()
      serveProviders([buildProvider(), buildProvider({ id: 'second', name: 'Elli' })])
      function changeAccount(this: CreatingHookContext<Provider, string>) {
        this.onsuccess = () => controller.abort()
      }
      db.providers.hook('creating', changeAccount)
      onTestFinished(() => db.providers.hook('creating').unsubscribe(changeAccount))

      // Act
      const result = await initialSync({ signal: controller.signal })

      // Assert
      expect(controller.signal.aborted).toBe(true)
      expect(result.providers.status).toBe('aborted')
      expect(await db.providers.count()).toBe(0)
      expect(supabase.from).not.toHaveBeenCalledWith('charging_plans')
    })

    it('leaves a missing queued provider absent and preserves a pending soft deletion', async () => {
      // Arrange
      const now = utc('2026-05-21')
      const missing = buildProvider({ id: 'missing' })
      const removed = buildProvider({ id: 'removed', name: 'Elli', deleted_at: now })
      const absentFromDownload = buildProvider({ id: 'local-only', name: 'Shell' })
      await db.providers.bulkAdd([removed, absentFromDownload])
      await db.sync_outbox.bulkAdd([
        { table_name: 'providers', action: 'INSERT', payload: missing, timestamp: now },
        { table_name: 'providers', action: 'DELETE', payload: removed, timestamp: now },
      ])
      const queue = await db.sync_outbox.toArray()
      serveProviders([missing, { ...removed, deleted_at: undefined }])

      // Act
      const result = await initialSync()

      // Assert
      expect(result.providers.status).toBe('ready')
      expect(await db.providers.get(missing.id)).toBeUndefined()
      expect(await db.providers.get(removed.id)).toStrictEqual(removed)
      expect(await db.providers.get(absentFromDownload.id)).toStrictEqual(absentFromDownload)
      expect(await db.sync_outbox.toArray()).toStrictEqual(queue)
    })

    it('downloads the canonical ID without resolving a terminal provider name conflict', async () => {
      // Arrange: The staged provider and its tariff still await explicit confirmation.
      const staged = buildProvider()
      const plan = buildChargingPlan()
      const canonical = buildProvider({ id: 'canonical', name: 'IONITY' })
      const now = utc('2026-05-21')
      await db.providers.add(staged)
      await db.charging_plans.add(plan)
      await db.sync_outbox.bulkAdd([
        { table_name: 'providers', action: 'INSERT', payload: staged, timestamp: now,
          retry_count: 1, last_attempt_at: now, failure_kind: 'provider-name-conflict',
          last_error: 'Provider name already exists remotely (active, case-insensitive)' },
        { table_name: 'charging_plans', action: 'INSERT', payload: plan, timestamp: now },
      ])
      const queue = await db.sync_outbox.toArray()
      const later = utc('2026-05-22')
      serveProviders([{ ...staged, updated_at: later, deleted_at: later }, canonical])

      // Act
      const result = await initialSync()

      // Assert
      expect(result.providers.status).toBe('ready')
      expect(await db.providers.get(canonical.id)).toEqual(canonical)
      expect(await db.providers.get(staged.id)).toStrictEqual(staged)
      expect(await db.charging_plans.get(plan.id)).toStrictEqual(plan)
      expect(await db.sync_outbox.toArray()).toStrictEqual(queue)
    })

    it('allows an older provider after the last acknowledgement even with its tariff pending', async () => {
      // Arrange: Only the first provider write is eligible in the first pass.
      const now = utc('2026-05-21')
      const retry = utc('2026-05-22')
      const original = buildProvider({ created_at: utc('2026-05-20'), updated_at: utc('2026-05-20') })
      const latest = { ...original, name: 'Local edit', updated_at: now }
      const plan = buildChargingPlan()
      await db.providers.add(latest)
      await db.charging_plans.add(plan)
      await db.sync_outbox.bulkAdd([
        { table_name: 'providers', action: 'INSERT', payload: original, timestamp: now },
        { table_name: 'providers', action: 'UPDATE', payload: latest, timestamp: now, next_attempt_at: retry },
        { table_name: 'charging_plans', action: 'INSERT', payload: plan, timestamp: now,
          next_attempt_at: utc('2026-05-23') },
      ])
      const [, edit, tariff] = await db.sync_outbox.toArray()
      serveProviders([original])

      // Act: Refresh after each successful upload.
      await processOutbox({ now: () => now })
      await initialSync()
      expect(await db.sync_outbox.toArray()).toStrictEqual([edit, tariff])
      expect(await db.providers.get(latest.id)).toStrictEqual(latest)
      await processOutbox({ now: () => retry })
      await initialSync()

      // Assert: The remaining tariff entry protects only its own row.
      expect(await db.sync_outbox.toArray()).toStrictEqual([tariff])
      expect(await db.providers.get(latest.id)).toEqual(original)
      expect(await db.charging_plans.get(plan.id)).toStrictEqual(plan)
    })
  })

  it('should pull data from Supabase into Dexie during initialSync', async () => {
    // Arrange: Return provider rows from the mocked Supabase select call.
    const mockProviders = [
      buildProvider({ id: 'p1', name: 'Ionity', user_id: 'u1' }),
      buildProvider({ id: 'p2', name: 'Elli', user_id: 'u1' })
    ]

    const mockSelect = vi.fn(() => Promise.resolve({ data: mockProviders, error: null }))
    vi.mocked(supabase.from).mockReturnValue({ select: mockSelect } as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate local data from Supabase.
    await initialSync({ userId: 'u1' })

    // Assert: Remote provider rows are available in Dexie.
    const localProviders = await db.providers.toArray()
    expect(localProviders).toHaveLength(2)
    expect(localProviders[0].name).toBe('Ionity')
  })

  it('should normalize remote provider timestamps before storing them locally', async () => {
    // Arrange: Supabase returns JSON timestamps as ISO strings, including a soft-delete timestamp.
    const remoteProvider = {
      ...buildProvider({ id: 'provider-date-normalization', user_id: 'u1' }),
      created_at: '2026-06-03T08:20:00.000Z',
      updated_at: '2026-06-03T08:25:00.000Z',
      deleted_at: '2026-06-03T08:30:00.000Z',
    }

    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => Promise.resolve({
        data: tableName === 'providers' ? [remoteProvider] : [],
        error: null,
      })
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate the remote provider into Dexie.
    await initialSync({ userId: 'u1' })

    // Assert: Local domain timestamps satisfy the Date-based provider contract.
    const localProvider = await db.providers.get('provider-date-normalization')
    expect(localProvider?.created_at).toBeInstanceOf(Date)
    expect(localProvider?.updated_at).toBeInstanceOf(Date)
    expect(localProvider?.deleted_at).toBeInstanceOf(Date)
    expect(localProvider?.created_at.toISOString()).toBe('2026-06-03T08:20:00.000Z')
    expect(localProvider?.updated_at.toISOString()).toBe('2026-06-03T08:25:00.000Z')
    expect(localProvider?.deleted_at?.toISOString()).toBe('2026-06-03T08:30:00.000Z')
  })

  it('does not repopulate local user tables when hydration resolves after logout cleanup', async () => {
    // Arrange: Seed every local user table and defer the first hydration response.
    const existingProvider = buildProvider({ id: 'existing-provider' })
    const existingPlan = buildChargingPlan({ id: 'existing-plan' })
    const existingSelection = buildProviderPlanSelection({ id: 'existing-selection' })
    const existingSession = buildChargingSession({ id: 'existing-session' })
    await db.providers.add(existingProvider)
    await db.charging_plans.add(existingPlan)
    await db.provider_plan_selections.add(existingSelection)
    await db.sessions.add(existingSession)
    await db.sync_outbox.add({
      table_name: 'sessions',
      action: 'INSERT',
      payload: existingSession,
      timestamp: new Date('2026-05-21T10:00:00.000Z')
    })
    let resolveProviderHydration: ((result: { data: Provider[]; error: null }) => void) | undefined
    const providerHydration = new Promise<{ data: Provider[]; error: null }>((resolve) => {
      resolveProviderHydration = resolve
    })
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => tableName === 'providers'
        ? providerHydration
        : Promise.resolve({ data: [], error: null })
    }) as unknown as ReturnType<typeof supabase.from>)
    const abortController = new AbortController()

    // Act: Begin hydration, abort it, purge logout data, then release the response.
    const hydrationPromise = initialSync({ signal: abortController.signal })
    await vi.waitFor(() => {
      expect(supabase.from).toHaveBeenCalledWith('providers')
    })
    abortController.abort()
    await clearLocalUserData()
    resolveProviderHydration?.({
      data: [buildProvider({ id: 'delayed-provider' })],
      error: null
    })
    await hydrationPromise

    // Assert: The delayed response cannot recreate any former-user local data.
    expect(await db.providers.count()).toBe(0)
    expect(await db.charging_plans.count()).toBe(0)
    expect(await db.provider_plan_selections.count()).toBe(0)
    expect(await db.sessions.count()).toBe(0)
    expect(await db.sync_outbox.count()).toBe(0)
    expect(supabase.from).not.toHaveBeenCalledWith('charging_plans')
    expect(supabase.from).not.toHaveBeenCalledWith('charging_sessions')
  })

  it('should hydrate providers, charging plans, and sessions from their remote tables', async () => {
    // Arrange: Return table-specific rows from Supabase.
    const remoteProviders: Provider[] = [buildProvider({ id: 'p1', name: 'Ionity', user_id: 'u1' })]
    const remoteChargingPlans: ChargingPlan[] = [
      buildChargingPlan({ id: 'cp1', provider_id: 'p1', name: 'Ionity Passport', user_id: 'u1' })
    ]
    const remoteSessions: ChargingSession[] = [
      buildChargingSession({ id: 's1', provider_id: 'p1', tariff_plan_id: 'cp1', user_id: 'u1', total_cost: 1500 })
    ]

    const mockSelect = vi.fn((tableName: string) => {
      if (tableName === 'providers') return Promise.resolve({ data: remoteProviders, error: null })
      if (tableName === 'charging_plans') return Promise.resolve({ data: remoteChargingPlans, error: null })
      if (tableName === 'charging_sessions') return Promise.resolve({ data: remoteSessions, error: null })
      return Promise.resolve({ data: [], error: null })
    })
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => mockSelect(tableName)
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate all local tables from Supabase.
    await initialSync({ userId: 'u1' })

    // Assert: Each remote table is requested and written to the matching Dexie table.
    expect(supabase.from).toHaveBeenCalledWith('providers')
    expect(supabase.from).toHaveBeenCalledWith('charging_plans')
    expect(supabase.from).toHaveBeenCalledWith('charging_sessions')
    expect(await db.providers.toArray()).toEqual(remoteProviders)
    expect(await db.charging_plans.toArray()).toEqual(remoteChargingPlans)
    expect(await db.sessions.toArray()).toEqual(remoteSessions)
  })

  it('requests explicit charging plan columns during initialSync hydration', async () => {
    // Arrange: Capture which select clause each Supabase table receives.
    const selectCalls: Array<{ tableName: string; columns: string }> = []

    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: (columns: string) => {
        selectCalls.push({ tableName, columns })
        return Promise.resolve({ data: [], error: null })
      }
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate local data from Supabase.
    await initialSync()

    // Assert: charging_plans uses a local-domain column allowlist instead of select('*').
    expect(selectCalls).toContainEqual({
      tableName: 'providers',
      columns: [
        'id',
        'user_id',
        'name',
        'created_at',
        'updated_at',
        'deleted_at',
      ].join(', ')
    })
    expect(selectCalls).toContainEqual({
      tableName: 'charging_plans',
      columns: [
        'id',
        'user_id',
        'provider_id',
        'name',
        'valid_from',
        'valid_to',
        'ac_price_per_kwh',
        'dc_price_per_kwh',
        'roaming_ac_price_per_kwh',
        'roaming_dc_price_per_kwh',
        'monthly_base_fee',
        'session_fee',
        'affiliation',
        'notes',
        'created_at',
        'updated_at',
        'deleted_at',
      ].join(', ')
    })
    expect(selectCalls).not.toContainEqual({
      tableName: 'charging_plans',
      columns: '*'
    })
    expect(selectCalls).toContainEqual({
      tableName: 'charging_sessions',
      columns: [
        'id',
        'user_id',
        'session_timestamp',
        'provider_id',
        'provider_name_snapshot',
        'charging_plan_name_snapshot',
        'charging_type',
        'kwh_billed',
        'kwh_added',
        'total_cost',
        'session_mode',
        'tariff_plan_id',
        'ad_hoc_pricing',
        'plan_selection_id',
        'price_snapshot',
        'odometer_km',
        'start_soc_percentage',
        'end_soc_percentage',
        'notes',
        'applied_price_per_kwh',
        'applied_ac_price_per_kwh',
        'applied_dc_price_per_kwh',
        'applied_roaming_ac_price_per_kwh',
        'applied_roaming_dc_price_per_kwh',
        'applied_monthly_base_fee',
        'applied_session_fee',
        'created_at',
        'updated_at',
        'deleted_at',
      ].join(', ')
    })
  })

  describe('tariff refresh', () => {
    const now = utc('2026-05-21')

    function servePlans(plans: ChargingPlan[]) {
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        select: async () => ({ data: table === 'charging_plans' ? plans : [], error: null }),
      }) as unknown as ReturnType<typeof supabase.from>)
    }

    it('keeps blocked inserts, delayed deletions and terminal edits through repeated downloads', async () => {
      // Arrange: A provider conflict blocks the insert. The other versions have their own failures.
      const blocked = buildChargingPlan({ id: 'blocked' })
      const removed = buildChargingPlan({ id: 'removed', provider_id: 'p2', deleted_at: now })
      const rejected = buildChargingPlan({ id: 'rejected', provider_id: 'p3', valid_from: now, ac_price_per_kwh: 40 })
      const local = [blocked, removed, rejected]
      await db.charging_plans.bulkAdd(local)
      const failed = { timestamp: now, retry_count: 1, last_attempt_at: now }
      await db.sync_outbox.bulkAdd([
        { table_name: 'providers', action: 'INSERT', payload: buildProvider(), ...failed,
          failure_kind: 'provider-name-conflict', last_error: 'Provider name already exists remotely (active, case-insensitive)' },
        { table_name: 'charging_plans', action: 'INSERT', payload: blocked, timestamp: now },
        { table_name: 'charging_plans', action: 'DELETE', payload: removed, ...failed,
          next_attempt_at: utc('2026-05-22'), last_error: 'offline' },
        { table_name: 'charging_plans', action: 'UPDATE', payload: rejected, ...failed, last_error: 'validation failed' },
      ])
      const evidence = await db.sync_outbox.toArray()
      const fresh = buildChargingPlan({ id: 'fresh', provider_id: 'p3', valid_from: utc('2026-01-01'), valid_to: now })
      servePlans([...local.map(plan => ({ ...plan, ac_price_per_kwh: 35, deleted_at: undefined })), fresh])

      // Act: Replaying ineligible work between downloads must leave the evidence intact.
      expect((await initialSync()).charging_plans.status).toBe('ready')
      vi.mocked(supabase.from).mockClear()
      await processOutbox({ now: () => now })
      expect(supabase.from).not.toHaveBeenCalled()
      expect((await initialSync()).charging_plans.status).toBe('ready')

      // Assert: The deleted version stays hidden, and an earlier version of the same tariff arrives.
      expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
      expect(await db.charging_plans.bulkGet(local.map(plan => plan.id))).toStrictEqual(local)
      expect(await getChargingPlanVersions('user-1')).toEqual([blocked, fresh, rejected])
    })

    it('ignores a stale acknowledgement if the same queue entry now holds a corrected tariff', async () => {
      // Arrange: Replace only the payload during upload, keeping the same ID, action and timestamp.
      const original = buildChargingPlan({ ac_price_per_kwh: 35 })
      const corrected = { ...original, ac_price_per_kwh: 40 }
      await db.charging_plans.add(original)
      const id = await db.sync_outbox.add({
        table_name: 'charging_plans', action: 'UPDATE', payload: original, timestamp: now,
      })
      const upsert = vi.fn(async () => {
        await db.transaction('rw', db.charging_plans, db.sync_outbox, async () => {
          await db.charging_plans.put(corrected)
          await db.sync_outbox.update(id, { payload: corrected })
        })
        return { error: null }
      })
      vi.mocked(supabase.from).mockReturnValue({ upsert } as unknown as ReturnType<typeof supabase.from>)

      // Act: The next download reflects the successful upload, which predates the correction.
      await processOutbox()
      servePlans([original])
      await initialSync()

      // Assert
      expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ac_price_per_kwh: 35 }))
      expect(await db.sync_outbox.get(id)).toMatchObject({ payload: corrected })
      expect(await db.charging_plans.get(original.id)).toStrictEqual(corrected)
    })

    it('keeps local prices and queue evidence on a failed tariff pull and continues to sessions', async () => {
      // Arrange
      const plan = buildChargingPlan()
      await db.charging_plans.add(plan)
      await db.sync_outbox.add({ table_name: 'charging_plans', action: 'UPDATE', payload: plan, timestamp: now })
      const evidence = await db.sync_outbox.toArray()
      const receipt = buildChargingSession()
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        select: async () => table === 'charging_plans'
          ? { data: null, error: { message: 'Unavailable' } }
          : { data: table === 'charging_sessions' ? [receipt] : [], error: null },
      }) as unknown as ReturnType<typeof supabase.from>)

      // Act
      const result = await initialSync()

      // Assert
      expect(result.charging_plans).toEqual({ status: 'failed', failureKind: 'network' })
      expect(await db.charging_plans.toArray()).toStrictEqual([plan])
      expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
      expect(await db.sessions.get(receipt.id)).toEqual(receipt)
    })

    it('rolls back the entire tariff download if the account changes during local writes', async () => {
      // Arrange: Dispose the old runtime after the network response has already arrived.
      const controller = new AbortController()
      servePlans([buildChargingPlan({ id: 'one' }), buildChargingPlan({ id: 'two' })])
      const changeAccount = () => { controller.abort() }
      db.charging_plans.hook('creating', changeAccount)

      // Act
      try {
        const result = await initialSync({ signal: controller.signal })

        // Assert: Neither the old account's writes nor a ready status can survive.
        expect(controller.signal.aborted).toBe(true)
        expect(result.charging_plans).toEqual({ status: 'aborted' })
        expect(await db.charging_plans.count()).toBe(0)
      } finally {
        db.charging_plans.hook('creating').unsubscribe(changeAccount)
      }
    })

    it('skips foreign downloads and local ownership collisions while refreshing eligible versions', async () => {
      // Arrange: An unrelated owner's queued ID must not reserve a version for this account.
      const collision = buildChargingPlan({ id: 'collision', user_id: 'other' })
      const eligible = buildChargingPlan({ id: 'eligible', ac_price_per_kwh: 40 })
      await db.charging_plans.bulkAdd([collision, { ...eligible, ac_price_per_kwh: 35 }])
      await db.sync_outbox.add({
        table_name: 'charging_plans', action: 'UPDATE', timestamp: utc('2026-01-01'),
        payload: { ...eligible, user_id: 'other' },
      })
      const queue = await db.sync_outbox.toArray()
      servePlans([
        buildChargingPlan({ id: 'foreign', user_id: 'other' }),
        buildChargingPlan({ id: collision.id }),
        eligible,
      ])

      // Act
      const result = await initialSync()

      // Assert
      expect(result.charging_plans.status).toBe('ready')
      expect(await db.charging_plans.toArray()).toEqual([collision, eligible])
      expect(await db.sync_outbox.toArray()).toStrictEqual(queue)
    })
  })

  it('should omit generated charging plan columns during initialSync hydration', async () => {
    // Arrange: Supabase select('*') returns generated columns that clients cannot write back.
    const remoteChargingPlan = {
      ...buildChargingPlan({ id: 'cp-generated', user_id: 'u1' }),
      valid_period: '[2026-05-21,infinity)',
    }

    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => Promise.resolve({
        data: tableName === 'charging_plans' ? [remoteChargingPlan] : [],
        error: null,
      })
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate remote rows into Dexie.
    await initialSync({ userId: 'u1' })

    // Assert: Local charging plans keep only writable domain fields.
    const localChargingPlan = await db.charging_plans.get('cp-generated')
    expect(localChargingPlan?.id).toBe('cp-generated')
    expect(localChargingPlan).not.toHaveProperty('valid_period')
  })

  it('should normalize remote charging plan timestamps before storing them locally', async () => {
    // Arrange: Supabase returns JSON timestamps as ISO strings, including nullable lifecycle timestamps.
    const remoteChargingPlan = {
      ...buildChargingPlan({ id: 'plan-date-normalization', user_id: 'u1' }),
      valid_from: '2026-06-01T00:00:00.000Z',
      valid_to: '2026-06-30T23:59:59.999Z',
      created_at: '2026-06-01T08:20:00.000Z',
      updated_at: '2026-06-02T08:25:00.000Z',
      deleted_at: '2026-06-03T08:30:00.000Z',
    }

    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => Promise.resolve({
        data: tableName === 'charging_plans' ? [remoteChargingPlan] : [],
        error: null,
      })
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate the remote charging plan into Dexie.
    await initialSync({ userId: 'u1' })

    // Assert: Local domain timestamps satisfy the Date-based charging-plan contract.
    const localChargingPlan = await db.charging_plans.get('plan-date-normalization')
    expect(localChargingPlan?.valid_from).toBeInstanceOf(Date)
    expect(localChargingPlan?.valid_to).toBeInstanceOf(Date)
    expect(localChargingPlan?.created_at).toBeInstanceOf(Date)
    expect(localChargingPlan?.updated_at).toBeInstanceOf(Date)
    expect(localChargingPlan?.deleted_at).toBeInstanceOf(Date)
    expect(localChargingPlan?.valid_from.toISOString()).toBe('2026-06-01T00:00:00.000Z')
    expect(localChargingPlan?.valid_to?.toISOString()).toBe('2026-06-30T23:59:59.999Z')
    expect(localChargingPlan?.created_at.toISOString()).toBe('2026-06-01T08:20:00.000Z')
    expect(localChargingPlan?.updated_at.toISOString()).toBe('2026-06-02T08:25:00.000Z')
    expect(localChargingPlan?.deleted_at?.toISOString()).toBe('2026-06-03T08:30:00.000Z')
  })

  it('should normalize remote charging session timestamps before storing them locally', async () => {
    // Arrange: Supabase returns JSON timestamps as ISO strings.
    const remoteSession = {
      ...buildChargingSession({ id: 's-date-normalization', user_id: 'u1' }),
      session_timestamp: '2026-06-03T08:15:00.000Z',
      created_at: '2026-06-03T08:20:00.000Z',
      updated_at: '2026-06-03T08:20:00.000Z',
    }

    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => Promise.resolve({
        data: tableName === 'charging_sessions' ? [remoteSession] : [],
        error: null,
      })
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate the remote session into Dexie.
    await initialSync({ userId: 'u1' })

    // Assert: Local domain timestamps satisfy the Date-based session contract.
    const localSession = await db.sessions.get('s-date-normalization')
    expect(localSession?.session_timestamp).toBeInstanceOf(Date)
    expect(localSession?.created_at).toBeInstanceOf(Date)
    expect(localSession?.updated_at).toBeInstanceOf(Date)
    expect(localSession?.session_timestamp.toISOString()).toBe('2026-06-03T08:15:00.000Z')
  })

  it('hydrates an ad-hoc billing provider and CPO without creating a provider link', async () => {
    // Arrange: Supabase returns the billing-provider and operator snapshots.
    const remoteSession = {
      ...buildAdHocChargingSession({ id: 'ad-hoc-hydration' }),
      session_timestamp: '2026-06-03T08:15:00.000Z',
      created_at: '2026-06-03T08:20:00.000Z',
      updated_at: '2026-06-03T08:20:00.000Z',
    }
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => Promise.resolve({
        data: tableName === 'charging_sessions' ? [remoteSession] : [],
        error: null,
      })
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate the remote session into Dexie.
    await initialSync()

    // Assert: The role snapshots round-trip while provider linkage remains absent.
    const localSession = await db.sessions.get('ad-hoc-hydration')
    expect(localSession).toMatchObject({
      session_mode: 'ad_hoc',
      provider_id: null,
      provider_name_snapshot: 'Cariqa',
      ad_hoc_pricing: { cpoName: 'TEAG', pricePerKwh: 59 },
    })
  })

  it.each([
    ['session with a malformed date', { ...buildChargingSession(), session_timestamp: '2026-02-01junk' }, 'session_timestamp'],
    ['plan session without a provider', { ...buildChargingSession(), provider_id: null }, 'provider_id'],
    ['ad-hoc session with a provider link', { ...buildAdHocChargingSession(), provider_id: 'provider-linked' }, 'provider_id'],
    ['ad-hoc session without a billing-provider snapshot', { ...buildAdHocChargingSession(), provider_name_snapshot: '   ' }, 'provider_name_snapshot'],
    ['ad-hoc session with a blank CPO snapshot', {
      ...buildAdHocChargingSession(),
      ad_hoc_pricing: { cpoName: '   ', pricePerKwh: 59 },
    }, 'ad_hoc_pricing'],
    ['ad-hoc session with a non-string CPO snapshot', {
      ...buildAdHocChargingSession(),
      ad_hoc_pricing: { cpoName: 42, pricePerKwh: 59 },
    }, 'ad_hoc_pricing'],
    ['ad-hoc session with an invalid session fee', {
      ...buildAdHocChargingSession(),
      ad_hoc_pricing: { cpoName: 'TEAG', pricePerKwh: 59, pricePerSession: '199' },
    }, 'ad_hoc_pricing'],
    ['ad-hoc session with malformed other fees', {
      ...buildAdHocChargingSession(),
      ad_hoc_pricing: { cpoName: 'TEAG', pricePerKwh: 59, otherFees: { amount: 50 } },
    }, 'ad_hoc_pricing'],
    ['ad-hoc session with an invalid other-fee amount', {
      ...buildAdHocChargingSession(),
      ad_hoc_pricing: {
        cpoName: 'TEAG',
        pricePerKwh: 59,
        otherFees: [{ label: 'Parking', amount: 12.5 }],
      },
    }, 'ad_hoc_pricing'],
    ['ad-hoc session with a non-string receipt URL', {
      ...buildAdHocChargingSession(),
      ad_hoc_pricing: { cpoName: 'TEAG', pricePerKwh: 59, receiptUrl: 42 },
    }, 'ad_hoc_pricing'],
  ])('rejects %s before writing the session batch', async (_description, invalidSession, field) => {
    // Arrange: Keep an existing row that an invalid remote batch must not replace.
    const existingSession = buildChargingSession({ id: 'existing-session' })
    await db.sessions.add(existingSession)
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => Promise.resolve({
        data: tableName === 'charging_sessions'
          ? [buildChargingSession({ id: 'otherwise-valid-session' }), invalidSession]
          : [],
        error: null,
      })
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Attempt to hydrate a session batch containing an invalid row.
    const result = await initialSync()

    // Assert: Validation is atomic for the session table.
    expect(await db.sessions.toArray()).toEqual([existingSession])
    expect(result.sessions).toEqual({ status: 'failed', failureKind: 'invalid_data' })
    expect(consoleErrorSpy.mock.calls).toEqual([[{ entity: 'sessions', field, category: expect.any(String) }]])
  })

  it.each([
    ['null response', null],
    ['non-array response', {}],
    ['identical duplicates', [buildChargingSession(), buildChargingSession()]],
    ['duplicate across owners', [buildChargingSession(), buildChargingSession({ user_id: 'other' })]],
    ['malformed foreign row', [
      buildChargingSession(), { ...buildAdHocChargingSession({ user_id: 'other' }), charging_plan_name_snapshot: 3 },
    ]],
  ])('rejects a session batch with %s before filtering owners', async (_label, data) => {
    // Arrange
    const saved = buildChargingSession({ notes: 'offline' })
    await db.sessions.add(saved)
    vi.mocked(supabase.from).mockImplementation((table: string) => ({
      select: async () => ({ data: table === 'charging_sessions' ? data : [], error: null }),
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act
    const result = await initialSync()

    // Assert
    expect(result).toEqual({
      providers: { status: 'ready' }, charging_plans: { status: 'ready' },
      sessions: { status: 'failed', failureKind: 'invalid_data' },
    })
    expect(await db.sessions.toArray()).toStrictEqual([saved])
  })

  it.each(['returned', 'rejected', 'write'])('isolates a %s session failure without exposing details', async failure => {
    // Arrange
    const error = new Error('private details')
    vi.mocked(supabase.from).mockImplementation((table: string) => ({
      select: async () => {
        if (table !== 'charging_sessions') return { data: [], error: null }
        if (failure === 'rejected') throw error
        if (failure === 'returned') return { data: null, error }
        return { data: [buildChargingSession()], error: null }
      },
    }) as unknown as ReturnType<typeof supabase.from>)
    if (failure === 'write') {
      function failWrite() { throw error }
      db.sessions.hook('creating', failWrite)
      onTestFinished(() => db.sessions.hook('creating').unsubscribe(failWrite))
    }

    // Act
    const result = await initialSync()

    // Assert
    expect(result).toEqual({
      providers: { status: 'ready' }, charging_plans: { status: 'ready' },
      sessions: { status: 'failed', failureKind: failure === 'write' ? 'invalid_data' : 'network' },
    })
    expect(await db.sessions.count()).toBe(0)
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith({
      entity: 'sessions', category: failure === 'write' ? 'write' : 'network',
    })
  })

  it('isolates invalid session hydration from providers and charging plans', async () => {
    // Arrange: Return valid earlier tables and an invalid session provider combination.
    const provider = buildProvider({ id: 'hydrated-provider' })
    const plan = buildChargingPlan({ id: 'hydrated-plan', provider_id: provider.id })
    const existingSession = buildChargingSession({ id: 'preserved-session' })
    await db.sessions.add(existingSession)
    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => Promise.resolve({
        data: tableName === 'providers'
          ? [provider]
          : tableName === 'charging_plans'
            ? [plan]
            : [{ ...buildAdHocChargingSession(), provider_id: provider.id }],
        error: null,
      })
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate all remote tables.
    const result = await initialSync()

    // Assert: Only the invalid sessions table is rejected.
    expect(await db.providers.toArray()).toEqual([provider])
    expect(await db.charging_plans.toArray()).toEqual([plan])
    expect(await db.sessions.toArray()).toEqual([existingSession])
    expect(result).toEqual({
      providers: { status: 'ready' },
      charging_plans: { status: 'ready' },
      sessions: { status: 'failed', failureKind: 'invalid_data' },
    })
  })

  it('should continue initialSync when one remote table fails', async () => {
    // Arrange: Make providers fail while charging_plans and sessions still return data.
    const remoteChargingPlans: ChargingPlan[] = [
      buildChargingPlan({ id: 'cp1', provider_id: 'p1', name: 'Fallback plan', user_id: 'u1' })
    ]
    const remoteSessions: ChargingSession[] = [
      buildChargingSession({ id: 's1', provider_id: 'p1', tariff_plan_id: 'cp1', user_id: 'u1', total_cost: 1500 })
    ]

    vi.mocked(supabase.from).mockImplementation((tableName: string) => ({
      select: () => {
        if (tableName === 'providers') return Promise.resolve({ data: null, error: { message: 'Provider pull failed' } })
        if (tableName === 'charging_plans') return Promise.resolve({ data: remoteChargingPlans, error: null })
        if (tableName === 'charging_sessions') return Promise.resolve({ data: remoteSessions, error: null })
        return Promise.resolve({ data: [], error: null })
      }
    }) as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate local data from Supabase.
    const result = await initialSync({ userId: 'u1' })

    // Assert: A single table error does not block remaining local hydration.
    expect(await db.providers.count()).toBe(0)
    expect(await db.charging_plans.toArray()).toEqual(remoteChargingPlans)
    expect(await db.sessions.toArray()).toEqual(remoteSessions)
    expect(consoleErrorSpy).toHaveBeenCalledExactlyOnceWith({ entity: 'providers', category: 'network' })
    expect(result).toEqual({
      providers: { status: 'failed', failureKind: 'network' },
      charging_plans: { status: 'ready' },
      sessions: { status: 'ready' },
    })
  })

  it('should keep pending outbox items during initialSync', async () => {
    // Arrange: Queue a local write and return no remote rows.
    await queueWithLocalSessions({
      table_name: 'sessions',
      action: 'INSERT',
      payload: buildChargingSession({ id: 'pending-local' }),
      timestamp: new Date()
    })
    vi.mocked(supabase.from).mockReturnValue({
      select: vi.fn(() => Promise.resolve({ data: [], error: null }))
    } as unknown as ReturnType<typeof supabase.from>)

    // Act: Hydrate local data from Supabase.
    await initialSync()

    // Assert: Pulling remote data does not discard unsynced local writes.
    const pendingItems = await db.sync_outbox.toArray()
    expect(pendingItems).toHaveLength(1)
    expect(pendingItems[0].payload.id).toBe('pending-local')
  })

  it('preserves an offline session correction through stale hydration, exact replay and a later odometer-only edit', async () => {
    // Arrange: Only Dexie carries the local pricing_context compatibility field.
    const seed = buildAdHocChargingSession({
      id: 'witness', notes: 'remote old', total_cost: 590,
    })
    const { pricing_context, ...remoteSeed } = seed
    let remote = structuredClone(remoteSeed)
    const selectSessions = vi.fn(async () => ({ data: [structuredClone(remote)], error: null }))
    const upsert = vi.fn<(payload: typeof remote) => Promise<{ error: null }>>()
    vi.mocked(supabase.from).mockImplementation((table: string) => (
      table === 'charging_sessions'
        ? { select: selectSessions, upsert }
        : { select: async () => ({ data: [], error: null }) }
    ) as unknown as ReturnType<typeof supabase.from>)

    async function expectState(local: typeof seed, server: typeof seed, queue: SyncOutbox[]) {
      expect(await db.sync_outbox.toArray()).toStrictEqual(queue)
      expect(withoutNulls(remote)).toEqual(withoutNulls({ ...server, pricing_context: undefined }))
      const stored = await db.sessions.get(seed.id)
      expect(stored?.notes).toBe(local.notes)
      expect(stored).toStrictEqual(local)
    }

    async function captureUpdate(expected: typeof seed) {
      const [entry] = await db.sync_outbox.toArray()
      expect(entry).toMatchObject({ id: expect.any(Number), timestamp: expect.any(Date) })
      const receipt = { ...expected, updated_at: entry.timestamp, deleted_at: undefined }
      expect(entry).toStrictEqual({
        id: entry.id,
        table_name: 'sessions',
        action: 'UPDATE',
        payload: receipt,
        timestamp: entry.timestamp,
        retry_count: 0,
        last_attempt_at: undefined,
        next_attempt_at: undefined,
        last_error: undefined,
      })
      return { entry, receipt }
    }

    async function replay({ entry, receipt }: Awaited<ReturnType<typeof captureUpdate>>) {
      // The server accepts the write before its success response reaches the client.
      let acknowledge!: () => void
      const response = new Promise<void>((resolve) => { acknowledge = resolve })
      upsert.mockClear().mockImplementationOnce(async (payload) => {
        remote = structuredClone(payload)
        await response
        return { error: null }
      })
      const processing = processOutbox()
      try {
        await vi.waitFor(() => expect(upsert).toHaveBeenCalledTimes(1))
        await expectState(receipt, receipt, [entry])
      } finally {
        acknowledge()
        await processing
      }
      expect(upsert).toHaveBeenCalledTimes(1)
      await expectState(receipt, receipt, [])
    }

    await db.sessions.put(seed)
    expect(pricing_context).toBe('ad_hoc')
    expect(seed.odometer_km).toBeUndefined()
    await expectState(seed, seed, [])

    // Act: Save offline, then pull the same ID while the server still has the old note.
    await saveSession({ session: { ...seed, notes: 'offline new' }, mode: 'edit' })
    const q1 = await captureUpdate({ ...seed, notes: 'offline new' })
    await expectState(q1.receipt, seed, [q1.entry])
    const pull = await initialSync()

    // Assert: The stale pull must preserve both the correction and the exact pending update.
    expect(selectSessions).toHaveBeenCalledTimes(1)
    expect(pull.sessions.status).toBe('ready')
    await expectState(q1.receipt, seed, [q1.entry])
    await replay(q1)

    // Act: Reopen the stored receipt and change only the odometer.
    const reopened = await db.sessions.get(seed.id)
    if (!reopened) throw new Error('Missing receipt after first replay')
    await saveSession({ session: { ...reopened, odometer_km: 28000 }, mode: 'edit' })

    // Assert: A distinct full update carries the correction through the second acknowledgement.
    const q2 = await captureUpdate({ ...q1.receipt, odometer_km: 28000 })
    expect(q2.entry.id).not.toBe(q1.entry.id)
    await expectState(q2.receipt, q1.receipt, [q2.entry])
    await replay(q2)
  })

  /** A change waiting for its retry must not upload after, and so undo, a newer one. */
  describe('changes behind a delayed retry', () => {
    const start = new Date('2026-05-21T12:00:00.000Z')
    const at = (seconds: number) => new Date(start.getTime() + seconds * 1000)
    const upcomingStart = utc('2026-07-01')
    const current = buildChargingPlan({ id: 'current', valid_from: utc('2026-01-01'), valid_to: null })
    const upcoming = buildChargingPlan({ id: 'upcoming', valid_from: upcomingStart, valid_to: null })
    const outage = { code: '503', message: 'Service unavailable' }

    const queue = (
      table: SyncOutbox['table_name'], action: SyncOutbox['action'], payload: SyncOutbox['payload'],
      timestamp: Date, retry: Partial<SyncOutbox> = {},
    ) => db.sync_outbox.add({ table_name: table, action, payload, timestamp, ...retry })

    /** Captures the tariff as a form or confirmation does when the user opens it. */
    const openTariff = async () => ({
      userId: 'user-1', providerId: current.provider_id, name: current.name,
      openedVersions: (await db.charging_plans.filter(plan => !plan.deleted_at).toArray()).map(plan => ({
        id: plan.id, updated_at: plan.updated_at, valid_from: plan.valid_from, valid_to: plan.valid_to ?? null,
      })),
    })

    /** Simulates the server, including its rejection of overlapping versions. */
    function mockServer(plans: ChargingPlan[] = []) {
      const server = {
        plans: new Map(plans.map(plan => [plan.id, plan])),
        selections: new Map<string, ProviderPlanSelection>(),
        uploads: [] as string[],
        /** Return true to fail this upload with a temporary error. */
        fails: (() => false) as (id: string) => boolean,
      }
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        upsert: async (row: ChargingPlan | ProviderPlanSelection) => {
          if (server.fails(row.id)) return { error: outage }
          if (table === 'charging_plans') {
            const plan = row as ChargingPlan
            if (!plan.deleted_at && hasRemoteOverlap(plan, [...server.plans.values()])) {
              return { error: { code: '23P01', message: 'charging_plans_no_overlapping_active_versions' } }
            }
            server.plans.set(plan.id, plan)
          }
          if (table === 'provider_plan_selections') server.selections.set(row.id, row as ProviderPlanSelection)
          server.uploads.push(row.id)
          return { error: null }
        },
      }) as unknown as ReturnType<typeof supabase.from>)
      return server
    }

    it('protects saves during a download and a retry until each tariff edit is acknowledged', async () => {
      // Arrange: Finish the first offline save after the server read has started.
      vi.useFakeTimers({ toFake: ['Date'], now: start })
      onTestFinished(() => { vi.useRealTimers() })
      await db.providers.add(buildProvider())
      await db.charging_plans.add(current)
      const edit = async (rate: number) => changeTariff({
        kind: 'edit-current', tariff: await openTariff(), versionId: current.id, name: current.name,
        validTo: null, affiliation: undefined, notes: undefined, prices: buildPrices({ ac_price_per_kwh: rate }),
      })
      let remote = current
      const download = vi.fn(async () => ({ data: [remote], error: null }))
      download.mockImplementationOnce(async () => {
        await edit(40)
        return { data: [current], error: null }
      })
      const upload = vi.fn(async (plan: ChargingPlan): Promise<{ error: typeof outage | null }> => {
        remote = plan
        return { error: null }
      })
      upload.mockResolvedValueOnce({ error: outage }).mockImplementationOnce(async plan => {
        await edit(45)
        remote = plan
        return { error: null }
      })
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        select: table === 'charging_plans' ? download : async () => ({ data: [], error: null }),
        upsert: upload,
      }) as unknown as ReturnType<typeof supabase.from>)

      // Act and Assert: A refresh during backoff cannot restore the old rate or erase the retry.
      expect((await initialSync()).charging_plans.status).toBe('ready')
      expect(await db.charging_plans.get(current.id)).toMatchObject({ ac_price_per_kwh: 40 })
      await processOutbox()
      const [first] = await db.sync_outbox.toArray()
      expect(first).toMatchObject({ retry_count: 1, next_attempt_at: at(60), last_error: outage.message })
      await initialSync()
      await processOutbox()
      expect(await db.sync_outbox.toArray()).toStrictEqual([first])
      expect(await db.charging_plans.get(current.id)).toMatchObject({ ac_price_per_kwh: 40 })

      // Act and Assert: The retry acknowledges only the first edit. Its response is stale for the second.
      vi.setSystemTime(at(60))
      await processOutbox()
      expect(remote.ac_price_per_kwh).toBe(40)
      const remaining = await db.sync_outbox.toArray()
      expect(remaining).toMatchObject([{ payload: { ac_price_per_kwh: 45 } }])
      expect(remaining[0].id).not.toBe(first.id)
      await initialSync()
      expect(await db.charging_plans.get(current.id)).toStrictEqual(remaining[0].payload)
      await processOutbox()
      await processOutbox()
      expect(upload.mock.calls.map(([plan]) => plan.ac_price_per_kwh)).toEqual([40, 40, 45])
      expect(await db.sync_outbox.count()).toBe(0)

      // Act and Assert: A newer server change is eligible after the last acknowledgement.
      remote = { ...remote, ac_price_per_kwh: 50 }
      await initialSync()
      expect(await db.charging_plans.get(current.id)).toMatchObject({ ac_price_per_kwh: 50 })
    })

    it('keeps upcoming prices deleted when a tariff is retired before their failed upload is retried', async () => {
      // Arrange: The new end date uploads, but the upcoming version fails once.
      vi.useFakeTimers({ toFake: ['Date'], now: start })
      onTestFinished(() => { vi.useRealTimers() })
      await db.providers.add(buildProvider())
      await db.charging_plans.add(current)
      const server = mockServer([current])
      server.fails = id => id !== current.id
      await changeTariff({
        kind: 'add-version', tariff: await openTariff(), validFrom: upcomingStart, validTo: null,
        affiliation: undefined, notes: undefined, prices: buildPrices({ ac_price_per_kwh: 65 }),
      })
      await processOutbox()
      server.fails = () => false

      // Act: Retire during the wait, sync, and sync again once the retry is due.
      vi.setSystemTime(at(10))
      await changeTariff({ kind: 'retire', tariff: await openTariff(), lastDay: utc('2026-05-21') })
      await processOutbox()
      vi.setSystemTime(at(3600))
      await processOutbox()

      // Assert: The server ends in the state the user confirmed.
      const active = [...server.plans.values()].filter(plan => !plan.deleted_at)
      expect(active).toEqual([expect.objectContaining({ id: 'current', valid_to: utc('2026-05-22') })])
      expect(server.plans.size).toBe(2)
      expect(await db.sync_outbox.count()).toBe(0)
    })

    it.each([
      { failure: 'every upload', failing: ['current', 'upcoming'] },
      { failure: 'only the upload of the new version', failing: ['upcoming'] },
    ])('keeps removed upcoming prices deleted after $failure failed', async ({ failing }) => {
      // Arrange: Add upcoming prices, fail to upload them, then remove them again.
      const server = mockServer([current])
      await queue('charging_plans', 'UPDATE', { ...current, valid_to: upcomingStart }, start)
      await queue('charging_plans', 'INSERT', upcoming, start)
      server.fails = id => failing.includes(id)
      await processOutbox({ now: () => start })
      await queue('charging_plans', 'DELETE', { ...upcoming, deleted_at: at(10) }, at(10))
      await queue('charging_plans', 'UPDATE', current, at(10))
      await processOutbox({ now: () => at(10) })

      // Act: Reconnect before the failed upload is due, then sync after the wait.
      server.fails = () => false
      await processOutbox({ now: () => at(30) })
      await processOutbox({ now: () => at(3600) })

      // Assert: The previous version continues and the removed one stays deleted.
      expect(server.plans.get('current')?.valid_to).toBeNull()
      expect(server.plans.get('upcoming')?.deleted_at).toEqual(at(10))
      expect(await db.sync_outbox.count()).toBe(0)
    })

    it.each([
      { history: 'before their first sync', syncs: false, failing: [] },
      { history: 'after they were uploaded', syncs: true, failing: [] },
      { history: 'after every upload failed', syncs: true, failing: ['current', 'upcoming'] },
      { history: 'after only their own upload failed', syncs: true, failing: ['upcoming'] },
    ])('removes upcoming prices $history without an overlap or gap on the server', async ({ syncs, failing }) => {
      // Arrange: Add upcoming prices offline and sync them, or not.
      vi.useFakeTimers({ toFake: ['Date'], now: start })
      onTestFinished(() => { vi.useRealTimers() })
      await db.providers.add(buildProvider())
      await db.charging_plans.add(current)
      const server = mockServer([current])
      await changeTariff({
        kind: 'add-version', tariff: await openTariff(), validFrom: upcomingStart, validTo: null,
        affiliation: undefined, notes: undefined, prices: buildPrices({ ac_price_per_kwh: 65 }),
      })
      const added = (await db.charging_plans.toArray()).find(plan => plan.id !== current.id)!
      server.fails = id => failing.includes(id === current.id ? 'current' : 'upcoming')
      if (syncs) await processOutbox()
      server.fails = () => false

      // Act: Remove them, sync, and sync again once any retry is due.
      vi.setSystemTime(at(10))
      await changeTariff({ kind: 'remove-upcoming', tariff: await openTariff(), versionId: added.id })
      await processOutbox()
      vi.setSystemTime(at(3600))
      await processOutbox()

      // Assert: The earlier prices continue without an end, and nothing is left to sync.
      const active = [...server.plans.values()].filter(plan => !plan.deleted_at)
      expect(active).toEqual([expect.objectContaining({ id: 'current', valid_to: null })])
      expect(await db.sync_outbox.count()).toBe(0)
    })

    it('holds newer versions of any tariff of that provider, but not of other providers', async () => {
      // Arrange: One delayed change, then changes to the same provider and to another one.
      const server = mockServer()
      const otherTariff = buildChargingPlan({ id: 'other-tariff', name: 'Other tariff' })
      const otherProvider = buildChargingPlan({ id: 'other-provider', provider_id: 'provider-2' })
      await queue('charging_plans', 'UPDATE', current, start, { retry_count: 1, next_attempt_at: at(60) })
      await queue('charging_plans', 'INSERT', otherTariff, at(1))
      await queue('charging_plans', 'INSERT', otherProvider, at(2))

      // Act: Sync during the wait and again after it.
      await processOutbox({ now: () => at(59) })
      const uploadedDuringWait = [...server.uploads]
      await processOutbox({ now: () => at(60) })

      // Assert: Only the other provider moved ahead; the rest kept its order.
      expect(uploadedDuringWait).toEqual(['other-provider'])
      expect(server.uploads).toEqual(['other-provider', 'current', 'other-tariff'])
    })

    it('never lets an older plan selection change overwrite a newer one', async () => {
      // Arrange: The first upload of a selection fails, then the selection is deleted.
      const server = mockServer()
      const selection = buildProviderPlanSelection({ id: 'selection' })
      const other = buildProviderPlanSelection({ id: 'other-selection' })
      await queue('provider_plan_selections', 'UPDATE', selection, start)
      server.fails = () => true
      await processOutbox({ now: () => start })
      server.fails = () => false
      await queue('provider_plan_selections', 'DELETE', { ...selection, deleted_at: at(10) }, at(10))
      await queue('provider_plan_selections', 'INSERT', other, at(11))

      // Act: Sync during the wait and again after it.
      await processOutbox({ now: () => at(30) })
      const uploadedDuringWait = [...server.uploads]
      await processOutbox({ now: () => at(3600) })

      // Assert: The deletion wins, and an unrelated selection did not have to wait.
      expect(server.selections.get('selection')?.deleted_at).toEqual(at(10))
      expect(uploadedDuringWait).toEqual(['other-selection'])
      expect(await db.sync_outbox.count()).toBe(0)
    })

    it.each([
      { attempt: 'first uploaded', retry: {} },
      { attempt: 'retried', retry: { retry_count: 1, next_attempt_at: at(60) } },
    ])('lets a correction replace a change that is rejected as an overlap when $attempt', async ({ retry }) => {
      // Arrange: The first version overlaps the current one; its correction does not.
      const server = mockServer([{ ...current, valid_to: upcomingStart }])
      await queue('charging_plans', 'INSERT', { ...upcoming, valid_from: utc('2026-06-01') }, start, retry)
      await queue('charging_plans', 'UPDATE', upcoming, at(10))

      // Act: Reject the change and send its correction in one pass.
      await processOutbox({ now: () => at(60) })

      // Assert: The rejection held nothing up and the correction cleared it.
      expect(server.plans.get('upcoming')?.valid_from).toEqual(upcomingStart)
      expect(await db.sync_outbox.count()).toBe(0)
    })

    it('does not hold tariff changes behind a delayed one that a rejected change blocks', async () => {
      // Arrange: A session still needs the rejected version, so its deletion cannot upload.
      const server = mockServer([current])
      await queue('charging_plans', 'INSERT', upcoming, start, {
        retry_count: 1, last_attempt_at: at(1),
        last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
      })
      await queue('charging_plans', 'DELETE', { ...upcoming, deleted_at: at(2) }, at(2), {
        retry_count: 1, last_attempt_at: at(2), next_attempt_at: at(60),
      })
      await queue('charging_plans', 'UPDATE', { ...current, notes: 'edited' }, at(3))
      await queueWithLocalSessions({
        table_name: 'sessions', action: 'UPDATE', timestamp: at(4),
        payload: buildChargingSession({ tariff_plan_id: upcoming.id }),
      })

      // Act: Sync after the wait.
      await processOutbox({ now: () => at(60) })

      // Assert: The independent edit went through.
      expect(server.uploads).toEqual(['current'])
    })

    it('describes a change behind a delayed one as delayed, not ready to retry', async () => {
      // Arrange: Guidance uses the real clock.
      vi.useFakeTimers({ toFake: ['Date'], now: at(30) })
      onTestFinished(() => { vi.useRealTimers() })
      await queue('charging_plans', 'UPDATE', current, start, { retry_count: 1, next_attempt_at: at(60) })
      await queue('charging_plans', 'INSERT', upcoming, at(10))
      const rows = await db.sync_outbox.toArray()

      // Act: Ask during the wait and after it.
      expect(await describeUploadRecovery(rows)).toEqual({ firstDelayUntil: +at(60) })
      const duringWait = await describePendingSync(rows)
      vi.setSystemTime(at(60))
      expect(await describeUploadRecovery(rows)).toEqual({ retry: true })
      const afterWait = await describePendingSync(rows)

      // Assert: Guidance agrees with what a sync pass would do.
      expect(duringWait).toEqual({ kind: 'delayed' })
      expect(afterWait).toEqual({ kind: 'retry' })
    })
  })

  /** A pending session always protects the committed receipt, including during network waits. */
  describe('queued changes of another owner', () => {
    const now = new Date('2026-06-01T12:00:00.000Z')
    const older = utc('2026-05-30')
    const newer = utc('2026-05-31')
    const delayed = {
      retry_count: 1, last_error: 'offline', last_attempt_at: older, next_attempt_at: utc('2026-06-02'),
    }
    const rejected = { retry_count: 1, last_error: 'violates check constraint', last_attempt_at: older }
    const overlap = {
      ...rejected,
      last_error: 'Tariff validity overlaps with an existing active version for this provider and name',
    }
    const other = { user_id: 'other' }
    const foreignProvider = buildProvider({ id: 'foreign-provider', ...other })
    const foreignPlan = buildChargingPlan({ id: 'foreign-plan', provider_id: foreignProvider.id, ...other })
    const foreignSelection = buildProviderPlanSelection({
      id: 'foreign-selection', provider_id: foreignProvider.id, tariff_plan_id: foreignPlan.id, ...other,
    })
    const withoutOwner = buildProvider({ id: 'ownerless-provider', user_id: undefined })
    const ownPlan = buildChargingPlan({ id: 'own-plan', provider_id: 'shared-provider' })

    /** Accepts only rows of the signed-in owner, as row-level security does. */
    function mockServer(signedInOwner: string) {
      const attempts: string[] = []
      vi.mocked(supabase.from).mockImplementation(() => ({
        upsert: async (row: { id: string; user_id: string }) => {
          attempts.push(row.id)
          return row.user_id === signedInOwner
            ? { error: null }
            : { error: { code: '42501', message: 'new row violates row-level security policy' } }
        },
      }) as unknown as ReturnType<typeof supabase.from>)
      return attempts
    }

    it.each<[string, SyncOutbox['table_name'], SyncOutbox['payload']]>([
      ['provider', 'providers', foreignProvider],
      ['tariff', 'charging_plans', foreignPlan],
      ['tariff selection', 'provider_plan_selections', foreignSelection],
      ['provider without a recorded owner', 'providers', withoutOwner],
    ])('uploads an owned change past an older foreign %s', async (_, table, payload) => {
      // Arrange
      await db.sync_outbox.add({ table_name: table, action: 'INSERT', payload, timestamp: older })
      const foreign = await db.sync_outbox.toArray()
      await db.sync_outbox.add({ table_name: 'charging_plans', action: 'UPDATE', payload: ownPlan, timestamp: newer })
      const attempts = mockServer('user-1')

      // Act
      await processOutbox({ now: () => now })

      // Assert: The foreign row was neither sent nor given a retry.
      expect(attempts).toEqual([ownPlan.id])
      expect(await db.sync_outbox.toArray()).toStrictEqual(foreign)
    })

    it('keeps the queue of another owner intact until that owner signs in again', async () => {
      // Arrange
      await db.sync_outbox.bulkAdd([
        { table_name: 'providers', action: 'INSERT', payload: foreignProvider, timestamp: older },
        { table_name: 'charging_plans', action: 'INSERT', payload: foreignPlan, timestamp: older },
        { table_name: 'provider_plan_selections', action: 'INSERT', payload: foreignSelection, timestamp: older },
      ])
      const foreign = await db.sync_outbox.toArray()
      await db.sync_outbox.add({ table_name: 'charging_plans', action: 'UPDATE', payload: ownPlan, timestamp: newer })

      // Act: One pass for the signed-in owner.
      const ownAttempts = mockServer('user-1')
      await processOutbox({ now: () => now })

      // Assert
      expect(ownAttempts).toEqual([ownPlan.id])
      expect(await db.sync_outbox.toArray()).toStrictEqual(foreign)

      // Act: The other owner signs in again.
      const foreignAttempts = mockServer('other')
      await processOutbox({ userId: 'other', now: () => now })

      // Assert: No earlier refusal delays their uploads.
      expect(foreignAttempts).toEqual([foreignProvider.id, foreignPlan.id, foreignSelection.id])
      expect(await db.sync_outbox.count()).toBe(0)
    })

    // Shared IDs isolate the ordering rules, which key on record IDs and not on owners.
    it.each<[string, Omit<SyncOutbox, 'timestamp'>]>([
      ['a delayed provider with the ID the owned tariff refers to', {
        table_name: 'providers', action: 'INSERT', payload: { ...foreignProvider, id: ownPlan.provider_id }, ...delayed,
      }],
      ['a delayed tariff change of the same provider ID', {
        table_name: 'charging_plans', action: 'UPDATE',
        payload: { ...foreignPlan, provider_id: ownPlan.provider_id }, ...delayed,
      }],
      ['a rejected tariff that would end the pass', {
        table_name: 'charging_plans', action: 'UPDATE', payload: foreignPlan, ...rejected,
      }],
      ['an overlap rejection an owned correction would replace', {
        table_name: 'charging_plans', action: 'INSERT', payload: { ...foreignPlan, id: ownPlan.id }, ...overlap,
      }],
    ])('ignores %s when ordering owned changes', async (_, entry) => {
      // Arrange
      await db.sync_outbox.add({ ...entry, timestamp: older })
      const foreign = await db.sync_outbox.toArray()
      await db.sync_outbox.add({ table_name: 'charging_plans', action: 'UPDATE', payload: ownPlan, timestamp: newer })
      const attempts = mockServer('user-1')

      // Act
      await processOutbox({ now: () => now })

      // Assert
      expect(attempts).toEqual([ownPlan.id])
      expect(await db.sync_outbox.toArray()).toStrictEqual(foreign)
    })
  })

  describe('pending session receipts', () => {
    const now = utc('2026-06-01')
    const delayed = {
      retry_count: 2, last_error: 'offline', last_attempt_at: utc('2026-05-31'),
      next_attempt_at: utc('2026-06-02'),
    }
    const missing = { status: 'failed', failureKind: 'missing_local_session' }

    function mockSessions(rows: ChargingSession[] = []) {
      const select = vi.fn(async () => ({ data: rows, error: null }))
      const upsert = vi.fn<(payload: ChargingSession) => Promise<{ error: { message: string } | null }>>()
        .mockResolvedValue({ error: null })
      vi.mocked(supabase.from).mockImplementation((table: string) => (
        table === 'charging_sessions'
          ? { select, upsert }
          : { select: async () => ({ data: [], error: null }) }
      ) as unknown as ReturnType<typeof supabase.from>)
      return { select, upsert }
    }

    it('holds Q2 behind a retry-delayed Q1 and drains both in order on the next eligible pass', async () => {
      // Arrange: A failed full update enters real backoff before the second offline edit.
      const seed = buildAdHocChargingSession({ notes: 'seed' })
      await db.sessions.put(seed)
      const { upsert } = mockSessions()
      const remote = new Map<string, ChargingSession>([[seed.id, seed]])
      const accepted: string[] = []
      const queuedAtSend: SyncOutbox[][] = []
      upsert.mockResolvedValueOnce({ error: { message: 'offline' } }).mockImplementation(async row => {
        accepted.push(row.notes!)
        remote.set(row.id, structuredClone(row))
        if (row.id === seed.id) queuedAtSend.push(await db.sync_outbox.toArray())
        return { error: null }
      })
      await saveSession({ session: { ...seed, notes: 'Q1' }, mode: 'edit' })
      await processOutbox({ now: () => now })
      const retryAt = new Date(now.getTime() + 60_000)
      const [q1] = await db.sync_outbox.toArray()
      expect(q1).toMatchObject({
        action: 'UPDATE', retry_count: 1, last_attempt_at: now, next_attempt_at: retryAt, last_error: 'offline',
      })
      await saveSession({ session: { ...seed, notes: 'Q2', odometer_km: 28000 }, mode: 'edit' })
      const [, q2] = await db.sync_outbox.toArray()
      expect(q2).toMatchObject({ action: 'UPDATE', retry_count: 0, next_attempt_at: undefined })
      await saveSession({ session: buildAdHocChargingSession({ id: 'independent', notes: 'independent' }), mode: 'new' })

      // Act: Capture both passes before asserting so an out-of-order retry is observable.
      await processOutbox({ now: () => new Date(retryAt.getTime() - 1) })
      const waiting = await db.sync_outbox.toArray()
      const beforeRetry = remote.get(seed.id)
      const acceptedBeforeRetry = [...accepted]
      await processOutbox({ now: () => retryAt })

      // Assert: Only independent work progressed during backoff. Each exact attempt
      // was still queued at send, and only Q2 was left when its turn arrived.
      expect({
        acceptedBeforeRetry, beforeRetry: beforeRetry?.notes, accepted,
        finalNote: remote.get(seed.id)?.notes, finalKm: remote.get(seed.id)?.odometer_km,
      }).toEqual({
        acceptedBeforeRetry: ['independent'], beforeRetry: 'seed', accepted: ['independent', 'Q1', 'Q2'],
        finalNote: 'Q2', finalKm: 28000,
      })
      expect(waiting).toStrictEqual([q1, q2])
      expect(queuedAtSend).toStrictEqual([[q1, q2], [q2]])
      expect(await db.sync_outbox.count()).toBe(0)
      expect(await db.sessions.get(seed.id)).toStrictEqual(q2.payload)
      expect(withoutNulls(remote.get(seed.id)!)).toEqual(withoutNulls({ ...q2.payload, pricing_context: undefined }))
    })

    it('holds Q2 and a delete behind a selection-blocked Q1 even when only Q1 needs the selection', async () => {
      // Arrange: Tied queue timestamps put the parent after its child. Q2 drops the selection.
      const selection = buildProviderPlanSelection()
      const first = buildChargingSession({ plan_selection_id: selection.id, notes: 'Q1' })
      const second = buildChargingSession({ plan_selection_id: null, notes: 'Q2' })
      const tombstone = { ...second, deleted_at: now }
      const independent = buildAdHocChargingSession({ id: 'independent' })
      await queueWithLocalSessions([
        { table_name: 'sessions', action: 'INSERT', payload: first, timestamp: now },
        { table_name: 'sessions', action: 'UPDATE', payload: second, timestamp: now },
        { table_name: 'sessions', action: 'DELETE', payload: tombstone, timestamp: now },
        { table_name: 'provider_plan_selections', action: 'INSERT', payload: selection, timestamp: now, ...delayed },
        { table_name: 'sessions', action: 'INSERT', payload: independent, timestamp: now },
      ])
      const [q1, q2, deletion, parent] = await db.sync_outbox.toArray()
      const uploads: string[] = []
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        upsert: async (row: { id: string, notes?: string, deleted_at?: Date }) => {
          uploads.push(`${table}:${row.deleted_at ? 'delete' : row.notes ?? row.id}`)
          return { error: null }
        },
      }) as unknown as ReturnType<typeof supabase.from>)

      // Act: Only the independent insert can run until the parent becomes eligible.
      await processOutbox({ now: () => now })
      expect(uploads).toEqual(['charging_sessions:independent'])
      expect(await db.sync_outbox.toArray()).toStrictEqual([q1, q2, deletion, parent])
      await processOutbox({ now: () => delayed.next_attempt_at })

      // Assert: The worklist revisits all three children in queue-ID order in this pass.
      expect(uploads).toEqual([
        'charging_sessions:independent', `provider_plan_selections:${selection.id}`,
        'charging_sessions:Q1', 'charging_sessions:Q2', 'charging_sessions:delete',
      ])
      expect(await db.sync_outbox.count()).toBe(0)
      expect(await db.sessions.get(first.id)).toStrictEqual(tombstone)
    })

    it.each(['before send', 'success', 'failure', 'removal'])(
      'holds Q2 when Q1 no longer matches the exact attempt (%s)', async (change) => {
        // Arrange: Change the older attempt before send or while its reply is outstanding.
        const first = buildAdHocChargingSession({ notes: 'Q1' })
        const second = { ...first, notes: 'Q2' }
        const independent = buildAdHocChargingSession({ id: 'independent' })
        await queueWithLocalSessions([
          { table_name: 'sessions', action: 'INSERT', payload: independent, timestamp: now },
          { table_name: 'sessions', action: 'UPDATE', payload: first, timestamp: now },
          { table_name: 'sessions', action: 'UPDATE', payload: second, timestamp: now },
        ])
        const [, q1, q2] = await db.sync_outbox.toArray()
        const replacement = { ...q1, payload: { ...first, notes: 'replacement' } }
        const { upsert } = mockSessions()
        upsert.mockImplementation(async row => {
          if (row.id === independent.id && change === 'before send') await db.sync_outbox.put(replacement)
          if (row.notes === 'Q1') {
            if (change === 'removal') await db.sync_outbox.delete(q1.id!)
            else await db.sync_outbox.put(replacement)
          }
          return { error: row.notes === 'Q1' && change === 'failure' ? { message: 'offline' } : null }
        })

        // Act: No stale success or failure can release Q2 from this pass's snapshot.
        await processOutbox()

        // Assert: A later pass rebuilds the order from the remaining durable entries.
        expect(upsert.mock.calls.map(([row]) => row.id)).toEqual(
          change === 'before send' ? [independent.id] : [independent.id, first.id],
        )
        expect(await db.sync_outbox.toArray()).toStrictEqual(change === 'removal' ? [q2] : [replacement, q2])
        upsert.mockClear()
        await processOutbox()
        expect(upsert.mock.calls.map(([row]) => row.notes)).toEqual(
          change === 'removal' ? ['Q2'] : ['replacement', 'Q2'],
        )
        expect(await db.sync_outbox.count()).toBe(0)
      },
    )

    it.each(['Q1', 'Q2'])('keeps a terminal %s as a pass boundary even behind a delay', async terminal => {
      // Arrange: A terminal session stops all later work, even if its predecessor must wait.
      const first = buildAdHocChargingSession({ notes: 'Q1' })
      const second = { ...first, notes: 'Q2' }
      const failure = { retry_count: 1, last_attempt_at: now, last_error: 'terminal' }
      await queueWithLocalSessions([
        { table_name: 'sessions', action: 'UPDATE', payload: first, timestamp: now,
          ...(terminal === 'Q1' ? failure : delayed) },
        { table_name: 'sessions', action: 'UPDATE', payload: second, timestamp: now,
          ...(terminal === 'Q2' ? failure : {}) },
        { table_name: 'providers', action: 'INSERT', payload: buildProvider(), timestamp: now },
      ])
      const queue = await db.sync_outbox.toArray()
      const { upsert } = mockSessions([first])

      // Act: Retry and a fresh pull cannot bypass the persisted terminal entry.
      await initialSync()
      vi.mocked(supabase.from).mockClear()
      await processOutbox({ now: () => now })
      await processOutbox({ now: () => now })

      // Assert: Neither session nor provider work crossed the boundary.
      expect(supabase.from).not.toHaveBeenCalled()
      expect(upsert).not.toHaveBeenCalled()
      expect(await db.sync_outbox.toArray()).toStrictEqual(queue)
      expect(await db.sessions.get(first.id)).toStrictEqual(second)
    })

    it('keeps a save committed during fetch, then acknowledges only Q1 after a second save during upload', async () => {
      // Arrange: Start the pull before either local correction exists.
      const seed = buildAdHocChargingSession({ notes: 'old' })
      await db.sessions.put(seed)
      const { select, upsert } = mockSessions()
      let finishPull!: () => void
      select.mockImplementationOnce(() => new Promise(resolve => {
        finishPull = () => resolve({ data: [seed], error: null })
      }))
      const pull = initialSync()
      await vi.waitFor(() => expect(select).toHaveBeenCalledOnce())

      // Act: Local writes can commit while both network operations are pending.
      try {
        await saveSession({ session: { ...seed, notes: 'first' }, mode: 'edit' })
      } finally {
        finishPull()
        await pull
      }
      const [q1] = await db.sync_outbox.toArray()
      expect(await db.sessions.get(seed.id)).toStrictEqual(q1.payload)
      let finishUpload!: () => void
      upsert.mockImplementationOnce(() => new Promise(resolve => {
        finishUpload = () => resolve({ error: null })
      }))
      const replay = processOutbox()
      await vi.waitFor(() => expect(upsert).toHaveBeenCalledOnce())
      try {
        await saveSession({ session: { ...seed, notes: 'second', odometer_km: 28000 }, mode: 'edit' })
      } finally {
        finishUpload()
        await replay
      }

      // Assert: Uploading the earlier payload must never write it back over Q2.
      expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ notes: 'first' }))
      const latest = await db.sessions.get(seed.id)
      expect(latest).toMatchObject({ notes: 'second', odometer_km: 28000, total_cost: 590 })
      const remaining = await db.sync_outbox.toArray()
      expect(remaining).toHaveLength(1)
      expect(remaining[0].id).not.toBe(q1.id)
      expect(remaining[0].payload).toStrictEqual(latest)
    })

    it('protects delayed inserts, dependency-blocked updates and terminal work while independent rows progress', async () => {
      // Arrange: No protected row is eligible, and its payload can differ from the latest receipt.
      const insert = buildAdHocChargingSession({ id: 'insert', notes: 'local' })
      const blocked = buildChargingSession({ id: 'blocked', notes: 'local', price_snapshot: { label: 'Historic', kWhPrice: 79 } })
      const terminal = buildChargingSession({ id: 'terminal', notes: 'local' })
      const independent = buildAdHocChargingSession({ id: 'ready' })
      const protectedRows = [insert, blocked, terminal]
      await db.sessions.bulkPut(protectedRows)
      await db.sync_outbox.bulkAdd([
        { table_name: 'sessions', action: 'INSERT', payload: insert, timestamp: now, ...delayed },
        { table_name: 'providers', action: 'INSERT', payload: buildProvider(), timestamp: now, ...delayed },
        { table_name: 'sessions', action: 'UPDATE', payload: { ...blocked, notes: 'older' }, timestamp: now },
        { table_name: 'sessions', action: 'UPDATE', payload: terminal, timestamp: utc('2026-06-03'),
          retry_count: 1, last_attempt_at: now, last_error: 'terminal' },
      ])
      const evidence = await db.sync_outbox.toArray()
      await db.sessions.put(independent)
      await db.sync_outbox.add({ table_name: 'sessions', action: 'INSERT', payload: independent, timestamp: now })
      const { upsert } = mockSessions([
        ...protectedRows.map(row => ({ ...row, notes: 'stale', total_cost: 1 })),
        buildAdHocChargingSession({ id: 'fresh' }),
      ])

      // Act: Hydrate the independent remote row and replay the eligible local insert.
      const queue = await db.sync_outbox.toArray()
      expect((await initialSync()).sessions.status).toBe('ready')
      expect(await db.sync_outbox.toArray()).toStrictEqual(queue)
      await processOutbox({ now: () => now })

      // Assert: Existing terminal boundaries and all retry evidence are retained.
      expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'ready' }))
      expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
      expect(await db.sessions.get('fresh')).toMatchObject({ total_cost: 590 })
      expect(await db.sessions.bulkGet(protectedRows.map(row => row.id))).toStrictEqual(protectedRows)
    })

    it('keeps a queued tombstone hidden and sends its exact deletion time', async () => {
      // Arrange: A stale active receipt arrives before the pending soft delete is acknowledged.
      const active = buildAdHocChargingSession()
      const tombstone = { ...active, deleted_at: now, updated_at: now }
      await db.sessions.put(tombstone)
      await db.sync_outbox.add({ table_name: 'sessions', action: 'DELETE', payload: tombstone, timestamp: now })
      const { upsert } = mockSessions([active])

      // Act: Read through the same active-history query as the application.
      await initialSync()
      expect(await getSessions(active.user_id)).toEqual([])
      await processOutbox()

      // Assert: An acknowledged soft delete remains hidden locally.
      expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: active.id, deleted_at: now }))
      expect(await db.sessions.get(active.id)).toStrictEqual(tombstone)
      expect(await getSessions(active.user_id)).toEqual([])
      expect(await db.sync_outbox.count()).toBe(0)
    })

    it('isolates session owners and table names even when record IDs collide', async () => {
      // Arrange: Foreign queue entries and other tables must not protect an owned download.
      const foreign = buildAdHocChargingSession({ id: 'collision', user_id: 'other' })
      const owned = buildAdHocChargingSession({ id: 'eligible' })
      await db.sessions.put(foreign)
      await db.sync_outbox.bulkAdd([
        { table_name: 'sessions', action: 'UPDATE', payload: { ...owned, user_id: 'other' }, timestamp: now },
        { table_name: 'providers', action: 'INSERT', payload: buildProvider({ id: owned.id }), timestamp: now, ...delayed },
        { table_name: 'sessions', action: 'UPDATE', payload: foreign, timestamp: now },
      ])
      const evidence = await db.sync_outbox.toArray()
      const { upsert } = mockSessions([
        owned, { ...owned, id: foreign.id }, { ...foreign, id: 'foreign-download' },
      ])

      // Act: The local primary key is just the id, regardless of account.
      await initialSync()
      await processOutbox({ now: () => now })

      // Assert: Only the independent owned session was applied.
      expect(await db.sessions.get(owned.id)).toMatchObject(owned)
      expect(await db.sessions.get(foreign.id)).toStrictEqual(foreign)
      expect(await db.sessions.get('foreign-download')).toBeUndefined()
      expect(upsert).not.toHaveBeenCalled()
      expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)

      // Neither the foreign session nor the delayed provider is a predecessor of this update.
      await saveSession({ session: { ...owned, notes: 'owned edit' }, mode: 'edit' })
      await processOutbox({ now: () => now })
      expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: owned.id, notes: 'owned edit' }))
      expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
    })

    it.each(['matching', 'empty', 'foreign local row'] as const)(
      'detects a missing owned receipt (%s) and preserves evidence through replay',
      async (scenario) => {
        // Arrange: The missing update must not be reconstructed from either copy.
        const lost = buildAdHocChargingSession({ notes: 'private correction' })
        const existing = scenario === 'foreign local row' ? { ...lost, user_id: 'other' } : undefined
        if (existing) await db.sessions.put(existing)
        await db.sync_outbox.add({
          table_name: 'sessions', action: 'UPDATE', payload: lost, timestamp: now,
          ...delayed, next_attempt_at: now,
        })
        const evidence = await db.sync_outbox.toArray()
        await saveSession({ session: buildAdHocChargingSession({ id: 'independent' }), mode: 'new' })
        const { upsert } = mockSessions(scenario === 'empty' ? [] : [
          { ...lost, notes: 'stale' }, buildAdHocChargingSession({ id: 'fresh' }),
        ])
        const onMissingSession = vi.fn()

        // Act: Replay still runs after a failed hydration.
        const result = await initialSync()
        await processOutbox({ now: () => now, onMissingSession })

        // Assert: The signal contains no receipt details and unrelated work still succeeds.
        expect(result.sessions).toStrictEqual(missing)
        expect(onMissingSession).toHaveBeenCalledExactlyOnceWith()
        expect(await db.sessions.get(lost.id)).toStrictEqual(existing)
        if (scenario !== 'empty') expect(await db.sessions.get('fresh')).toBeDefined()
        expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'independent' }))
        expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
      },
    )

    it('checks current ownership even if no owned session was initially eligible for inspection', async () => {
      // Arrange: An in-place change makes a previously foreign entry relevant to this owner.
      const receipt = buildAdHocChargingSession()
      const id = await db.sync_outbox.add({
        table_name: 'sessions', action: 'UPDATE', payload: { ...receipt, user_id: 'other' }, timestamp: now,
      })
      await db.sync_outbox.add({ table_name: 'providers', action: 'INSERT', payload: buildProvider(), timestamp: now })
      const onMissingSession = vi.fn()
      const upsert = vi.fn(async () => {
        await db.sync_outbox.update(id, { payload: receipt })
        return { error: null }
      })
      vi.mocked(supabase.from).mockReturnValue({ upsert } as unknown as ReturnType<typeof supabase.from>)

      // Act: Only the independent provider was in the original worklist.
      await processOutbox({ onMissingSession })

      // Assert: Report the current missing receipt without sending its replacement.
      expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'provider-default' }))
      expect((await db.sync_outbox.get(id))?.payload).toStrictEqual(receipt)
      expect(onMissingSession).toHaveBeenCalledExactlyOnceWith()
    })

    it('reports a receipt lost during upload before waiting for another response', async () => {
      // Arrange: The next independent upload may remain outstanding indefinitely.
      const first = buildAdHocChargingSession({ id: 'first' })
      await saveSession({ session: first, mode: 'new' })
      await saveSession({ session: buildAdHocChargingSession({ id: 'second' }), mode: 'new' })
      const onMissingSession = vi.fn()
      const { upsert } = mockSessions()
      let reportedAtSecondRequest = false
      upsert.mockImplementationOnce(async () => {
        await db.sessions.delete(first.id)
        return { error: null }
      }).mockImplementationOnce(async () => {
        reportedAtSecondRequest = onMissingSession.mock.calls.length === 1
        return { error: null }
      })

      // Act: The first acknowledgement cannot consume its evidence.
      await processOutbox({ onMissingSession })

      // Assert: The signal is immediate and does not prevent independent progress.
      expect(reportedAtSecondRequest).toBe(true)
      expect(onMissingSession).toHaveBeenCalledExactlyOnceWith()
      expect((await db.sync_outbox.toArray()).map(entry => entry.payload.id)).toEqual([first.id])
    })

    it('checks a replacement for a missing receipt without applying the stale reply', async () => {
      // Arrange: An in-place queue update does not trigger a new outbox-create pass.
      const receipt = buildAdHocChargingSession()
      await saveSession({ session: receipt, mode: 'new' })
      const [entry] = await db.sync_outbox.toArray()
      const replacement = { ...entry, payload: { ...receipt, notes: 'new correction' } }
      const { upsert } = mockSessions()
      upsert.mockImplementationOnce(async () => {
        await db.sync_outbox.put(replacement)
        await db.sessions.delete(receipt.id)
        return { error: null }
      })
      const onMissingSession = vi.fn()

      // Act: The old request returns after the new receipt has gone missing.
      await processOutbox({ onMissingSession })

      // Assert: Recovery follows current evidence independently of the stale result.
      expect(await db.sync_outbox.toArray()).toStrictEqual([replacement])
      expect(onMissingSession).toHaveBeenCalledExactlyOnceWith()
    })

    it('signals a missing receipt even when an older terminal item stops replay', async () => {
      // Arrange: An earlier generic terminal failure must keep its ordering boundary.
      const terminal = buildChargingSession({ id: 'terminal' })
      await db.sessions.put(terminal)
      await db.sync_outbox.bulkAdd([
        { table_name: 'sessions', action: 'UPDATE', payload: terminal, timestamp: now,
          retry_count: 1, last_attempt_at: now, last_error: 'terminal' },
        { table_name: 'sessions', action: 'UPDATE', payload: buildAdHocChargingSession(), timestamp: now },
      ])
      const evidence = await db.sync_outbox.toArray()
      const { upsert } = mockSessions()
      const onMissingSession = vi.fn()

      // Act: A replay-only pass has no successful pull to discover the missing receipt.
      await processOutbox({ onMissingSession })

      // Assert: Detect all recovery needs without uploading past the terminal entry.
      expect(onMissingSession).toHaveBeenCalledExactlyOnceWith()
      expect(upsert).not.toHaveBeenCalled()
      expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
    })

    it('detects even a delayed missing receipt on an empty pull', async () => {
      // Arrange: Eligibility checks must not hide a missing receipt.
      await db.sync_outbox.add({
        table_name: 'sessions', action: 'INSERT', payload: buildChargingSession(), timestamp: now, ...delayed,
      })
      const evidence = await db.sync_outbox.toArray()
      mockSessions()

      // Act: No remote ID can lead the lookup.
      const result = await initialSync()

      // Assert: The queue remains the only evidence.
      expect(result.sessions).toStrictEqual(missing)
      expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
      expect(await db.sessions.count()).toBe(0)
    })

    it.each(['removed', 'replaced by another owner', 'removed before a failed response'])(
      'keeps the exact attempt when the receipt is %s during upload',
      async (scenario) => {
        // Arrange: The transport settles after another local writer commits.
        const receipt = buildAdHocChargingSession()
        await saveSession({ session: receipt, mode: 'new' })
        const evidence = await db.sync_outbox.toArray()
        const onMissingSession = vi.fn()
        const { upsert } = mockSessions()
        upsert.mockImplementationOnce(async () => {
          if (scenario === 'replaced by another owner') {
            await db.sessions.put({ ...receipt, user_id: 'other' })
          } else {
            await db.sessions.delete(receipt.id)
          }
          return { error: scenario.includes('failed') ? { message: 'offline' } : null }
        })

        // Act: Apply the reply only if both the attempt and ownership still match.
        await processOutbox({ onMissingSession })

        // Assert: Do not acknowledge, rewrite retry metadata or recreate a missing receipt.
        expect(upsert).toHaveBeenCalledOnce()
        expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
        expect(onMissingSession).toHaveBeenCalledExactlyOnceWith()
        expect((await db.sessions.get(receipt.id))?.user_id)
          .toBe(scenario === 'replaced by another owner' ? 'other' : undefined)
      },
    )

    it('skips an attempt replaced before its turn to upload', async () => {
      // Arrange: A previous remote wait allows an outbox replacement before send.
      const first = buildAdHocChargingSession({ id: 'first' })
      const second = buildAdHocChargingSession({ id: 'second' })
      await saveSession({ session: first, mode: 'new' })
      await saveSession({ session: second, mode: 'new' })
      const [, later] = await db.sync_outbox.toArray()
      const replacement = { ...later, payload: { ...second, notes: 'changed before send' } }
      const { upsert } = mockSessions()
      upsert.mockImplementationOnce(async () => {
        await db.sync_outbox.put(replacement)
        return { error: null }
      })

      // Act: The worklist is now older than the durable attempt.
      await processOutbox()

      // Assert: A stale request must not leave the device.
      expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: first.id }))
      expect(await db.sync_outbox.toArray()).toStrictEqual([replacement])
    })

    it.each(['table', 'action', 'timestamp', 'nested pricing', 'owner', 'removed', 'requeued', 'failed reply'])(
      'ignores a stale session result after the attempt changes (%s)',
      async (change) => {
        // Arrange: Change one component of the immutable attempt during transport.
        const receipt = buildAdHocChargingSession()
        await saveSession({ session: receipt, mode: 'new' })
        const [entry] = await db.sync_outbox.toArray()
        const { upsert } = mockSessions()
        const onMissingSession = vi.fn()
        let replacement: SyncOutbox[] = []
        upsert.mockImplementationOnce(async () => {
          const id = entry.id!
          switch (change) {
            case 'table': await db.sync_outbox.update(id, { table_name: 'providers' }); break
            case 'action': await db.sync_outbox.update(id, { action: 'DELETE' }); break
            case 'timestamp': await db.sync_outbox.update(id, { timestamp: new Date(entry.timestamp.getTime() + 1) }); break
            case 'owner': await db.sync_outbox.update(id, { payload: { ...receipt, user_id: 'other' } }); break
            case 'removed': await db.sync_outbox.delete(id); break
            case 'requeued': await db.sync_outbox.delete(id); await db.sync_outbox.add({ ...entry, id: undefined }); break
            default: await db.sync_outbox.update(id, { payload: { ...receipt, ad_hoc_pricing: { pricePerKwh: 61 } } })
          }
          replacement = await db.sync_outbox.toArray()
          return { error: change === 'failed reply' ? { message: 'offline' } : null }
        })

        // Act: Success and failure replies use the same exact-attempt guard.
        await processOutbox({ onMissingSession })

        // Assert: Stale results cannot remove or annotate replacement work.
        expect(upsert).toHaveBeenCalledOnce()
        expect(await db.sync_outbox.toArray()).toStrictEqual(replacement)
        expect(onMissingSession).not.toHaveBeenCalled()
      },
    )


    it('acknowledges a canonically equal attempt in the same transaction as the local ownership check', async () => {
      // Arrange: Reordering object keys is not a new edit.
      const receipt = buildAdHocChargingSession()
      await saveSession({ session: receipt, mode: 'new' })
      const [entry] = await db.sync_outbox.toArray()
      const { upsert } = mockSessions()
      let duringUpload: Transaction | null = null
      upsert.mockImplementationOnce(async () => {
        duringUpload = Dexie.currentTransaction
        await db.sync_outbox.update(entry.id!, {
          payload: { ...receipt, ad_hoc_pricing: { pricePerKwh: 59, cpoName: 'TEAG' } },
        })
        return { error: null }
      })
      const reads: Array<Transaction | null> = []
      const deletes: Transaction[] = []
      const observeRead = (row: ChargingSession) => {
        reads.push(Dexie.currentTransaction)
        return row
      }
      const observeDelete = (_key: unknown, _value: SyncOutbox, transaction: Transaction) => {
        deletes.push(transaction)
      }
      db.sessions.hook('reading', observeRead)
      db.sync_outbox.hook('deleting', observeDelete)

      // Act: Capture the transaction actually used for acknowledgement.
      try {
        await processOutbox()
      } finally {
        db.sessions.hook('reading').unsubscribe(observeRead)
        db.sync_outbox.hook('deleting').unsubscribe(observeDelete)
      }

      // Assert: Receipt presence cannot change between the ownership read and deletion.
      expect(duringUpload).toBeNull()
      expect(deletes).toHaveLength(1)
      expect(reads).toContain(deletes[0])
      expect(await db.sync_outbox.count()).toBe(0)
    })

    it('rolls back an acknowledgement cancelled during the queue deletion', async () => {
      // Arrange: Disposal can land after the transport has already returned.
      await saveSession({ session: buildAdHocChargingSession(), mode: 'new' })
      const evidence = await db.sync_outbox.toArray()
      mockSessions()
      const controller = new AbortController()
      const abort = () => { controller.abort() }
      db.sync_outbox.hook('deleting', abort)

      // Act: Cancel inside the acknowledgement transaction.
      try {
        await processOutbox({ signal: controller.signal })
      } finally {
        db.sync_outbox.hook('deleting').unsubscribe(abort)
      }

      // Assert: Nothing was silently consumed.
      expect(controller.signal.aborted).toBe(true)
      expect(await db.sync_outbox.toArray()).toStrictEqual(evidence)
    })

    it('reads pending work and writes eligible sessions in the same short transaction', async () => {
      // Arrange: An ineligible row still participates in the application decision.
      const local = buildAdHocChargingSession({ id: 'queued' })
      await saveSession({ session: local, mode: 'new' })
      const { select } = mockSessions()
      let fetchTransaction: Transaction | null = null
      select.mockImplementationOnce(async () => {
        fetchTransaction = Dexie.currentTransaction
        return { data: [buildAdHocChargingSession({ id: 'eligible' })], error: null }
      })
      const reads: Array<Transaction | null> = []
      const writes: Transaction[] = []
      const observeRead = (entry: SyncOutbox) => {
        reads.push(Dexie.currentTransaction)
        return entry
      }
      const observeWrite = (_key: unknown, _value: ChargingSession, transaction: Transaction) => {
        writes.push(transaction)
      }
      db.sync_outbox.hook('reading', observeRead)
      db.sessions.hook('creating', observeWrite)

      // Act: Inspect real Dexie requests without replacing the transaction implementation.
      try {
        expect((await initialSync()).sessions.status).toBe('ready')
      } finally {
        db.sync_outbox.hook('reading').unsubscribe(observeRead)
        db.sessions.hook('creating').unsubscribe(observeWrite)
      }

      // Assert: There is no gap between the protection check and local application.
      expect(fetchTransaction).toBeNull()
      expect(writes).toHaveLength(1)
      expect(reads).toContain(writes[0])
      expect(writes[0].mode).toBe('readwrite')
      expect([...writes[0].storeNames].sort()).toEqual(['sessions', 'sync_outbox'])
    })

    it('rolls back a session application aborted after its writes have started', async () => {
      // Arrange: Abort from the first IndexedDB write, past the network abort check.
      const controller = new AbortController()
      mockSessions([buildChargingSession(), buildAdHocChargingSession()])
      const abort = () => { controller.abort() }
      db.sessions.hook('creating', abort)

      // Act: Both rows must share the same abortable application transaction.
      try {
        const result = await initialSync({ signal: controller.signal })
        expect(controller.signal.aborted).toBe(true)
        expect(result.sessions).toEqual({ status: 'aborted' })
      } finally {
        db.sessions.hook('creating').unsubscribe(abort)
      }

      // Assert: Neither write can survive disposal.
      expect(await db.sessions.count()).toBe(0)
    })
  })

  describe('optional tariff fields', () => {
    const clubWrapper = { $ev_analytics: 'affiliation-text', version: 1, text: 'Club' }

    const captureUploads = (error: { code: string; message: string } | null = null) => {
      const upsert = vi.fn(() => Promise.resolve({ error }))
      vi.mocked(supabase.from).mockReturnValue({ upsert } as unknown as ReturnType<typeof supabase.from>)
      return upsert
    }

    const queuePlan = (plan: ChargingPlan, overrides: Partial<SyncOutbox> = {}) => db.sync_outbox.add({
      table_name: 'charging_plans', action: 'UPDATE', payload: plan, timestamp: new Date(), ...overrides,
    })

    const rejected = (constraint: string): Partial<SyncOutbox> => ({
      retry_count: 1,
      last_attempt_at: new Date(),
      next_attempt_at: undefined,
      last_error: `Validation failed for charging_plans: new row for relation "charging_plans" violates check constraint "${constraint}"`,
    })

    it.each([
      'ac_price_per_kwh', 'dc_price_per_kwh', 'roaming_ac_price_per_kwh', 'roaming_dc_price_per_kwh',
      'affiliation', 'notes',
    ] as const)('sends null for a cleared %s', async (field) => {
      // Arrange: Queue an edit that emptied one optional field.
      const upsert = captureUploads()
      await queuePlan(buildChargingPlan({ affiliation: 'Club', notes: 'Note', [field]: undefined }))

      // Act: Upload it.
      await processOutbox()

      // Assert: The server is told to empty the column.
      expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ [field]: null }))
    })

    it('keeps a free price as zero and never adds a deletion marker', async () => {
      // Arrange: Queue a tariff with a free price.
      const upsert = captureUploads()
      await queuePlan(buildChargingPlan({ ac_price_per_kwh: 0 }))

      // Act: Upload it.
      await processOutbox()

      // Assert: Zero stays zero, and a missing deletion date cannot revive a deleted row.
      expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ ac_price_per_kwh: 0, deleted_at: undefined }))
    })

    it.each([
      ['wraps typed text', 'Club', clubWrapper],
      ['passes a stored object through', { membership: 'mobility+' }, { membership: 'mobility+' }],
    ])('%s in the affiliation column', async (_, affiliation, sent) => {
      // Arrange: Queue a tariff with an affiliation.
      const upsert = captureUploads()
      await queuePlan(buildChargingPlan({ affiliation }))

      // Act: Upload it.
      await processOutbox()

      // Assert: The column only accepts objects.
      expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ affiliation: sent }))
    })

    it.each([
      ['unwraps typed text', clubWrapper, 'Club'],
      ['keeps another object', { membership: 'mobility+' }, { membership: 'mobility+' }],
      ['keeps a lookalike with extra keys', { ...clubWrapper, extra: true }, { ...clubWrapper, extra: true }],
    ])('%s when loading', async (_, stored, loaded) => {
      // Arrange: The server returns a tariff with an affiliation object.
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        select: vi.fn(() => Promise.resolve({
          data: table === 'charging_plans' ? [{ ...buildChargingPlan(), affiliation: stored }] : [],
          error: null,
        })),
      }) as unknown as ReturnType<typeof supabase.from>)

      // Act: Load remote data.
      await initialSync()

      // Assert: Only the exact text wrapper is turned back into text.
      expect((await db.charging_plans.get('plan-default'))?.affiliation).toEqual(loaded)
    })

    it('retries a tariff rejected for its affiliation text and releases what waited behind it', async () => {
      // Arrange: An earlier version rejected the text, which blocked the queue.
      const upsert = captureUploads()
      await queuePlan(buildChargingPlan({ affiliation: 'Club' }), rejected('charging_plans_affiliation_object_check'))
      await queuePlan(buildChargingPlan({ id: 'plan-later', provider_id: 'other' }))

      expect(await describeUploadRecovery(await db.sync_outbox.toArray())).toEqual({ retry: true })
      // Act: Replay after the fix.
      await processOutbox()

      // Assert: Both changes reach the server.
      expect(upsert).toHaveBeenCalledTimes(2)
      expect(await db.sync_outbox.count()).toBe(0)
    })

    it('leaves a tariff rejected for another constraint blocked', async () => {
      // Arrange: A price check rejected the change.
      const upsert = captureUploads()
      await queuePlan(buildChargingPlan({ affiliation: 'Club' }), rejected('charging_plans_price_non_negative_check'))

      // Act: Replay.
      await processOutbox()

      // Assert: Nothing is sent again.
      expect(upsert).not.toHaveBeenCalled()
    })
  })

  /** Pins the exact wire format: toEqual on parsed JSON fails on any added, missing or renamed key. */
  describe('remote wire format', () => {
    const stamp = new Date('2026-05-21T00:00:00.000Z')
    const at = stamp.toISOString()
    const base = { id: 'row-1', user_id: 'user-1', created_at: stamp, updated_at: stamp }
    const sent = { id: 'row-1', user_id: 'user-1', created_at: at, updated_at: at }
    const snapshot = { label: 'Ionity', kWhPrice: 0 }

    const provider = { ...base, name: 'Ionity' }
    const sentProvider = { ...sent, name: 'Ionity' }

    const plan = { ...base, provider_id: 'provider-1', name: 'Plan', valid_from: stamp, monthly_base_fee: 0, session_fee: 0 }
    const sentPlan = {
      ...sent, provider_id: 'provider-1', name: 'Plan', valid_from: at, monthly_base_fee: 0, session_fee: 0,
      ac_price_per_kwh: null, dc_price_per_kwh: null, roaming_ac_price_per_kwh: null,
      roaming_dc_price_per_kwh: null, affiliation: null, notes: null,
    }

    const selection = { ...base, provider_id: 'provider-1', tariff_plan_id: 'plan-1', valid_from: stamp, price_snapshot: snapshot }
    const sentSelection = { ...sent, provider_id: 'provider-1', tariff_plan_id: 'plan-1', valid_from: at, price_snapshot: snapshot }

    const session = {
      ...base, session_timestamp: stamp, provider_id: 'provider-1', provider_name_snapshot: 'Ionity',
      charging_type: 'DC', kwh_billed: 0, total_cost: 0, session_mode: 'plan', tariff_plan_id: 'plan-1',
      applied_session_fee: 0, pricing_context: 'roaming',
    }
    const sentSession = {
      ...sent, session_timestamp: at, provider_id: 'provider-1', provider_name_snapshot: 'Ionity',
      charging_type: 'DC', kwh_billed: 0, total_cost: 0, session_mode: 'plan', tariff_plan_id: 'plan-1',
      applied_session_fee: 0, charging_plan_name_snapshot: null, kwh_added: null, ad_hoc_pricing: null,
      plan_selection_id: null, odometer_km: null, start_soc_percentage: null, end_soc_percentage: null,
      notes: null, applied_price_per_kwh: null, applied_ac_price_per_kwh: null,
      applied_dc_price_per_kwh: null, applied_roaming_ac_price_per_kwh: null,
      applied_roaming_dc_price_per_kwh: null, applied_monthly_base_fee: null,
    }

    const adHocPricing = { pricePerKwh: null, cpoName: null }
    const adHoc = {
      ...base, session_timestamp: stamp, provider_id: null, provider_name_snapshot: 'Cariqa',
      charging_type: 'AC', kwh_billed: 1.5, total_cost: 100, session_mode: 'ad_hoc', tariff_plan_id: null,
      plan_selection_id: null, applied_session_fee: 0, pricing_context: 'ad_hoc', ad_hoc_pricing: adHocPricing,
      kwh_added: 0, odometer_km: 0, start_soc_percentage: 0, end_soc_percentage: 0, notes: '',
      price_snapshot: snapshot,
    }
    const sentAdHoc = {
      ...sentSession, provider_id: null, provider_name_snapshot: 'Cariqa', charging_type: 'AC',
      kwh_billed: 1.5, total_cost: 100, session_mode: 'ad_hoc', tariff_plan_id: null,
      ad_hoc_pricing: adHocPricing, kwh_added: 0, odometer_km: 0, start_soc_percentage: 0,
      end_soc_percentage: 0, notes: '', price_snapshot: snapshot,
    }

    const rows = [
      ['provider', 'providers', provider, sentProvider],
      ['tariff', 'charging_plans', plan, sentPlan],
      ['selection', 'provider_plan_selections', selection, sentSelection],
      ['plan session', 'sessions', session, sentSession],
      ['ad-hoc session', 'sessions', adHoc, sentAdHoc],
    ] as const

    describe.each(rows)('%s replay', (_, tableName, row, expected) => {
      it.each([
        ['INSERT', {}],
        ['UPDATE', {}],
        ['INSERT', { deleted_at: undefined }],
        ['UPDATE', { deleted_at: undefined }],
        ['INSERT', { deleted_at: null }],
        ['UPDATE', { deleted_at: null }],
        ['UPDATE', { deleted_at: new Date(NaN) }],
      ] as const)('keeps a remote deletion on an older %s (%#)', async (action, marker) => {
        // Arrange: An edit queued before another device deleted the row.
        const payload = { ...row, ...marker } as unknown as SyncOutbox['payload']
        await queueWithLocalSessions({ table_name: tableName, action, payload, timestamp: stamp })
        const remote = { id: row.id, deleted_at: '2026-05-22T00:00:00.000Z' }
        const upsert = vi.fn(async (upload: unknown) => {
          Object.assign(remote, JSON.parse(JSON.stringify(upload)))
          return { error: null }
        })
        vi.mocked(supabase.from).mockReturnValue({ upsert } as unknown as ReturnType<typeof supabase.from>)

        // Act
        await processOutbox()

        // Assert: Only columns in the serialized upsert replace server values.
        expect(remote).toEqual({ ...expected, deleted_at: '2026-05-22T00:00:00.000Z' })
        expect(await db.sync_outbox.count()).toBe(0)
      })

      it.each([
        ['INSERT', stamp, at],
        ['UPDATE', stamp, at],
        ['DELETE', stamp, at],
        ['DELETE', '2024-02-29', '2024-02-29'],
        ['DELETE', '2026-05-21 00:00:00+15:59', '2026-05-21 00:00:00+15:59'],
        ['DELETE', '2026-05-21T02:00:00.123456+02:00', '2026-05-21T02:00:00.123456+02:00'],
      ] as const)('retries the full %s with its original deletion date (%#)', async (action, deleted_at, sentDate) => {
        // Arrange
        const payload = { ...row, deleted_at } as unknown as SyncOutbox['payload']
        await queueWithLocalSessions({ table_name: tableName, action, payload, timestamp: stamp })
        const [original] = await db.sync_outbox.toArray()
        const upsert = vi.fn<(upload: unknown) => Promise<{ error: { message: string } | null }>>()
          .mockResolvedValueOnce({ error: { message: 'offline' } })
          .mockResolvedValueOnce({ error: null })
        vi.mocked(supabase.from).mockReturnValue({ upsert } as unknown as ReturnType<typeof supabase.from>)
        const retryAt = new Date(stamp.getTime() + 60_000)

        // Act: The first failure schedules a retry without changing the payload.
        await processOutbox({ now: () => stamp })
        expect(await db.sync_outbox.toArray()).toMatchObject([{
          ...original, retry_count: 1, last_attempt_at: stamp, next_attempt_at: retryAt,
        }])
        await processOutbox({ now: () => retryAt })

        // Assert
        const wire = { ...expected, deleted_at: sentDate }
        expect(JSON.parse(JSON.stringify(upsert.mock.calls))).toEqual([[wire], [wire]])
        expect(await db.sync_outbox.count()).toBe(0)
      })

      it.each([
        ['UPDATE', null, undefined],
        ['DELETE', stamp, utc('2026-05-22')],
      ] as const)('leaves a replacement %s untouched when only the deletion marker changes', async (action, before, after) => {
        // Arrange: Null and undefined even have identical wire representations.
        const payload = { ...row, deleted_at: before } as unknown as SyncOutbox['payload']
        const id = await queueWithLocalSessions({ table_name: tableName, action, payload, timestamp: stamp })
        const replacement = { ...payload, deleted_at: after }
        const upsert = vi.fn(async () => {
          await db.sync_outbox.update(id, { payload: replacement })
          return { error: null }
        })
        vi.mocked(supabase.from).mockReturnValue({ upsert } as unknown as ReturnType<typeof supabase.from>)

        // Act
        await processOutbox()

        // Assert
        expect(upsert).toHaveBeenCalledOnce()
        expect(await db.sync_outbox.toArray()).toStrictEqual([
          { id, table_name: tableName, action, payload: replacement, timestamp: stamp },
        ])
      })

      it.each([
        ['missing', {}],
        ['undefined', { deleted_at: undefined }],
        ['null', { deleted_at: null }],
        ['invalid text', { deleted_at: 'private value' }],
        ['a rolled-over day', { deleted_at: '2026-02-29T00:00:00Z' }],
        ['year zero', { deleted_at: '0000-01-01' }],
        ['a Date in year zero', { deleted_at: new Date('0000-01-01T12:00:00Z') }],
        ['an out-of-range offset', { deleted_at: '2026-05-21T00:00:00-16:00' }],
        ['an unzoned time', { deleted_at: '2026-05-21T00:00:00' }],
        ['a number', { deleted_at: 0 }],
        ['an invalid Date', { deleted_at: new Date(NaN) }],
        ['an invalid date shared by the audit fields', { deleted_at: new Date(NaN), updated_at: new Date(NaN) }],
      ] as const)('blocks a DELETE with %s as its marker even after reload', async (_, marker) => {
        // Arrange: An unrelated, ready write follows the malformed delete.
        const payload = { ...row, ...marker } as unknown as SyncOutbox['payload']
        const id = await queueWithLocalSessions({ table_name: tableName, action: 'DELETE', payload, timestamp: stamp })
        await db.sync_outbox.add({ table_name: 'providers', action: 'INSERT', payload: buildProvider(), timestamp: stamp })
        const [original, later] = await db.sync_outbox.toArray()
        const now = utc('2026-05-22')

        // Act
        await processOutbox({ now: () => now })

        // Assert: Store a safe, terminal validation failure without changing the attempt.
        const blocked = {
          ...original, id, retry_count: 1, last_attempt_at: now, next_attempt_at: undefined,
          last_error: 'Validation failed: missing or invalid deletion date.',
        }
        expect(supabase.from).not.toHaveBeenCalled()
        expect(await db.sync_outbox.toArray()).toStrictEqual([blocked, later])
        expect(await describeUploadRecovery(await db.sync_outbox.toArray())).toEqual({ blocked: true })
        expect(consoleErrorSpy.mock.calls).toEqual([
          [`Non-retryable sync validation error for table ${tableName}: missing or invalid deletion date.`],
        ])

        // Act and Assert: Neither an explicit retry nor reopening the queue can pass the failure.
        await processOutbox()
        db.close()
        await db.open()
        await processOutbox()
        expect(supabase.from).not.toHaveBeenCalled()
        expect(await db.sync_outbox.toArray()).toStrictEqual([blocked, later])
      })
    })

    it('checks ownership, dependencies and the local receipt before rejecting a session delete', async () => {
      // Arrange: An invalid date must not bypass any replay eligibility check.
      const parent = buildProvider()
      const receipt = buildChargingSession({ deleted_at: new Date(NaN) })
      const later = utc('2026-05-22')
      const id = await db.sync_outbox.add({ table_name: 'sessions', action: 'DELETE', payload: receipt, timestamp: stamp })
      await db.sync_outbox.add({
        table_name: 'providers', action: 'INSERT', payload: parent, timestamp: stamp, next_attempt_at: later,
      })
      const original = await db.sync_outbox.get(id)
      const onMissingSession = vi.fn()

      // Act and Assert: Wait for the parent and then for a local receipt owned by the signed-in user.
      await db.sessions.put(receipt)
      await processOutbox({ now: () => stamp })
      expect(await db.sync_outbox.get(id)).toStrictEqual(original)
      await db.sessions.delete(receipt.id)
      await processOutbox({ now: () => later, onMissingSession })
      expect(onMissingSession).toHaveBeenCalledOnce()
      expect(await db.sync_outbox.get(id)).toStrictEqual(original)
      await db.sessions.put(receipt)
      await processOutbox({ userId: 'other' })
      expect(await db.sync_outbox.get(id)).toStrictEqual(original)

      // Act and Assert: Only the provider was uploaded. The owner now sees the terminal failure.
      await processOutbox()
      expect(supabase.from).toHaveBeenCalledExactlyOnceWith('providers')
      expect(await db.sync_outbox.get(id)).toMatchObject({ ...original, retry_count: 1, next_attempt_at: undefined })
    })

    it.each([
      ['a provider without a deletion marker', 'providers', 'providers', provider, sentProvider],
      ['a deleted provider', 'providers', 'providers', { ...provider, deleted_at: stamp }, { ...sentProvider, deleted_at: at }],
      ['a tariff without an end date', 'charging_plans', 'charging_plans', plan, sentPlan],
      [
        'a deleted tariff with an explicit open end, a free price and typed affiliation',
        'charging_plans', 'charging_plans',
        { ...plan, valid_to: null, ac_price_per_kwh: 0, affiliation: 'Club', deleted_at: stamp },
        { ...sentPlan, valid_to: null, ac_price_per_kwh: 0, affiliation: { $ev_analytics: 'affiliation-text', version: 1, text: 'Club' }, deleted_at: at },
      ],
      ['a selection without an end date', 'provider_plan_selections', 'provider_plan_selections', selection, sentSelection],
      [
        'a deleted selection with an explicit open end',
        'provider_plan_selections', 'provider_plan_selections',
        { ...selection, valid_to: null, deleted_at: stamp },
        { ...sentSelection, valid_to: null, deleted_at: at },
      ],
      ['a plan session with every optional field cleared', 'sessions', 'charging_sessions', session, sentSession],
      ['a deleted ad-hoc session with zero measurements', 'sessions', 'charging_sessions', { ...adHoc, deleted_at: stamp }, { ...sentAdHoc, deleted_at: at }],
    ] as const)('uploads %s', async (_, tableName, remoteTable, payload, expected) => {
      // Arrange: Queue the payload as an earlier app version would have left it.
      const upsert = vi.fn<(row: unknown) => Promise<{ error: null }>>(() => Promise.resolve({ error: null }))
      vi.mocked(supabase.from).mockReturnValue({ upsert } as unknown as ReturnType<typeof supabase.from>)
      const queued = payload as unknown as SyncOutbox['payload']
      if (tableName === 'sessions') await db.sessions.add(queued as ChargingSession)
      await db.sync_outbox.add({ table_name: tableName, action: 'UPDATE', payload: queued, timestamp: stamp })

      // Act: Replay it.
      await processOutbox()

      // Assert: The serialized request names the remote table and holds exactly these keys.
      expect(supabase.from).toHaveBeenCalledWith(remoteTable)
      expect(upsert).toHaveBeenCalledTimes(1)
      expect(JSON.parse(JSON.stringify(upsert.mock.calls[0][0]))).toEqual(expected)
    })

    it('downloads these columns from each table', async () => {
      // Arrange: Record every requested column list.
      const requested: Record<string, string> = {}
      vi.mocked(supabase.from).mockImplementation((table: string) => ({
        select: vi.fn((columns: string) => {
          requested[table] = columns
          return Promise.resolve({ data: [], error: null })
        }),
      }) as unknown as ReturnType<typeof supabase.from>)

      // Act: Load remote data.
      await initialSync()

      // Assert: The requests are unchanged.
      const expectedSelects = {
        providers: 'id, user_id, name, created_at, updated_at, deleted_at',
        charging_plans: 'id, user_id, provider_id, name, valid_from, valid_to, ac_price_per_kwh, dc_price_per_kwh, roaming_ac_price_per_kwh, roaming_dc_price_per_kwh, monthly_base_fee, session_fee, affiliation, notes, created_at, updated_at, deleted_at',
        charging_sessions: 'id, user_id, session_timestamp, provider_id, provider_name_snapshot, charging_plan_name_snapshot, charging_type, kwh_billed, kwh_added, total_cost, session_mode, tariff_plan_id, ad_hoc_pricing, plan_selection_id, price_snapshot, odometer_km, start_soc_percentage, end_soc_percentage, notes, applied_price_per_kwh, applied_ac_price_per_kwh, applied_dc_price_per_kwh, applied_roaming_ac_price_per_kwh, applied_roaming_dc_price_per_kwh, applied_monthly_base_fee, applied_session_fee, created_at, updated_at, deleted_at',
      }

      expect(requested).toEqual(expectedSelects)
    })
  })
})
