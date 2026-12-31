import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../features/auth';
import * as sync from '../features/offline-sync';
import { db } from '../infra/db';
import { MOCK_AUTH_SESSION } from '../infra/mocks/mockAuth';
import { applyDeviceProfile } from '../test/deviceProfile';
import App from './App';

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUser: vi.fn(),
  onAuthStateChange: vi.fn(),
  signOut: vi.fn(),
}));
const slowSave = { started: 0, gate: Promise.resolve(), finish: () => {}, resultGate: Promise.resolve(), report: () => {} };

vi.mock('../infra/supabase', () => ({ supabase: { auth, from: vi.fn() } }));
vi.mock('../infra/mocks', () => ({ isMockMode: () => false }));
vi.mock('../features/charging-sessions', () => ({ ChargingHistory: () => null, SessionForm: () => null }));

const userId = MOCK_AUTH_SESSION.user.id;
const CHECKING = 'Checking your changes…';
const NOTE = 'Sign-out was stopped. Select Sign Out again when you’re done.';

const dayFromToday = (days: number): Date => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days));
};

/** Stores one tariff at the provider that all tests use. */
async function storeTariff(name: string, monthlyBaseFee: number, validTo: Date | null = null) {
  const createdAt = dayFromToday(-100);
  await db.charging_plans.add({
    id: `plan-${name}`, user_id: userId, provider_id: 'ionity', name, valid_from: createdAt, valid_to: validTo,
    ac_price_per_kwh: 39, dc_price_per_kwh: 49, monthly_base_fee: monthlyBaseFee, session_fee: 0,
    created_at: createdAt, updated_at: createdAt,
  });
}

/**
 * Delays saves before they reach the database. A lock on it would delay the
 * sign-out checks as well and hide that sign-out does not wait.
 */
function delaySaves() {
  const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
  vi.spyOn(db, 'transaction').mockImplementation(((...args: unknown[]) => {
    if (args[0] !== 'rw') return transaction(...args);
    slowSave.started += 1;
    return slowSave.gate.then(() => transaction(...args)).finally(() => slowSave.resultGate);
  }) as never);
}

function holdSaves() {
  slowSave.gate = new Promise((resolve) => { slowSave.finish = resolve; });
}

async function finishSave() {
  await act(async () => { slowSave.finish(); });
}

async function openTariffs(user: UserEvent) {
  render(<AuthProvider><App /></AuthProvider>);
  await user.click((await screen.findAllByRole('button', { name: 'Tariffs' }))[0]);
  await screen.findByRole('button', { name: 'Add tariff' });
}

/** Fills the form for a new tariff that starts today. */
async function fillNewTariff(user: UserEvent, monthlyBaseFee: string) {
  await user.click(screen.getByRole('button', { name: 'Add tariff' }));
  await user.type(await screen.findByLabelText(/tariff name/i), 'Power');
  await user.click(screen.getByRole('radio', { name: 'Ionity' }));
  fireEvent.change(screen.getByLabelText('AC Price'), { target: { value: '0,45' } });
  fireEvent.change(screen.getByLabelText('Monthly Base Fee'), { target: { value: monthlyBaseFee } });
}

/** Opens a form whose save is refused, because its dates overlap a retired tariff with a monthly fee. */
async function openNewTariff(user: UserEvent) {
  await storeTariff('Go', 599, dayFromToday(0));
  await openTariffs(user);
  await fillNewTariff(user, '9,99');
  pickDay(/^valid from/i, dayFromToday(-1));
}

async function openPriceEdit(user: UserEvent) {
  await storeTariff('Go', 0);
  await openTariffs(user);
  await user.click(await screen.findByRole('link', { name: 'Open tariff Ionity Go' }));
}

async function openPromotion(user: UserEvent) {
  await storeTariff('Go', 0);
  await openTariffs(user);
  await user.click(await screen.findByRole('button', { name: /tariff actions for ionity go/i }));
  await user.click(screen.getByRole('button', { name: /promotion/i }));
  pickDay(/^promo start/i, dayFromToday(1));
  pickDay(/^promo end/i, dayFromToday(2));
}

