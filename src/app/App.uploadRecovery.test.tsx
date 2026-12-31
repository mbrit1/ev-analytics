import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareSession, saveSession } from '../features/charging-sessions';
import { createSyncOutboxEntry, db, type SyncOutbox } from '../infra/db';
import { MOCK_AUTH_SESSION } from '../infra/mocks/mockAuth';
import App from './App';
import { applyDeviceProfile } from '../test/deviceProfile';

const api = vi.hoisted(() => ({ from: vi.fn(), getSession: vi.fn(), getUser: vi.fn() }));
vi.mock('../infra/supabase', () => ({ supabase: { from: api.from, auth: api } }));
// Every tariff write stays real. A test can hold one back before it starts.
const holdTariffWrite = vi.hoisted(() => vi.fn(async () => {}));
// eslint-disable-next-line boundaries/feature-public-api -- Holds the tariff write that callers inside the feature import directly.
vi.mock('../features/charging-plans/services/tariffTimeline', async importOriginal => {
  const original = await importOriginal<{ changeTariff: (change: unknown) => Promise<void> }>();
  return {
    ...original,
    changeTariff: async (change: unknown) => {
      await holdTariffWrite();
      await original.changeTariff(change);
    },
  };
});
vi.mock('../features/auth', () => ({
  useAuth: () => ({ user: MOCK_AUTH_SESSION.user, session: MOCK_AUTH_SESSION, loading: false }),
}));

const owner = MOCK_AUTH_SESSION.user.id;
const timestamp = new Date('2026-06-01');
const receipt = prepareSession({
  user_id: owner, session_mode: 'ad_hoc', session_timestamp: timestamp,
  charging_type: 'AC', billing_provider_name: 'Local', kwh_billed: 10,
  ad_hoc_pricing: { pricePerKwh: 59 }, notes: 'private payload',
});
const failure = { retry_count: 2, last_attempt_at: timestamp, last_error: 'secret-backend bearer:private-key' };
function provider(id: string, extra: Partial<SyncOutbox> = {}): SyncOutbox {
  return {
    ...createSyncOutboxEntry('providers', 'INSERT', {
      id, user_id: owner, name: 'Private name', created_at: timestamp, updated_at: timestamp,
    }, timestamp),
    ...failure, ...extra,
  };
}

