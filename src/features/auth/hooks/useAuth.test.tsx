import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AuthError } from '@supabase/supabase-js';
import { supabase } from '../../../infra/supabase';
import { MOCK_AUTH_SESSION } from '../../../infra/mocks/mockAuth';
import { AuthProvider, useAuth } from './useAuth';

const mockIsMockMode = vi.hoisted(() => vi.fn());
const mockSignInWithPassword = vi.hoisted(() => vi.fn());
const mockSignOut = vi.hoisted(() => vi.fn());
const mockGetSession = vi.hoisted(() => vi.fn());
const mockGetUser = vi.hoisted(() => vi.fn());
const mockOnAuthStateChange = vi.hoisted(() => vi.fn());
const mockSetSession = vi.hoisted(() => vi.fn());
const mockUnsubscribe = vi.hoisted(() => vi.fn());
const mockClearLocalUserData = vi.hoisted(() => vi.fn());
const mockDisposeActiveSyncRuntime = vi.hoisted(() => vi.fn());

vi.mock('../../../infra/mocks', () => ({
  isMockMode: mockIsMockMode,
}));

vi.mock('../../../infra/supabase', () => ({
  supabase: {
    auth: {
      signInWithPassword: mockSignInWithPassword,
      signOut: mockSignOut,
      getSession: mockGetSession,
      getUser: mockGetUser,
      onAuthStateChange: mockOnAuthStateChange,
      setSession: mockSetSession,
    },
  },
}));

vi.mock('../../../infra/db', () => ({
  clearLocalUserData: mockClearLocalUserData,
  db: { sync_outbox: { toArray: async () => [] } },
}));

vi.mock('../../offline-sync', () => ({
  disposeActiveSyncRuntime: mockDisposeActiveSyncRuntime,
}));

/**
 * Test suite for the auth hook contract exposed by AuthProvider.
 *
 * Verifies signIn/signOut are available from useAuth and execute the expected
 * Supabase or mock-mode behaviors without requiring real credentials.
 */