/** Picks a day in the shown or a neighboring month. */
function pickDay(label: RegExp, date: Date) {
  const day = date.toISOString().slice(0, 10);
  fireEvent.click(screen.getByRole('button', { name: label }));
  const shown = screen.getByTestId('date-picker-month').getAttribute('data-month')!;
  if (shown !== day.slice(0, 7)) {
    fireEvent.click(screen.getByRole('button', { name: shown < day.slice(0, 7) ? /next month/i : /previous month/i }));
  }
  fireEvent.click(screen.getByRole('button', { name: `Choose ${day.split('-').reverse().join('.')}` }));
  fireEvent.click(screen.queryByRole('button', { name: /apply/i }) ?? screen.getByRole('button', { name: /set date/i }));
}

/** Waits, because the closing dialog releases the page just after its content is gone. */
async function expectUsablePage() {
  await waitFor(() => {
    expect(document.querySelector('[inert]')).toBeNull();
    expect(document.body.style.overflow).toBe('');
  });
}

async function startSave(user: UserEvent, name: string) {
  const { started } = slowSave;
  await user.click(screen.getByRole('button', { name }));
  await waitFor(() => expect(slowSave.started).toBe(started + 1));
}

/** Selects the control of one layout. Both are on the page here, because jsdom applies no styles. */
async function selectSignOut(user: UserEvent, layout: 'mobile' | 'desktop' = 'desktop') {
  const control = screen.getAllByRole('button', { name: 'Sign Out' })[layout === 'mobile' ? 0 : 1];
  await user.click(control);
  return control;
}

/** Gives a sign-out that does not wait the time to go through. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

/**
 * Integration suite for signing out while a tariff is being saved.
 *
 * Runs the real shell, forms, sign-out checks and database, because the loss
 * and the overlapping dialogs came from how they follow each other.
 */
