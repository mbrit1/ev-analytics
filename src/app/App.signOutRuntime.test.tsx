import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../features/auth';
import * as sync from '../features/offline-sync';
import { createSyncOutboxEntry, db } from '../infra/db';
import { MOCK_AUTH_SESSION } from '../infra/mocks/mockAuth';
import App from './App';

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock('../infra/supabase', () => ({ supabase: { auth } }));
vi.mock('../infra/mocks', () => ({ isMockMode: () => false }));
vi.mock('../features/charging-sessions', () => ({ ChargingHistory: () => null, SessionForm: () => null }));

/** Exercise the App effect and real runtime while controlling auth events and sync I/O. */
describe('App sync runtime during sign-out', () => {
  const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  const processOutbox = vi.fn<sync.SyncEngineModule['processOutbox']>().mockResolvedValue(undefined);

  beforeEach(async () => {
    vi.clearAllMocks();
    await db.sync_outbox.clear();
    auth.getSession.mockResolvedValue({ data: { session: MOCK_AUTH_SESSION }, error: null });
    auth.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: (_name: string, _options: unknown, run: () => Promise<void>) => run() },
    });
    const start = sync.startSyncRuntime;
    vi.spyOn(sync, 'startSyncRuntime').mockImplementation((options) => start(options, {
      ...sync.createDefaultSyncRuntimeDeps(),
      loadSyncEngine: async () => ({
        initialSync: async () => ({
          providers: { status: 'ready' }, charging_plans: { status: 'ready' }, sessions: { status: 'ready' },
        }),
        processOutbox,
      }),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
    else Reflect.deleteProperty(navigator, 'locks');
  });

  it('keeps the active runtime when the sign-out check refreshes the same owner and finds pending work', async () => {
    // Arrange
    const user = userEvent.setup();
    const timestamp = new Date('2026-12-01T12:00:00Z');
    await db.sync_outbox.add(createSyncOutboxEntry('providers', 'INSERT', {
      id: 'provider', name: 'Synthetic', user_id: MOCK_AUTH_SESSION.user.id,
      created_at: timestamp, updated_at: timestamp,
    }, timestamp));
    // Keep the first pass in flight until the test unmounts App or a regression aborts it.
    processOutbox.mockImplementationOnce(({ signal }) => new Promise<void>((resolve) => {
      signal?.addEventListener('abort', () => resolve(), { once: true });
    }));
    render(<AuthProvider><App /></AuthProvider>);
    await waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(1));
    const { signal } = processOutbox.mock.calls[0][0];
    const refreshed = { ...MOCK_AUTH_SESSION, user: { ...MOCK_AUTH_SESSION.user } };
    auth.getSession.mockImplementationOnce(async () => {
      auth.onAuthStateChange.mock.calls[0][0]('TOKEN_REFRESHED', refreshed);
      return { data: { session: refreshed }, error: null };
    });
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);

    // Act
    await user.click(screen.getByText('Sign Out'));
    await screen.findByText(/you have unsynced changes/i);

    // Assert
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(await db.sync_outbox.count()).toBe(1);
    expect(signal?.aborted).toBe(false);
    expect(processOutbox).toHaveBeenCalledTimes(1);
  });

  it('disposes the previous runtime on owner replacement and the next one on sign-out', async () => {
    // Arrange
    render(<AuthProvider><App /></AuthProvider>);
    await waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(1));
    const first = processOutbox.mock.calls[0][0];
    const change = auth.onAuthStateChange.mock.calls[0][0];
    const next = { ...MOCK_AUTH_SESSION, user: { ...MOCK_AUTH_SESSION.user, id: 'next-owner' } };

    // Act
    act(() => change('SIGNED_IN', next));
    await waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(2));
    const second = processOutbox.mock.calls[1][0];

    // Assert
    expect(first.signal?.aborted).toBe(true);
    expect(second.userId).toBe(next.user.id);
    expect(second.signal?.aborted).toBe(false);
    act(() => change('SIGNED_OUT', null));
    expect(second.signal?.aborted).toBe(true);
    expect(processOutbox).toHaveBeenCalledTimes(2);
  });
});