describe('useAuth', () => {
  const wrapper = ({ children }: { children: ReactNode }) => <AuthProvider>{children}</AuthProvider>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockGetSession.mockResolvedValue({ data: { session: MOCK_AUTH_SESSION }, error: null });
    mockOnAuthStateChange.mockReturnValue({
      data: {
        subscription: {
          unsubscribe: mockUnsubscribe,
        },
      },
    });
    mockSignInWithPassword.mockResolvedValue({ error: null });
    mockSignOut.mockResolvedValue({ error: null });
    mockGetUser.mockResolvedValue({ data: { user: null }, error: null });
    mockSetSession.mockImplementation(async () => {
      mockGetUser.mockResolvedValue({
        data: {
          user: {
            id: 'mock-user-id',
            email: 'tester@local.dev',
          },
        },
        error: null,
      });
      return { data: { session: null, user: null }, error: null };
    });
    mockDisposeActiveSyncRuntime.mockResolvedValue(undefined);
    mockClearLocalUserData.mockResolvedValue(undefined);
  });

  it('exposes signIn and signOut functions from context', async () => {
    // Arrange: Use live mode provider wiring with Supabase stubs.
    mockIsMockMode.mockReturnValue(false);

    // Act: Render the hook in provider context.
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Assert: Both auth actions are available as callable functions.
    expect(result.current.signIn).toEqual(expect.any(Function));
    expect(result.current.signOut).toEqual(expect.any(Function));
  });

  it('calls Supabase signInWithPassword in normal mode', async () => {
    // Arrange: Enable normal mode and prepare credentials.
    mockIsMockMode.mockReturnValue(false);
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Act: Trigger sign-in through context.
    const response = await result.current.signIn('user@example.com', 'secret');

    // Assert: Supabase is called with email/password and no error is returned.
    expect(mockSignInWithPassword).toHaveBeenCalledWith({
      email: 'user@example.com',
      password: 'secret',
    });
    expect(response.error).toBeNull();
  });

  it('propagates Supabase signIn errors in normal mode', async () => {
    // Arrange: Enable normal mode and make Supabase sign-in fail.
    mockIsMockMode.mockReturnValue(false);
    const authError = { message: 'Invalid login credentials' } as AuthError;
    mockSignInWithPassword.mockResolvedValue({ error: authError });
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Act: Trigger sign-in through context.
    const response = await result.current.signIn('user@example.com', 'wrong-password');

    // Assert: The Supabase auth error is returned unchanged.
    expect(response.error).toBe(authError);
  });

  it('blocks before hydration and while signed out, even with an empty outbox', async () => {
    // Arrange
    mockIsMockMode.mockReturnValue(false);
    mockGetSession.mockResolvedValueOnce({ data: { session: null }, error: null });
    const { result } = renderHook(() => useAuth(), { wrapper });

    // Act
    const loadingAttempt = result.current.signOut();
    await waitFor(() => expect(result.current.loading).toBe(false));
    const signedOutAttempt = result.current.signOut();

    // Assert
    await expect(loadingAttempt).resolves.toMatchObject({ blocked: 'uncertain' });
    await expect(signedOutAttempt).resolves.toMatchObject({ blocked: 'uncertain' });
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(mockDisposeActiveSyncRuntime).not.toHaveBeenCalled();
    expect(mockClearLocalUserData).not.toHaveBeenCalled();
  });

  it('keeps pending work through token refresh but cancels it across sign-out and immediate re-entry', async () => {
    // Arrange
    mockIsMockMode.mockReturnValue(false);
    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    const signal = result.current.ownerSignal;
    const notify = mockOnAuthStateChange.mock.calls[0][0];

    // Act
    act(() => notify('TOKEN_REFRESHED', { ...MOCK_AUTH_SESSION }));

    // Assert
    expect(result.current.ownerSignal).toBe(signal);
    expect(signal?.aborted).toBe(false);

    // Act: both events can arrive before another render.
    act(() => {
      notify('SIGNED_OUT', null);
      notify('SIGNED_IN', MOCK_AUTH_SESSION);
    });

    // Assert
    expect(signal?.aborted).toBe(true);
    expect(result.current.ownerSignal?.aborted).toBe(false);
  });

  it('keeps a newer auth event authoritative over delayed hydration', async () => {
    // Arrange
    mockIsMockMode.mockReturnValue(false);
    let finishHydration!: () => void;
    mockGetSession.mockImplementationOnce(() => new Promise((resolve) => {
      finishHydration = () => resolve({ data: { session: MOCK_AUTH_SESSION }, error: null });
    }));
    const { result } = renderHook(() => useAuth(), { wrapper });
    const next = { ...MOCK_AUTH_SESSION, user: { ...MOCK_AUTH_SESSION.user, id: 'new-owner' } };

    // Act
    await act(async () => {
      mockOnAuthStateChange.mock.calls[0][0]('SIGNED_IN', next);
      finishHydration();
    });
    const response = await result.current.signOut();

    // Assert: the client still reports the old identity.
    expect(result.current.user?.id).toBe('new-owner');
    expect(response).toMatchObject({ blocked: 'uncertain' });
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(mockDisposeActiveSyncRuntime).not.toHaveBeenCalled();
    expect(mockClearLocalUserData).not.toHaveBeenCalled();
  });

  it('calls Supabase signOut in normal mode', async () => {
    // Arrange: Enable normal mode.
    mockIsMockMode.mockReturnValue(false);
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Act: Trigger sign-out through context.
    const response = await result.current.signOut();

    // Assert: Supabase signOut is invoked and succeeds.
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockDisposeActiveSyncRuntime).toHaveBeenCalledTimes(1);
    expect(mockClearLocalUserData).toHaveBeenCalledTimes(1);
    expect(response.error).toBeNull();
  });

  it('does not clear local data when Supabase signOut fails', async () => {
    // Arrange: Enable normal mode and fail remote sign-out.
    mockIsMockMode.mockReturnValue(false);
    const authError = { message: 'Remote sign-out failed' } as AuthError;
    mockSignOut.mockResolvedValue({ error: authError });
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Act
    const response = await result.current.signOut();

    // Assert
    expect(response.error).toBe(authError);
    expect(mockDisposeActiveSyncRuntime).not.toHaveBeenCalled();
    expect(mockClearLocalUserData).not.toHaveBeenCalled();
  });

  it('waits for the disposed sync runtime before clearing local user data', async () => {
    // Arrange: Keep runtime disposal pending after successful remote sign-out.
    mockIsMockMode.mockReturnValue(false);
    let resolveDisposal: (() => void) | undefined;
    mockDisposeActiveSyncRuntime.mockImplementation(() => new Promise<void>((resolve) => {
      resolveDisposal = resolve;
    }));
    const { result } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Act: Start sign-out, then release the runtime completion barrier.
    const signOutPromise = result.current.signOut();
    await waitFor(() => {
      expect(mockDisposeActiveSyncRuntime).toHaveBeenCalledTimes(1);
    });
    expect(mockClearLocalUserData).not.toHaveBeenCalled();
    resolveDisposal?.();
    await signOutPromise;

    // Assert: Dexie cleanup starts only after the old runtime is quiescent.
    expect(mockClearLocalUserData).toHaveBeenCalledTimes(1);
    expect(mockDisposeActiveSyncRuntime.mock.invocationCallOrder[0])
      .toBeLessThan(mockClearLocalUserData.mock.invocationCallOrder[0]);
  });

  it('signs the mock user out after clearing local data', async () => {
    // Arrange: Mock mode starts signed in.
    mockIsMockMode.mockReturnValue(true);
    const { result } = renderHook(() => useAuth(), { wrapper });
    expect(result.current.user).toMatchObject({ id: 'mock-user-id' });

    // Act
    const response = await act(() => result.current.signOut());

    // Assert: Neither React nor the shared client keeps the mock identity.
    expect(response.error).toBeNull();
    expect(result.current.user).toBeNull();
    expect(result.current.session).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(mockDisposeActiveSyncRuntime).toHaveBeenCalledTimes(1);
    expect(mockClearLocalUserData).toHaveBeenCalledTimes(1);
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockClearLocalUserData.mock.invocationCallOrder[0])
      .toBeLessThan(mockSignOut.mock.invocationCallOrder[0]);
  });

  it('keeps the mock user signed in when clearing local data fails', async () => {
    // Arrange
    mockIsMockMode.mockReturnValue(true);
    mockClearLocalUserData.mockRejectedValue(new Error('Clearing failed'));
    const { result } = renderHook(() => useAuth(), { wrapper });

    // Act
    const response = await act(() => result.current.signOut());

    // Assert: The identity stays in React and in the shared client.
    expect(response.error?.message).toBe('Clearing failed');
    expect(result.current.user).toMatchObject({ id: 'mock-user-id' });
    expect(result.current.session).not.toBeNull();
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  it('restores the client identity before signing the mock user in again', async () => {
    // Arrange: Sign out, then hold the client session so its order is observable.
    mockIsMockMode.mockReturnValue(true);
    const { result } = renderHook(() => useAuth(), { wrapper });
    await act(() => result.current.signOut());
    mockSetSession.mockClear();
    let resolveSetSession: ((value: { error: null }) => void) | undefined;
    mockSetSession.mockImplementation(() => new Promise((resolve) => {
      resolveSetSession = resolve;
    }));

    // Act: Submit any credentials, then let the client accept the session.
    let signIn: ReturnType<typeof result.current.signIn> | undefined;
    await act(async () => {
      signIn = result.current.signIn('anyone@example.com', 'any-password');
    });
    const userBeforeClientSession = result.current.user;
    await act(async () => {
      resolveSetSession?.({ error: null });
      await signIn;
    });

    // Assert: Sync starts from the React user, so the client must come first.
    expect(mockSetSession).toHaveBeenCalledTimes(1);
    expect(userBeforeClientSession).toBeNull();
    expect((await signIn)?.error).toBeNull();
    expect(result.current.user).toMatchObject({ id: 'mock-user-id' });
    expect(result.current.session).toMatchObject({ refresh_token: 'mock-refresh-token' });
    expect(mockSignInWithPassword).not.toHaveBeenCalled();
  });

  it('stays signed out when the client rejects the mock session', async () => {
    // Arrange
    mockIsMockMode.mockReturnValue(true);
    const { result } = renderHook(() => useAuth(), { wrapper });
    await act(() => result.current.signOut());
    const authError = { message: 'Invalid mock session' } as AuthError;
    mockSetSession.mockResolvedValue({ error: authError });

    // Act
    const response = await act(() => result.current.signIn('anyone@example.com', 'any-password'));

    // Assert
    expect(response.error).toBe(authError);
    expect(result.current.user).toBeNull();
  });

  it('keeps the mock identity when the client reports that it has no stored session yet', () => {
    // Arrange: Mock mode is signed in from the first render.
    mockIsMockMode.mockReturnValue(true);
    const { result } = renderHook(() => useAuth(), { wrapper });
    const signal = result.current.ownerSignal;
    const notify = mockOnAuthStateChange.mock.calls[0][0];

    // Act: Empty storage is reported before the seeded session is accepted.
    act(() => notify('INITIAL_SESSION', null));
    act(() => notify('SIGNED_IN', MOCK_AUTH_SESSION));

    // Assert: A replaced signal would look like a sign-out and drop the open tariff address.
    expect(result.current.ownerSignal).toBe(signal);
    expect(signal?.aborted).toBe(false);
  });

  it('seeds the Supabase client identity in mock mode for security rechecks', async () => {
    // Arrange: The mock auth client has no verified user before its session is seeded.
    mockIsMockMode.mockReturnValue(true);

    // Act: Mount the provider, then perform the same verified-user recheck as recovery.
    renderHook(() => useAuth(), { wrapper });
    await waitFor(() => {
      expect(mockSetSession).toHaveBeenCalledWith({
        access_token: 'eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJtb2NrLXVzZXItaWQiLCJlbWFpbCI6InRlc3RlckBsb2NhbC5kZXYiLCJyb2xlIjoiYXV0aGVudGljYXRlZCIsImF1ZCI6ImF1dGhlbnRpY2F0ZWQiLCJleHAiOjQxMDI0NDQ4MDB9.mock-signature',
        refresh_token: 'mock-refresh-token',
      });
    });
    const { data, error } = await supabase.auth.getUser();

    // Assert: Client-level auth agrees with the local mock user identity.
    expect(error).toBeNull();
    expect(data.user).toMatchObject({
      id: 'mock-user-id',
      email: 'tester@local.dev',
    });
  });

  it('unsubscribes auth state listener on unmount', async () => {
    // Arrange: Enable live mode and render provider-backed hook.
    mockIsMockMode.mockReturnValue(false);
    const { result, unmount } = renderHook(() => useAuth(), { wrapper });

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Act: Unmount to trigger effect cleanup.
    unmount();

    // Assert: Supabase auth subscription cleanup is executed.
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });
});
