import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../features/auth';
import * as sync from '../features/offline-sync';
import { createSyncOutboxEntry, db } from '../infra/db';
import { MOCK_AUTH_SESSION } from '../infra/mocks/mockAuth';
import App from './App';

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUser: vi.fn(),
  onAuthStateChange: vi.fn(),
  signOut: vi.fn(),
}));
const from = vi.hoisted(() => vi.fn());

vi.mock('../infra/supabase', () => ({ supabase: { auth, from } }));
vi.mock('../infra/mocks', () => ({ isMockMode: () => false }));
vi.mock('../features/charging-sessions', () => ({ ChargingHistory: () => null, SessionForm: () => null }));

/** Exercise the App effect and real runtime while controlling auth events and sync I/O. */
describe('App sync runtime during sign-out', () => {
  const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  const processOutbox = vi.fn<sync.SyncEngineModule['processOutbox']>().mockResolvedValue(undefined);

  beforeEach(async () => {
    vi.clearAllMocks();
    await db.sync_outbox.clear();
    await db.providers.clear();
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


    // Act
    await user.click(screen.getByText('Sign Out'));
    await screen.findByText(/you have unsynced changes/i);

    // Assert
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(await db.sync_outbox.count()).toBe(1);
    expect(signal?.aborted).toBe(false);
    expect(processOutbox).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('allows a safe recheck and keyboard dismissal from control %i', async (index) => {
    // Arrange
    const user = userEvent.setup();
    render(<AuthProvider><App /></AuthProvider>);
    const trigger = (await screen.findAllByRole('button', { name: 'Sign Out' }))[index];
    auth.getSession.mockRejectedValueOnce(new Error('private details'));

    // Act
    await user.click(trigger);
    await screen.findByRole('dialog', { name: 'Unable to check your changes' });
    const keep = screen.getByRole('button', { name: 'Keep working' });
    expect(keep).toHaveFocus();
    await user.tab({ shift: true });
    const check = screen.getByRole('button', { name: 'Check again' });
    expect(check).toHaveFocus();
    await user.tab();
    expect(keep).toHaveFocus();
    await user.click(check);
    await screen.findByText('No changes waiting to sync');
    expect(keep).toHaveFocus();
    await user.keyboard('{Escape}');

    // Assert
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(screen.queryByText(/private details/)).not.toBeInTheDocument();
  });

  it('records a sanitized cleanup failure even after the SDK signs the owner out', async () => {
    // Arrange
    const user = userEvent.setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cleanup = vi.spyOn(db.provider_reconciliations, 'clear').mockRejectedValueOnce(new Error('private storage detail'));
    render(<AuthProvider><App /></AuthProvider>);
    await waitFor(() => expect(processOutbox).toHaveBeenCalledTimes(1));
    auth.signOut.mockImplementationOnce(async () => {
      auth.onAuthStateChange.mock.calls[0][0]('SIGNED_OUT', null);
      return { error: null };
    });

    // Act
    await user.click(screen.getByText('Sign Out'));
    await waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));

    // Assert
    await waitFor(() => expect(log).toHaveBeenCalledWith('Sign-out failed.'));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private storage detail');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const signIn = await screen.findByRole('button', { name: 'Sign In' });
    const notice = screen.getByRole('alert');
    expect(notice).toHaveTextContent(
      'Sign-out didn’t finish. Some data may still be on this device. Sign in, then sign out again to clear it.',
    );
    expect(notice.compareDocumentPosition(signIn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/private storage detail/)).not.toBeInTheDocument();

    // Act
    act(() => auth.onAuthStateChange.mock.calls[0][0]('SIGNED_IN', MOCK_AUTH_SESSION));

    // Assert
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign-out failed. Please try again.');

    // Act
    auth.getSession.mockRejectedValueOnce(new Error('private details'));
    await user.click(screen.getByText('Sign Out'));
    await screen.findByRole('dialog', { name: 'Unable to check your changes' });

    // Assert
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  async function seedLocalRecord() {
    const timestamp = new Date('2026-12-01T12:00:00Z');
    await db.providers.put({
      id: 'kept', name: 'Synthetic', user_id: MOCK_AUTH_SESSION.user.id,
      created_at: timestamp, updated_at: timestamp,
    });
  }

  /** Renders the real auth flow and activates one of the two header controls. */
  async function activateSignOut(user: ReturnType<typeof userEvent.setup>) {
    render(<AuthProvider><App /></AuthProvider>);
    const trigger = (await screen.findAllByRole('button', { name: 'Sign Out' }))[1];
    await user.click(trigger);
    return trigger;
  }

  const failedDialog = () => screen.findByRole('dialog', { name: 'Sign-out failed' });
  const serverError = { error: { message: 'private server detail' } };
  const endSession = () => auth.onAuthStateChange.mock.calls[0][0]('SIGNED_OUT', null);

  it.each([
    { failure: 'an error result', fail: () => auth.signOut.mockResolvedValueOnce(serverError) },
    { failure: 'a rejection', fail: () => auth.signOut.mockRejectedValueOnce(new Error('private network detail')) },
  ])('keeps the dialog open with a retry after $failure', async ({ fail }) => {
    // Arrange
    const user = userEvent.setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fail();

    // Act
    await activateSignOut(user);
    const dialog = await failedDialog();

    // Assert
    expect(dialog).toHaveAccessibleDescription('You’re still signed in. Check your connection and try again.');
    expect(within(dialog).getByRole('button', { name: 'Keep working' })).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/private/)).not.toBeInTheDocument();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });

  it.each(['Keep working', 'Escape'])('closes a failed sign-out with %s without a page alert', async (how) => {
    // Arrange
    const user = userEvent.setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    auth.signOut.mockResolvedValueOnce(serverError);
    const trigger = await activateSignOut(user);
    await failedDialog();

    // Act
    if (how === 'Escape') await user.keyboard('{Escape}');
    else await user.click(screen.getByRole('button', { name: how }));

    // Assert
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(auth.signOut).toHaveBeenCalledTimes(1);
  });

  it('checks pending changes again before retrying a failed sign-out', async () => {
    // Arrange
    const user = userEvent.setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    auth.signOut.mockResolvedValueOnce(serverError);
    await activateSignOut(user);
    await failedDialog();
    const timestamp = new Date('2026-12-01T12:00:00Z');
    await db.sync_outbox.add(createSyncOutboxEntry('providers', 'INSERT', {
      id: 'queued', name: 'Synthetic', user_id: MOCK_AUTH_SESSION.user.id,
      created_at: timestamp, updated_at: timestamp,
    }, timestamp));

    // Act
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    // Assert
    await screen.findByRole('dialog', { name: 'You have unsynced changes' });
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(await db.sync_outbox.count()).toBe(1);
  });

  it('reports a repeated failure again and stays dismissible', async () => {
    // Arrange
    const user = userEvent.setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    auth.signOut.mockResolvedValue(serverError);
    await activateSignOut(user);
    await failedDialog();

    // Act
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(2));
    await failedDialog();
    await user.keyboard('{Escape}');

    // Assert
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('clears local data once when the retry succeeds', async () => {
    // Arrange
    const user = userEvent.setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await seedLocalRecord();
    const cleanup = vi.spyOn(db.provider_reconciliations, 'clear');
    auth.signOut.mockResolvedValueOnce(serverError).mockImplementationOnce(async () => {
      endSession();
      return { error: null };
    });
    await activateSignOut(user);
    await failedDialog();

    // Act
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    // Assert
    await screen.findByRole('button', { name: 'Sign In' });
    await waitFor(async () => expect(await db.providers.count()).toBe(0));
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['open', 'dismissed'])(
    'shows the sign-in notice and keeps local data when a timed-out sign-out ends the session with the dialog %s',
    async (dialogState) => {
      // Arrange
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      try {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await seedLocalRecord();
        let succeedLate!: (result: { error: null }) => void;
        auth.signOut.mockImplementationOnce(() => new Promise((resolve) => { succeedLate = resolve; }));
        await activateSignOut(user);
        await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(1));
        await act(() => vi.advanceTimersByTimeAsync(10_000));
        const dialog = await failedDialog();
        expect(dialog).toHaveAccessibleDescription('You’re still signed in. Check your connection and try again.');
        expect(within(dialog).getByRole('button', { name: 'Keep working' })).toHaveFocus();
        expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
        if (dialogState === 'dismissed') await user.keyboard('{Escape}');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        // Act
        await act(async () => {
          endSession();
          succeedLate({ error: null });
        });

        // Assert
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('Sign-out didn’t finish.');
        expect(await db.providers.count()).toBe(1);

        // Act: The data is still on this device after signing in again.
        act(() => auth.onAuthStateChange.mock.calls[0][0]('SIGNED_IN', MOCK_AUTH_SESSION));

        // Assert
        expect(await screen.findByRole('alert')).toHaveTextContent('Sign-out failed. Please try again.');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  async function openFromControlAndClickBackdrop(user: ReturnType<typeof userEvent.setup>) {
    render(<AuthProvider><App /></AuthProvider>);
    const trigger = (await screen.findAllByRole('button', { name: 'Sign Out' }))[1];
    auth.getSession.mockRejectedValueOnce(new Error('private details'));
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Unable to check your changes' });
    await user.click(dialog.parentElement!);
    return { dialog, trigger };
  }

  it('closes on Escape and restores focus after a backdrop click moved focus away', async () => {
    // Arrange
    const user = userEvent.setup();
    const { dialog, trigger } = await openFromControlAndClickBackdrop(user);
    expect(dialog).toBeInTheDocument();
    expect(dialog).not.toContainElement(document.activeElement as HTMLElement);

    // Act
    await user.keyboard('{Escape}');

    // Assert
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it.each([
    { shift: false, name: 'Keep working' },
    { shift: true, name: 'Check again' },
  ])('returns Tab focus into the dialog (shift: $shift)', async ({ shift, name }) => {
    // Arrange
    const user = userEvent.setup();
    await openFromControlAndClickBackdrop(user);

    // Act
    await user.tab({ shift });

    // Assert
    expect(screen.getByRole('button', { name })).toHaveFocus();
  });

  it('keeps Shift+Tab in the dialog after a click on its text', async () => {
    // Arrange
    const user = userEvent.setup();
    render(<AuthProvider><App /></AuthProvider>);
    auth.getSession.mockRejectedValueOnce(new Error('private details'));
    await user.click((await screen.findAllByRole('button', { name: 'Sign Out' }))[1]);
    await user.click(await screen.findByText(/we stopped sign-out/i));

    // Act
    await user.tab({ shift: true });

    // Assert
    expect(screen.getByRole('button', { name: 'Check again' })).toHaveFocus();
  });

  it.each([
    { focused: 'nothing', focusMain: false },
    { focused: 'the page', focusMain: true },
  ])('returns focus to the sign-out control after a canceled review when $focused had focus on activation', async ({ focusMain }) => {
    // Arrange: A conflict that can be reviewed blocks sign-out.
    const user = userEvent.setup();
    const timestamp = new Date('2026-12-01T12:00:00Z');
    const staged = {
      id: 'staged', name: 'Synthetic', user_id: MOCK_AUTH_SESSION.user.id,
      created_at: timestamp, updated_at: timestamp,
    };
    await db.providers.put(staged);
    await db.sync_outbox.add({
      ...createSyncOutboxEntry('providers', 'INSERT', staged, timestamp),
      retry_count: 2, last_attempt_at: timestamp, failure_kind: 'provider-name-conflict',
    });
    auth.getUser.mockResolvedValue({ data: { user: MOCK_AUTH_SESSION.user }, error: null });
    from.mockImplementation((table: string) => {
      const data = table === 'providers' ? [{ ...staged, id: 'canonical' }] : [];
      const query = Object.assign(Promise.resolve({ data, error: null }), { eq: () => query, is: () => query });
      return { select: () => query };
    });
    render(<AuthProvider><App /></AuthProvider>);
    const trigger = (await screen.findAllByRole('button', { name: 'Sign Out' }))[1];
    if (focusMain) screen.getByRole('main').focus();
    // Unlike user.click, this leaves focus where it is, as Safari does for buttons.
    fireEvent.click(trigger);
    const signOut = await screen.findByRole('dialog', { name: 'You have unsynced changes' });

    // Act: The review replaces the sign-out dialog and is then canceled.
    await user.click(within(signOut).getByRole('button', { name: 'Review provider conflict' }));
    await screen.findByRole('button', { name: 'Use existing provider' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await user.keyboard('{Escape}');

    // Assert
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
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