describe('App sign-out during a tariff save', () => {
  const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');

  beforeEach(async () => {
    vi.clearAllMocks();
    applyDeviceProfile('touch');
    window.history.replaceState(null, '', '/');
    vi.stubGlobal('scrollTo', vi.fn());
    slowSave.started = 0;
    slowSave.gate = Promise.resolve();
    slowSave.resultGate = Promise.resolve();
    await Promise.all([db.providers.clear(), db.charging_plans.clear(), db.sync_outbox.clear()]);
    const createdAt = dayFromToday(-100);
    await db.providers.add({ id: 'ionity', user_id: userId, name: 'Ionity', created_at: createdAt, updated_at: createdAt });
    delaySaves();
    auth.getSession.mockResolvedValue({ data: { session: MOCK_AUTH_SESSION }, error: null });
    auth.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    auth.signOut.mockResolvedValue({ error: null });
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
        processOutbox: async () => undefined,
      }),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
    else Reflect.deleteProperty(navigator, 'locks');
    if (originalScrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView);
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  });

  it('waits for a new tariff and then finds it among the unsynced changes', async () => {
    // Arrange
    const user = userEvent.setup();
    await openTariffs(user);
    await fillNewTariff(user, '0,00');
    holdSaves();
    await startSave(user, 'Save Tariff');

    // Act
    await selectSignOut(user);
    await settle();

    // Assert: Nothing was checked or signed out before the save ended.
    expect(screen.getByRole('dialog', { name: CHECKING })).toBeInTheDocument();
    expect(auth.signOut).not.toHaveBeenCalled();
    await finishSave();
    expect(await screen.findByRole('dialog', { name: 'You have unsynced changes' })).toBeInTheDocument();
    expect(await db.charging_plans.toArray()).toMatchObject([{ name: 'Power' }]);
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it.each(['mobile', 'desktop'] as const)('stops for the switch confirmation, which then is the only dialog (%s)', async (layout) => {
    // Arrange: The new tariff overlaps another one with a monthly fee.
    const user = userEvent.setup();
    await storeTariff('Go', 599);
    await openTariffs(user);
    await fillNewTariff(user, '9,99');
    holdSaves();
    await startSave(user, 'Save Tariff');
    const dialogsShown: string[][] = [];
    const observer = new MutationObserver(() => {
      dialogsShown.push(Array.from(document.querySelectorAll('[role="dialog"] h2'), ({ textContent }) => textContent));
    });

    // Act
    await selectSignOut(user, layout);
    observer.observe(document.body, { childList: true, subtree: true });
    await finishSave();
    const confirmation = await screen.findByRole('dialog', { name: 'Switch tariff?' });
    await settle();
    observer.disconnect();

    // Assert
    expect(dialogsShown.length).toBeGreaterThan(0);
    expect(dialogsShown.every((titles) => titles.length <= 1)).toBe(true);
    expect(screen.getAllByRole('dialog')).toEqual([confirmation]);
    expect(confirmation).toHaveAccessibleDescription(expect.stringContaining(NOTE));
    expect(within(confirmation).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.querySelector('main')?.closest('[inert]')).not.toBeNull();
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it.each([
    { save: 'Save Tariff', open: openNewTariff, input: ['Monthly Base Fee', '9,99'], error: /set “valid from” after/i },
    { save: 'Save current prices', open: openPriceEdit, input: ['AC Price', '0,55'], error: /changed/i },
    { save: 'Save promotion', open: openPromotion, input: ['AC Price', '0,25'], error: /changed/i },
  ])('stops for a failed save and keeps its input: $save', async ({ save, open, input: [label, value], error }) => {
    // Arrange
    const user = userEvent.setup();
    await open(user);
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    holdSaves();
    await startSave(user, save);
    // Another device changes the stored tariff before the save reaches the database.
    await act(async () => { await db.charging_plans.update('plan-Go', { ac_price_per_kwh: 41, updated_at: new Date() }); });

    // Act
    const control = await selectSignOut(user);
    await settle();
    expect(screen.getByRole('dialog', { name: CHECKING })).toBeInTheDocument();
    await finishSave();

    // Assert
    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(screen.getByLabelText(label)).toHaveValue(value);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await expectUsablePage();
    expect(control).toHaveFocus();
    await settle();
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it.each([
    { save: 'Save current prices', open: openPriceEdit },
    { save: 'Save promotion', open: openPromotion },
  ])('waits for a successful save and then finds it among the unsynced changes: $save', async ({ save, open }) => {
    // Arrange
    const user = userEvent.setup();
    await open(user);
    fireEvent.change(screen.getByLabelText('AC Price'), { target: { value: '0,25' } });
    holdSaves();
    await startSave(user, save);

    // Act
    await selectSignOut(user);
    await settle();
    expect(screen.getByRole('dialog', { name: CHECKING })).toBeInTheDocument();
    await finishSave();

    // Assert
    expect(await screen.findByRole('dialog', { name: 'You have unsynced changes' })).toBeInTheDocument();
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it('keeps the save going after Keep working and opens the confirmation without the note', async () => {
    // Arrange
    const user = userEvent.setup();
    await storeTariff('Go', 599);
    await openTariffs(user);
    await fillNewTariff(user, '9,99');
    holdSaves();
    await startSave(user, 'Save Tariff');
    await selectSignOut(user);

    // Act
    await user.click(screen.getByRole('button', { name: 'Keep working' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await finishSave();

    // Assert
    expect(await screen.findByRole('dialog', { name: 'Switch tariff?' })).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    await settle();
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it('waits again when Sign Out is selected again after Keep working', async () => {
    // Arrange
    const user = userEvent.setup();
    await storeTariff('Go', 599);
    await openTariffs(user);
    await fillNewTariff(user, '9,99');
    holdSaves();
    await startSave(user, 'Save Tariff');
    await selectSignOut(user);
    await user.click(screen.getByRole('button', { name: 'Keep working' }));

    // Act
    await selectSignOut(user);
    await settle();
    expect(screen.getByRole('dialog', { name: CHECKING })).toBeInTheDocument();
    await finishSave();

    // Assert
    expect(await screen.findByRole('dialog', { name: 'Switch tariff?' })).toHaveAccessibleDescription(expect.stringContaining(NOTE));
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it('returns to the save button after Cancel, and signs out only when asked again', async () => {
    // Arrange
    const user = userEvent.setup();
    await storeTariff('Go', 599);
    await openTariffs(user);
    await fillNewTariff(user, '9,99');
    holdSaves();
    await startSave(user, 'Save Tariff');
    await selectSignOut(user);
    await finishSave();

    // Act
    await user.click(within(await screen.findByRole('dialog', { name: 'Switch tariff?' })).getByRole('button', { name: 'Cancel' }));

    // Assert
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Tariff' })).toHaveFocus());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/tariff name/i)).toHaveValue('Power');
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    await expectUsablePage();
    await settle();
    expect(auth.signOut).not.toHaveBeenCalled();
    await selectSignOut(user);
    await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(1));
  });

  it('focuses the saved tariff after Switch, also without a connection', async () => {
    // Arrange
    const user = userEvent.setup();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await storeTariff('Go', 599);
    await openTariffs(user);
    await fillNewTariff(user, '9,99');
    holdSaves();
    await startSave(user, 'Save Tariff');
    await selectSignOut(user);
    await finishSave();

    // Act
    await user.click(await screen.findByRole('button', { name: 'Switch tariff' }));

    // Assert
    await waitFor(() => expect(screen.getByRole('link', { name: 'Open tariff Ionity Power' })).toHaveFocus());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await expectUsablePage();
    await settle();
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it('drops the note when the next save starts', async () => {
    // Arrange
    const user = userEvent.setup();
    await openNewTariff(user);
    holdSaves();
    await startSave(user, 'Save Tariff');
    await selectSignOut(user);
    await finishSave();
    expect(await screen.findByText(NOTE)).toBeInTheDocument();

    // Act: Save again without signing out.
    await user.click(screen.getByRole('button', { name: 'Save Tariff' }));

    // Assert
    await waitFor(() => expect(screen.queryByText(NOTE)).not.toBeInTheDocument());
    expect(await screen.findByText(/set “valid from” after/i)).toBeInTheDocument();
  });

  it('does not carry the note into a form opened later', async () => {
    // Arrange
    const user = userEvent.setup();
    await openNewTariff(user);
    holdSaves();
    await startSave(user, 'Save Tariff');
    await selectSignOut(user);
    await finishSave();
    expect(await screen.findByText(NOTE)).toBeInTheDocument();

    // Act
    await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
    await user.click(await screen.findByRole('button', { name: 'Add tariff' }));

    // Assert
    expect(await screen.findByRole('button', { name: 'Save Tariff' })).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it('continues sign-out when the save fails after its form was canceled', async () => {
    // Arrange: No form is left that could keep the input or explain a stopped sign-out.
    const user = userEvent.setup();
    await openNewTariff(user);
    holdSaves();
    await startSave(user, 'Save Tariff');
    await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);

    // Act
    await selectSignOut(user);
    await settle();
    expect(auth.signOut).not.toHaveBeenCalled();
    await finishSave();

    // Assert
    await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(1));
  });

  it('continues sign-out when the save needs the confirmation after the driver left Tariffs', async () => {
    // Arrange: The confirmation cannot open on another tab, so nothing would explain a stopped sign-out.
    const user = userEvent.setup();
    await storeTariff('Go', 599);
    await openTariffs(user);
    await fillNewTariff(user, '9,99');
    holdSaves();
    await startSave(user, 'Save Tariff');
    await user.click(screen.getAllByRole('button', { name: /sessions/i })[0]);

    // Act
    await selectSignOut(user);
    await settle();
    expect(auth.signOut).not.toHaveBeenCalled();
    await finishSave();

    // Assert
    await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(1));
  });

  it('scrolls to the note, because the save button is at the other end of a long form', async () => {
    // Arrange
    const user = userEvent.setup();
    const scrolledTo: (string | null)[] = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value(this: Element) { scrolledTo.push(this.textContent); },
    });
    await openNewTariff(user);
    holdSaves();
    await startSave(user, 'Save Tariff');

    // Act
    await selectSignOut(user);
    await finishSave();
    await screen.findByText(NOTE);

    // Assert
    expect(scrolledTo).toEqual([NOTE]);
  });

  it.each([
    { save: 'Save current prices', open: openPriceEdit, removed: 'before the save ends' },
    { save: 'Save current prices', open: openPriceEdit, removed: 'right before the save fails' },
    { save: 'Save promotion', open: openPromotion, removed: 'before the save ends' },
    { save: 'Save promotion', open: openPromotion, removed: 'right before the save fails' },
  ])('says why sign-out stopped when a sync removes the tariff $removed: $save', async ({ save, open, removed }) => {
    // Arrange
    const user = userEvent.setup();
    await open(user);
    fireEvent.change(screen.getByLabelText('AC Price'), { target: { value: '0,25' } });
    holdSaves();
    await startSave(user, save);
    await selectSignOut(user);

    // Act: The form disappears either before the save fails, or only afterwards.
    if (removed === 'before the save ends') {
      await act(async () => { await db.charging_plans.delete('plan-Go'); });
      await waitFor(() => expect(screen.queryByRole('button', { name: save, hidden: true })).not.toBeInTheDocument());
      await finishSave();
    } else {
      await act(async () => {
        void db.charging_plans.delete('plan-Go');
        slowSave.finish();
      });
    }

    // Assert
    await waitFor(() => expect(screen.queryByRole('button', { name: save, hidden: true })).not.toBeInTheDocument());
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    expect(screen.getByText('Tariff is no longer available')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await expectUsablePage();
    await settle();
    expect(screen.getAllByText(NOTE)).toHaveLength(1);
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it('continues sign-out when a canceled form was opened again before its save failed', async () => {
    // Arrange: The new form has nothing to do with the save that fails.
    const user = userEvent.setup();
    await openNewTariff(user);
    holdSaves();
    await startSave(user, 'Save Tariff');
    await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
    await user.click(await screen.findByRole('button', { name: 'Add tariff' }));

    // Act
    await selectSignOut(user);
    await settle();
    expect(auth.signOut).not.toHaveBeenCalled();
    await finishSave();

    // Assert
    await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it.each(['fails', 'succeeds'])('does not sign out a session that began during the wait when the save %s', async (outcome) => {
    // Arrange
    const user = userEvent.setup();
    if (outcome === 'fails') {
      await openNewTariff(user);
    } else {
      await openTariffs(user);
      await fillNewTariff(user, '0,00');
    }
    holdSaves();
    await startSave(user, 'Save Tariff');
    await selectSignOut(user);
    expect(screen.getByRole('dialog', { name: CHECKING })).toBeInTheDocument();

    // Act: The same account leaves and returns before React renders again.
    const emit = auth.onAuthStateChange.mock.calls[0][0];
    await act(async () => {
      emit('SIGNED_OUT', null);
      emit('SIGNED_IN', MOCK_AUTH_SESSION);
    });

    // Assert: The old request is gone at once, and the save cannot revive it.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await expectUsablePage();
    await finishSave();
    await settle();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(auth.signOut).not.toHaveBeenCalled();

    // A fresh request in the new session still works.
    await db.sync_outbox.clear();
    await selectSignOut(user);
    await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(1));
  });

  it('does not sign out a new session when the save ends before React renders it', async () => {
    // Arrange
    const user = userEvent.setup();
    // A failed save of a canceled form changes nothing on screen, so nothing makes React render sooner.
    await openNewTariff(user);
    slowSave.resultGate = new Promise((resolve) => { slowSave.report = resolve; });
    await startSave(user, 'Save Tariff');
    await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
    await selectSignOut(user);
    await settle();
    // The queue is read at once, so the checks could pass before React renders.
    vi.spyOn(db.sync_outbox, 'toArray').mockResolvedValue([]);

    // Act: The save reports back together with the change of session.
    const emit = auth.onAuthStateChange.mock.calls[0][0];
    emit('SIGNED_OUT', null);
    emit('SIGNED_IN', MOCK_AUTH_SESSION);
    slowSave.report();
    await settle();

    // Assert
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await expectUsablePage();
  });

  it('keeps the note when the confirmation of a second save replaces the first one', async () => {
    // Arrange: Cancel the form of a running save, then save another tariff that overlaps as well.
    const user = userEvent.setup();
    await storeTariff('Go', 599);
    await openTariffs(user);
    await fillNewTariff(user, '9,99');
    holdSaves();
    await startSave(user, 'Save Tariff');
    await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]);
    await fillNewTariff(user, '8,99');
    await startSave(user, 'Save Tariff');

    // Act
    await selectSignOut(user);
    await finishSave();
    await settle();

    // Assert
    const confirmation = screen.getByRole('dialog', { name: 'Switch tariff?' });
    expect(screen.getAllByRole('dialog')).toEqual([confirmation]);
    expect(confirmation).toHaveAccessibleDescription(expect.stringContaining(NOTE));
    expect(auth.signOut).not.toHaveBeenCalled();
  });
});