/** Exercise the real banner, runtime, local receipt and exact replay against synthetic I/O. */
describe('upload recovery', () => {
  const upsert = vi.fn();
  const select = vi.fn();
  const lock = vi.fn();
  const online = () => vi.spyOn(navigator, 'onLine', 'get');
  const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');

  beforeEach(async () => {
    applyDeviceProfile('touch');
    await db.sync_outbox.clear();
    await db.sessions.clear();
    await db.providers.clear();
    await db.charging_plans.clear();
    vi.clearAllMocks();
    lock.mockImplementation((_name, _options, run) => run());
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: lock } });
    api.getSession.mockResolvedValue({ data: { session: MOCK_AUTH_SESSION }, error: null });
    api.getUser.mockResolvedValue({ data: { user: MOCK_AUTH_SESSION.user }, error: null });
    select.mockResolvedValue({ data: [], error: null });
    upsert.mockResolvedValue({ error: null });
    api.from.mockReturnValue({ select, upsert });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/');
    if (locks) Object.defineProperty(navigator, 'locks', locks);
    else Reflect.deleteProperty(navigator, 'locks');
  });

  /** Queues a provider conflict that the review can resolve. */
  const stageResolvableConflict = async () => {
    const staged = {
      id: 'typed', name: 'Synthetic provider', user_id: owner, created_at: timestamp, updated_at: timestamp,
    };
    await db.providers.add(staged);
    await db.sync_outbox.add(provider('typed', { payload: staged, failure_kind: 'provider-name-conflict' }));
    api.from.mockImplementation((table: string) => {
      const data = table === 'providers' ? [{ ...staged, id: 'canonical' }] : [];
      const query = Object.assign(Promise.resolve({ data, error: null }), { eq: () => query, is: () => query });
      return { select: () => query, upsert };
    });
    return staged;
  };

  it('keeps the first failure quiet, skips early reconnect and enables one ordinary retry only after backoff', async () => {
    // Arrange
    vi.useFakeTimers({ toFake: ['Date'], now: timestamp });
    await saveSession({ session: receipt, mode: 'new' });
    await db.sync_outbox.toCollection().modify({ ...failure, retry_count: 1, next_attempt_at: new Date(+timestamp + 300) });
    const connection = online().mockReturnValue(false);
    render(<App />);
    await waitFor(() => expect(lock).toHaveBeenCalledOnce());
    await lock.mock.results[0].value;
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
    expect(screen.queryByText(/uploads failed/i)).toBeNull();
    expect(await screen.findByText('Offline. Changes saved on this device may still be unsent. In private browsing, keep this tab open until sync finishes.')).toBeVisible();

    // Act: Reconnect just before the deadline. The display timer must never start a pass.
    vi.setSystemTime(+timestamp + 200);
    connection.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(lock).toHaveBeenCalledTimes(2));
    await lock.mock.results[1].value;
    expect(upsert).not.toHaveBeenCalled();
    expect(await db.sync_outbox.count()).toBe(1);
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
    vi.setSystemTime(+timestamp + 300);
    const retry = await screen.findByRole('button', { name: 'Retry sync' });
    expect(lock).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/only on this device/i)).toHaveTextContent('In private browsing, keep this tab open until sync finishes.');
    let finish!: (value: { error: null }) => void;
    upsert.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    retry.focus();
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => expect(upsert).toHaveBeenCalledOnce());
    expect(retry).toHaveFocus();
    expect(await db.sync_outbox.count()).toBe(1);
    finish({ error: null });

    // Assert
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull());
    expect(screen.getByRole('main')).toHaveFocus();
    expect(lock).toHaveBeenCalledTimes(3);
    expect(upsert).toHaveBeenCalledOnce();
    expect(await db.sync_outbox.count()).toBe(0);
    expect(await db.sessions.get(receipt.id)).toEqual(receipt);
    expect(document.body).not.toHaveTextContent(/secret-backend|private-key|private payload/);
  });

  it('exposes a delayed retry without scheduling it, even after another failed request', async () => {
    // Arrange
    vi.useFakeTimers({ toFake: ['Date'], now: timestamp });
    await saveSession({ session: receipt, mode: 'new' });
    await db.sync_outbox.toCollection().modify({ ...failure, next_attempt_at: new Date(+timestamp + 400) });
    upsert.mockResolvedValue({ error: { message: failure.last_error } });
    render(<App />);
    // Let startup finish while the clock is still inside backoff.
    await waitFor(() => expect(lock).toHaveBeenCalledOnce());
    await lock.mock.results[0].value;
    expect(upsert).not.toHaveBeenCalled();
    expect(await screen.findByText(/waiting alone/i)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();

    // Act
    vi.setSystemTime(+timestamp + 400);
    const retry = await screen.findByRole('button', { name: 'Retry sync' });
    retry.focus();
    fireEvent.click(retry);

    // Assert
    await waitFor(async () => expect((await db.sync_outbox.toArray())[0].retry_count).toBe(3));
    expect(await screen.findByText(/waiting alone/i)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Upload delayed' })).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
    expect(document.body).not.toHaveTextContent(/secret-backend|private-key|private payload/);
    expect(upsert).toHaveBeenCalledOnce();
  });

  it('stays quiet offline after the first retry delay ends but still warns after repeated failures', async () => {
    // Arrange: The delay is over, but no pass has tried again.
    vi.useFakeTimers({ toFake: ['Date'], now: timestamp });
    await saveSession({ session: receipt, mode: 'new' });
    await db.sync_outbox.toCollection().modify({ ...failure, retry_count: 1, next_attempt_at: timestamp });
    online().mockReturnValue(false);
    lock.mockResolvedValue(undefined);

    // Act
    render(<App />);

    // Assert
    expect(await screen.findByText('Offline. Changes saved on this device may still be unsent. In private browsing, keep this tab open until sync finishes.')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Upload recovery' })).toBeNull();

    // Act: A second failure is no longer an initial transient one.
    await db.sync_outbox.toCollection().modify({ retry_count: 2 });

    // Assert
    expect(await screen.findByRole('heading', { name: 'Uploads pending' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
  });

  it('offers retry for a receipt that was never tried because an earlier upload failed again', async () => {
    // Arrange: The first receipt is due again and fails, which ends the pass before the second.
    vi.useFakeTimers({ toFake: ['Date'], now: timestamp });
    await saveSession({ session: receipt, mode: 'new' });
    await db.sync_outbox.toCollection().modify({ ...failure, retry_count: 1, next_attempt_at: timestamp });
    await saveSession({ session: { ...receipt, id: 'stranded' }, mode: 'new' });
    upsert.mockResolvedValueOnce({ error: { message: failure.last_error } });
    render(<App />);
    expect(await screen.findByText(/waiting alone/i)).toBeVisible();
    expect(upsert).toHaveBeenCalledOnce();

    // Act
    fireEvent.click(await screen.findByRole('button', { name: 'Retry sync' }));

    // Assert: Only the second receipt uploads. The first keeps its delay.
    await waitFor(async () => expect(await db.sync_outbox.count()).toBe(1));
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1][0]).toMatchObject({ id: 'stranded' });
    expect((await db.sync_outbox.toArray())[0]).toMatchObject({ payload: { id: receipt.id }, retry_count: 2 });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull());
    expect(screen.getByRole('heading', { name: 'Upload delayed' })).toBeVisible();
  });

  it('preserves typed review behind another failure and cancellation leaves both entries intact', async () => {
    // Arrange
    const user = userEvent.setup();
    const staged = {
      id: 'typed', name: 'Synthetic provider', user_id: owner, created_at: timestamp, updated_at: timestamp,
    };
    await db.providers.add(staged);
    await db.sync_outbox.bulkAdd([
      provider('legacy'), provider('typed', { payload: staged, failure_kind: 'provider-name-conflict' }),
    ]);
    const before = await db.sync_outbox.toArray();
    render(<App />);

    // Act
    const review = await screen.findByRole('button', { name: 'Review provider conflict' });
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
    await waitFor(() => expect(lock).toHaveBeenCalledOnce());
    await lock.mock.results[0].value;
    select.mockReturnValueOnce({
      is: async () => ({ data: [{ ...staged, id: 'canonical' }], error: null }),
    }).mockReturnValueOnce({ eq: async () => ({ data: [], error: null }) });
    await user.click(review);
    await screen.findByRole('button', { name: 'Use existing provider' });
    await user.keyboard('{Escape}');

    // Assert
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(review).toHaveFocus();
    expect(await db.providers.get(staged.id)).toEqual(staged);
    expect(await db.sync_outbox.toArray()).toEqual(before);
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each([
    { how: 'success', target: 'the page', connected: true },
    { how: 'a lost connection', target: 'the banner heading', connected: false },
  ])('moves focus to $target when $how has removed the review button', async ({ connected }) => {
    // Arrange: Open the review of a conflict that can be resolved.
    const user = userEvent.setup();
    const connection = online().mockReturnValue(true);
    await stageResolvableConflict();
    render(<App />);
    const review = await screen.findByRole('button', { name: 'Review provider conflict' });
    await user.click(review);
    const confirm = await screen.findByRole('button', { name: 'Use existing provider' });

    // Act: The button disappears behind the dialog, and then the dialog closes.
    if (connected) {
      await user.click(confirm);
      await screen.findByText('Provider conflict resolved');
    } else {
      connection.mockReturnValue(false);
      act(() => { window.dispatchEvent(new Event('offline')); });
    }
    await waitFor(() => expect(review).not.toBeInTheDocument());
    const focusMain = vi.spyOn(screen.getByRole('main', { hidden: true }), 'focus');
    await user.click(screen.getByRole('button', { name: connected ? 'Done' : 'Cancel' }));

    // Assert: The driver continues where the button was.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(connected ? screen.getByRole('main') : screen.getByRole('heading', { name: 'Some uploads failed' })).toHaveFocus();
    // jsdom cannot scroll. The page is taller than the screen, so focusing it would lose the driver's place.
    expect(focusMain.mock.calls).toEqual(connected ? [[{ preventScroll: true }]] : []);
  });

  it('shows one banner after switching between pages', async () => {
    // Arrange
    const user = userEvent.setup();
    await db.sync_outbox.add(provider('conflict', { failure_kind: 'provider-name-conflict' }));
    render(<App />);
    await screen.findByRole('heading', { name: 'Some uploads failed' });

    // Act
    await user.click(screen.getAllByRole('button', { name: /tariffs/i })[0]);
    await screen.findByRole('region', { name: 'Tariffs list' });

    // Assert
    expect(screen.getAllByRole('heading', { name: 'Some uploads failed' })).toHaveLength(1);
  });

  it('moves focus to the banner heading after a canceled review that replaced a tariff dialog', async () => {
    // Arrange: A tariff confirmation is open while a conflict waits for review.
    const user = userEvent.setup();
    const staged = await stageResolvableConflict();
    await db.charging_plans.add({
      id: 'plan', user_id: owner, provider_id: staged.id, name: 'Flex', valid_from: timestamp, valid_to: null,
      ac_price_per_kwh: 39, monthly_base_fee: 0, session_fee: 0, created_at: timestamp, updated_at: timestamp,
    });
    window.history.replaceState({}, '', '#tariffs');
    const { container } = render(<App />, { reactStrictMode: true });
    const review = await screen.findByRole('button', { name: 'Review provider conflict' });
    await user.click(await screen.findByRole('button', { name: /^tariff actions for/i }));
    await user.click(await screen.findByRole('button', { name: 'Delete tariff' }));
    await screen.findByRole('dialog', { name: 'Delete tariff?' });

    const backgroundMutations: MutationRecord[] = [];
    const background = new MutationObserver(records => backgroundMutations.push(...records));
    background.observe(container, { attributes: true, attributeFilter: ['inert'] });
    background.observe(document.body, { attributes: true, attributeFilter: ['style'] });
    const pageFocus = vi.fn();
    container.addEventListener('focusin', pageFocus);

    // Act: The review takes over. The next focus inside the page should come only after Cancel.
    fireEvent.click(review);
    await screen.findByRole('button', { name: 'Use existing provider' });
    backgroundMutations.push(...background.takeRecords());
    background.disconnect();
    container.removeEventListener('focusin', pageFocus);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(backgroundMutations).toHaveLength(0);
    expect(pageFocus).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');

    // Assert
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Some uploads failed' })).toHaveFocus();
    expect(container).not.toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('');
  });

  it.each([
    { how: 'succeeds', failure: undefined, lastDay: expect.any(Date) },
    { how: 'fails', failure: new Error('Could not retire tariff.'), lastDay: null },
  ])('hands a pending tariff write over to recovery when it $how', async ({ failure, lastDay }) => {
    // Arrange: A retirement is being saved while a conflict waits for review.
    const user = userEvent.setup();
    const staged = await stageResolvableConflict();
    await db.charging_plans.add({
      id: 'plan', user_id: owner, provider_id: staged.id, name: 'Flex', valid_from: timestamp, valid_to: null,
      ac_price_per_kwh: 39, monthly_base_fee: 0, session_fee: 0, created_at: timestamp, updated_at: timestamp,
    });
    let settle!: () => void;
    const settled = new Promise<void>((resolve, reject) => { settle = () => (failure ? reject(failure) : resolve()); });
    holdTariffWrite.mockClear().mockReturnValueOnce(settled);
    window.history.replaceState({}, '', '#tariffs');
    const { container } = render(<App />, { reactStrictMode: true });
    const review = await screen.findByRole('button', { name: 'Review provider conflict' });
    await user.click(await screen.findByRole('button', { name: /^tariff actions for/i }));
    await user.click(await screen.findByRole('button', { name: 'Retire tariff' }));
    const retirement = await screen.findByRole('dialog', { name: 'Retire tariff?' });
    await user.click(within(retirement).getByRole('button', { name: 'Retire tariff' }));

    // Act: The review is requested during the write, which then settles.
    fireEvent.click(review);
    await waitFor(() => expect(holdTariffWrite).toHaveBeenCalledOnce());
    expect(screen.getAllByRole('dialog')).toEqual([retirement]);
    expect(retirement).toHaveFocus();
    expect(container).toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('hidden');

    const backgroundMutations: MutationRecord[] = [];
    const background = new MutationObserver(records => backgroundMutations.push(...records));
    background.observe(container, { attributes: true, attributeFilter: ['inert'] });
    background.observe(document.body, { attributes: true, attributeFilter: ['style'] });
    const pageFocus = vi.fn();
    container.addEventListener('focusin', pageFocus);
    await act(async () => settle());

    // Assert: Recovery takes over without the page becoming reachable in between.
    const recovery = await screen.findByRole('dialog', { name: 'Resolve provider conflict' });
    await waitFor(() => expect(within(recovery).getByRole('button', { name: 'Cancel' })).toHaveFocus());
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: 'Retire tariff?' })).toBeNull();
    backgroundMutations.push(...background.takeRecords());
    background.disconnect();
    container.removeEventListener('focusin', pageFocus);
    expect(backgroundMutations).toHaveLength(0);
    expect(pageFocus).not.toHaveBeenCalled();
    expect((await db.charging_plans.get('plan'))?.valid_to).toEqual(lastDay);

    // Act
    await user.keyboard('{Escape}');

    // Assert: Only now is the page restored.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Some uploads failed' })).toHaveFocus();
    expect(container).not.toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('');
  });

  it('shows both useful actions for mixed failures and rechecks the owner before retry', async () => {
    // Arrange
    const independentId = await db.sync_outbox.bulkAdd([
      provider('conflict', { failure_kind: 'provider-name-conflict' }),
      provider('independent', { next_attempt_at: new Date(Date.now() + 60_000) }),
    ]);
    render(<App />);
    await screen.findByText(/waiting alone/i);
    await waitFor(() => expect(lock).toHaveBeenCalledOnce());
    await lock.mock.results[0].value;
    await db.sync_outbox.update(independentId, { next_attempt_at: timestamp });
    const retry = await screen.findByRole('button', { name: 'Retry sync' });
    expect(screen.getByRole('button', { name: 'Review provider conflict' })).toBeVisible();
    api.getSession.mockResolvedValueOnce({ data: { session: { user: { id: 'foreign' } } }, error: null });

    // Act
    fireEvent.click(retry);
    await screen.findByText(/couldn’t request sync/i);

    // Assert
    expect(lock).toHaveBeenCalledOnce();
    expect(upsert).not.toHaveBeenCalled();
    expect(await db.sync_outbox.count()).toBe(2);
    expect(document.body).not.toHaveTextContent(/foreign|independent|secret-backend|Private name/);
  });

  it('keeps ownership uncertainty private and does not offer a provider action', async () => {
    // Arrange
    const row = provider('foreign-provider', { failure_kind: 'provider-name-conflict' });
    row.payload.user_id = 'foreign-owner';
    await db.sync_outbox.add(row);

    // Act
    render(<App />);
    await screen.findByText('Unable to check uploads');

    // Assert
    expect(screen.queryByRole('button', { name: 'Review provider conflict' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
    expect(document.body).not.toHaveTextContent(/foreign|secret-backend|Private name|synced/i);
  });

  it('keeps a missing receipt out of manual retry', async () => {
    // Arrange
    await saveSession({ session: receipt, mode: 'new' });
    await db.sessions.delete(receipt.id);
    await db.sync_outbox.toCollection().modify({ ...failure, next_attempt_at: timestamp });

    // Act
    render(<App />);
    await screen.findByText(/its upload is blocked/i);

    // Assert
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
    expect(upsert).not.toHaveBeenCalled();
    expect(await db.sync_outbox.count()).toBe(1);
    expect(document.body).not.toHaveTextContent(/saved locally|private payload|secret-backend/);
  });

  it('keeps offline saves behind a generic terminal boundary and never offers retry for later work', async () => {
    // Arrange
    online().mockReturnValue(false);
    await saveSession({ session: receipt, mode: 'new' });
    await db.sync_outbox.toCollection().modify(failure);
    render(<App />);
    await screen.findByText(/later uploads/i);

    // Act
    const second = { ...receipt, id: 'later', notes: 'offline' };
    await saveSession({ session: second, mode: 'new' });
    await waitFor(() => expect(lock).toHaveBeenCalledTimes(2));
    await lock.mock.results[1].value;

    // Assert
    expect(await db.sessions.get(second.id)).toEqual(second);
    expect(await db.sync_outbox.count()).toBe(2);
    expect(upsert).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
    expect(document.body).not.toHaveTextContent(/secret-backend|private-key/);
  });

  it('allows a local recheck after an unreadable queue without starting sync or disclosing the error', async () => {
    // Arrange
    const read = vi.spyOn(db.sync_outbox, 'toArray').mockRejectedValue(new Error('private database details'));
    render(<App />);
    const check = await screen.findByRole('button', { name: 'Check again' });
    expect(document.body).not.toHaveTextContent(/private database|saved locally|synced/i);
    let complete!: (rows: SyncOutbox[]) => void;
    read.mockReturnValueOnce(new Promise<SyncOutbox[]>(resolve => { complete = resolve; }) as ReturnType<typeof db.sync_outbox.toArray>);

    // Act
    check.focus();
    fireEvent.click(check);
    await screen.findByText('Checking uploads…');
    expect(check).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(check);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockRestore();
    complete([]);

    // Assert
    await waitFor(() => expect(screen.queryByText(/unable to check uploads/i)).toBeNull());
    expect(lock).toHaveBeenCalledOnce();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('keeps a failed download separate from upload failures', async () => {
    // Arrange
    await db.sessions.put(receipt);
    select.mockResolvedValue({ data: null, error: { message: 'secret-backend' } });

    // Act
    render(<App />);

    // Assert
    await screen.findByText(/sessions couldn’t be refreshed/i);
    expect(screen.queryByRole('button', { name: 'Retry sync' })).toBeNull();
    expect(document.body).not.toHaveTextContent(/uploads failed|saved locally|secret-backend/);
  });
});
