import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../features/auth';
import { saveSession } from '../features/charging-sessions';
import * as sync from '../features/offline-sync';
import { db, type ChargingSession } from '../infra/db';
import { MOCK_AUTH_SESSION } from '../infra/mocks/mockAuth';
import App from './App';

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
}));

vi.mock('../infra/supabase', () => ({ supabase: { auth, from: vi.fn() } }));
vi.mock('../infra/mocks', () => ({ isMockMode: () => false }));
vi.mock('../features/charging-sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/charging-sessions')>();
  return { ...actual, saveSession: vi.fn(actual.saveSession) };
});

const FIRST_USER_NOTE = 'Synthetic note of user-1';
const timestamp = new Date('2026-06-01T08:00:00.000Z');
const firstUserSession = {
  id: 'session-1',
  user_id: 'user-1',
  session_timestamp: timestamp,
  provider_id: null,
  provider_name_snapshot: 'Synthetic Provider',
  charging_type: 'AC',
  kwh_billed: 10,
  total_cost: 400,
  session_mode: 'ad_hoc',
  tariff_plan_id: null,
  plan_selection_id: null,
  price_snapshot: { label: 'Ad-Hoc', kWhPrice: 40 },
  pricing_context: 'ad_hoc',
  ad_hoc_pricing: { pricePerKwh: 40 },
  applied_price_per_kwh: 40,
  notes: FIRST_USER_NOTE,
  created_at: timestamp,
  updated_at: timestamp,
} as unknown as ChargingSession;

const authSession = (id: string) => ({ ...MOCK_AUTH_SESSION, user: { ...MOCK_AUTH_SESSION.user, id } });

/**
 * Checks that session-form state stays with the account that created it.
 *
 * Uses the real auth provider, session form and history, because App stays
 * mounted while the login form is shown and the form reads the account itself.
 */
describe('App session state across account changes', () => {
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

  beforeEach(async () => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
    await Promise.all(db.tables.map((table) => table.clear()));
    await db.sessions.add(firstUserSession);
    auth.getSession.mockResolvedValue({ data: { session: authSession('user-1') }, error: null });
    auth.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    vi.spyOn(sync, 'startSyncRuntime').mockReturnValue(async () => undefined);
    vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    // jsdom does not implement scrolling.
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  });

  function emitAuth(event: string, userId: string | null) {
    auth.onAuthStateChange.mock.calls[0][0](event, userId ? authSession(userId) : null);
  }

  const accountChanges = {
    'sign-out and sign-in': () => {
      act(() => emitAuth('SIGNED_OUT', null));
      expect(screen.getByLabelText(/password/i)).toBeInTheDocument();
      act(() => emitAuth('SIGNED_IN', 'user-2'));
    },
    'direct account change': () => {
      act(() => emitAuth('SIGNED_IN', 'user-2'));
    },
  };
  type AccountChange = keyof typeof accountChanges;
  const changes = Object.keys(accountChanges) as AccountChange[];

  async function openForm(mode: 'create' | 'edit') {
    const user = userEvent.setup();
    render(<AuthProvider><App /></AuthProvider>);
    const card = await screen.findByRole('button', { name: /^edit session synthetic provider/i });
    if (mode === 'edit') {
      await user.click(card);
    } else {
      await user.click(screen.getByRole('button', { name: 'Add Session' }));
      fireEvent.change(screen.getByLabelText(/notes/i), { target: { value: FIRST_USER_NOTE } });
    }
    expect(screen.getByDisplayValue(FIRST_USER_NOTE)).toBeInTheDocument();
    return user;
  }

  it.each(changes.flatMap((change) => (['create', 'edit'] as const).map((mode) => ({ change, mode }))))(
    'does not show the $mode form of the previous account after $change',
    async ({ change, mode }) => {
      // Arrange
      await openForm(mode);

      // Act
      accountChanges[change]();

      // Assert
      expect(screen.queryByDisplayValue(FIRST_USER_NOTE)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save Session' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Add Session' })).toBeInTheDocument();
    },
  );

  it.each(['create', 'edit'] as const)('keeps the %s form open when the token of the same account refreshes', async (mode) => {
    // Arrange
    await openForm(mode);
    const notes = screen.getByLabelText(/notes/i);
    fireEvent.change(notes, { target: { value: 'Unsaved draft' } });

    // Act
    act(() => emitAuth('TOKEN_REFRESHED', 'user-1'));

    // Assert
    expect(screen.getByLabelText(/notes/i)).toBe(notes);
    expect(notes).toHaveValue('Unsaved draft');
  });

  it.each(changes)('does not restore scroll position or focus from the previous account after %s', async (change) => {
    // Arrange: the form closes in the same update that ends the account.
    vi.stubGlobal('scrollY', 480);
    await openForm('create');
    vi.mocked(window.scrollTo).mockClear();

    // Act
    act(() => {
      screen.getByRole('button', { name: 'Close new session form' }).click();
      if (change === 'direct account change') emitAuth('SIGNED_IN', 'user-2');
      else emitAuth('SIGNED_OUT', null);
    });
    act(() => emitAuth('SIGNED_IN', 'user-2'));
    await db.sessions.add({ ...firstUserSession, id: 'session-2', user_id: 'user-2', provider_name_snapshot: 'Second Provider' });
    await screen.findByRole('button', { name: /^edit session second provider/i });

    // Assert
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Add Session' })).not.toHaveFocus();
  });

  it('does not close the form of the next account when an earlier save finishes late', async () => {
    // Arrange: a save can commit just before the account changes and report back afterwards.
    let finishSave!: () => void;
    vi.mocked(saveSession).mockImplementationOnce(() => new Promise<void>((resolve) => { finishSave = resolve; }));
    const user = await openForm('edit');
    await user.click(screen.getByRole('button', { name: 'Save Session' }));
    await waitFor(() => expect(saveSession).toHaveBeenCalledTimes(1));
    accountChanges['sign-out and sign-in']();
    const addSession = screen.queryByRole('button', { name: 'Add Session' });
    if (addSession) await user.click(addSession);

    // Act
    await act(async () => finishSave());

    // Assert
    expect(screen.getByRole('button', { name: 'Close new session form' })).toBeInTheDocument();
  });
});
