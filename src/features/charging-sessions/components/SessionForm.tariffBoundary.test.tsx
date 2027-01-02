import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionForm } from './SessionForm';
import {
  saveSession,
  type SaveSessionRequest,
} from '../services/sessionService';
import { db, type ChargingPlan, type ChargingSession } from '../../../infra/db';
import { useAuth } from '../../auth';
import { getActivePlanSelectionAt, setActivePlanSelection } from '../../charging-plans';

vi.mock('../../auth', () => ({
  useAuth: vi.fn(),
}));

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`);

function buildVersion(overrides: Partial<ChargingPlan>): ChargingPlan {
  return {
    id: 'version',
    user_id: 'user-1',
    provider_id: 'boundary-provider',
    name: 'Boundary Tariff',
    valid_from: utc('2026-01-01'),
    valid_to: null,
    monthly_base_fee: 0,
    session_fee: 0,
    created_at: utc('2026-01-01'),
    updated_at: utc('2026-01-01'),
    ...overrides,
  };
}

const predecessor = buildVersion({
  id: 'predecessor',
  valid_to: utc('2026-07-01'),
  ac_price_per_kwh: 40,
  dc_price_per_kwh: 50,
  roaming_ac_price_per_kwh: 60,
  roaming_dc_price_per_kwh: 70,
  monthly_base_fee: 1199,
  session_fee: 25,
});

const successor = buildVersion({
  id: 'successor',
  valid_from: utc('2026-07-01'),
  ac_price_per_kwh: 45,
  dc_price_per_kwh: 37,
  roaming_ac_price_per_kwh: 66,
  roaming_dc_price_per_kwh: 88,
  monthly_base_fee: 599,
  session_fee: 35,
});

const otherTariff = buildVersion({
  id: 'other-tariff',
  name: 'Other Tariff',
  dc_price_per_kwh: 55,
});

// Prices are literals so that no expectation depends on how the form looks them up.
const rates = [
  { label: 'Domestic AC', chargingType: 'AC', context: 'standard', shown: ['0,40', '0,45'], cents: [40, 45] },
  { label: 'Domestic DC', chargingType: 'DC', context: 'standard', shown: ['0,50', '0,37'], cents: [50, 37] },
  { label: 'Roaming AC', chargingType: 'AC', context: 'roaming', shown: ['0,60', '0,66'], cents: [60, 66] },
  { label: 'Roaming DC', chargingType: 'DC', context: 'roaming', shown: ['0,70', '0,88'], cents: [70, 88] },
] as const;

// Each total is ten times the price plus the version's session fee.
const dates = [
  { day: '2026-06-30', version: predecessor, versionIndex: 0, totals: [425, 525, 625, 725] },
  { day: '2026-07-01', version: successor, versionIndex: 1, totals: [485, 405, 695, 915] },
  { day: '2026-07-02', version: successor, versionIndex: 1, totals: [485, 405, 695, 915] },
] as const;

/**
 * Test suite for session pricing across a tariff version boundary.
 *
 * Runs the form against the real local database and persistence services, so the
 * stored rate, total, and fee snapshot are verified independently of the tariff
 * card. The process runs east of UTC, where local and UTC days differ. Also covers
 * saves whose tariff or selection another tab changes in the meantime.
 */
describe('SessionForm tariff version boundary', () => {
  const originalTimeZone = process.env.TZ;

  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

  beforeAll(() => {
    process.env.TZ = 'Europe/Berlin';
    // jsdom does not implement scrolling.
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  afterAll(() => {
    process.env.TZ = originalTimeZone;
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  });

  function mockAccount(id: string, ownerSignal?: AbortSignal) {
    vi.mocked(useAuth).mockReturnValue({
      user: { id } as NonNullable<ReturnType<typeof useAuth>['user']>,
      ownerSignal,
      loading: false,
      session: null,
      signIn: vi.fn(),
      signOut: vi.fn(),
    });
  }

  beforeEach(async () => {
    mockAccount('user-1');
    await Promise.all(db.tables.map((table) => table.clear()));
    await db.providers.add({
      id: 'boundary-provider',
      user_id: 'user-1',
      name: 'Boundary Provider',
      created_at: utc('2026-01-01'),
      updated_at: utc('2026-01-01'),
    });
    await db.charging_plans.bulkAdd([predecessor, successor]);
  });

  /**
   * Submits the form once its live tariff data has loaded and returns the request.
   * `beforeSave` can operate the loaded form first.
   */
  async function submit(
    initialValues: Partial<ChargingSession>,
    beforeSave?: () => void,
  ): Promise<SaveSessionRequest> {
    const onSubmit = vi.fn<(request: SaveSessionRequest) => Promise<void>>();
    onSubmit.mockResolvedValue(undefined);
    const view = render(
      <SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={initialValues} />,
    );
    await waitFor(() => expect(screen.getByLabelText(/provider/i)).toHaveValue('boundary-provider'));
    await screen.findByRole('option', { name: 'Boundary Tariff' });
    // Save stays disabled until providers and tariffs have loaded.
    const save = screen.getByRole('button', { name: /save session/i });
    await waitFor(() => expect(save).toBeEnabled());
    beforeSave?.();
    fireEvent.click(save);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    view.unmount();
    return onSubmit.mock.calls[0][0];
  }

  const newSessionValues = (
    day: string,
    chargingType: 'AC' | 'DC',
    context: 'standard' | 'roaming',
  ): Partial<ChargingSession> => ({
    session_mode: 'plan',
    session_timestamp: new Date(`${day}T12:00:00`),
    provider_id: 'boundary-provider',
    charging_type: chargingType,
    pricing_context: context,
    kwh_billed: 10,
  });

  it.each(dates.flatMap((date) => rates.map((rate, rateIndex) => ({ ...date, ...rate, rateIndex }))))(
    'saves the clicked $label rate of the version effective on $day',
    async ({ day, version, versionIndex, totals, label, chargingType, context, shown, cents, rateIndex }) => {
      // Arrange: Open the form on another rate, so that the click has to change it.
      const other = rates[(rateIndex + 1) % rates.length];
      const values = newSessionValues(day, other.chargingType, other.context);

      // Act and Assert: Click the rate, check what it shows, then persist the request locally.
      const request = await submit(values, () => {
        const radio = screen.getByRole('radio', { name: new RegExp(label, 'i') });
        fireEvent.click(radio);
        expect(radio).toHaveAttribute('aria-checked', 'true');
        expect(radio).toHaveTextContent(`${shown[versionIndex]}`);
      });
      await saveSession(request);

      // Assert: The stored and queued rows agree on rate, snapshot, total and fees.
      const price = cents[versionIndex];
      const receipt = {
        tariff_plan_id: version.id,
        charging_type: chargingType,
        pricing_context: context,
        applied_price_per_kwh: price,
        applied_session_fee: version.session_fee,
        applied_monthly_base_fee: version.monthly_base_fee,
        price_snapshot: { label: 'Boundary Provider Boundary Tariff', kWhPrice: price, sessionFee: version.session_fee },
        total_cost: totals[rateIndex],
      };
      expect(await db.sessions.get(request.session.id)).toMatchObject({ session_timestamp: utc(day), ...receipt });
      const uploads = await db.sync_outbox.filter((entry) => entry.table_name === 'sessions').toArray();
      expect(uploads).toHaveLength(1);
      expect(uploads[0].payload).toMatchObject(receipt);
    },
  );

  it('keeps the old price when a stored session is edited after the successor took effect', async () => {
    // Arrange: Persist a session priced by the predecessor.
    const created = await submit(newSessionValues('2026-06-30', 'DC', 'standard'));
    await saveSession(created);
    const stored = (await db.sessions.get(created.session.id))!;

    // Act: Edit only the billed energy, keeping the pricing identity.
    const request = await submit({ ...stored, kwh_billed: 20 });
    await saveSession(request);

    // Assert: The historical reference and snapshot are not repriced.
    expect(await db.sessions.get(stored.id)).toMatchObject({
      tariff_plan_id: 'predecessor',
      applied_price_per_kwh: 50,
      applied_monthly_base_fee: 1199,
      price_snapshot: stored.price_snapshot,
      total_cost: 20 * 50 + 25,
    });
  });

  it.each(['change account', 'leave form', 'leave form then sign out'] as const)(
    'commits a pending local save only for an uninterrupted account (%s)',
    async (action) => {
      // Arrange: keep another writer ahead of the save while the form is submitting.
      const owner = new AbortController();
      if (action !== 'change account') mockAccount('user-1', owner.signal);
      const initialValues = newSessionValues('2026-06-29', 'DC', 'standard');
      const onSubmit = vi.fn(saveSession);
      const form = () => <SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={initialValues} />;
      const { rerender, unmount } = render(form());
      const save = screen.getByRole('button', { name: /save session/i });
      await waitFor(() => expect(save).toBeEnabled());
      const writer = db.backendDB().transaction('provider_plan_selections', 'readwrite');
      const selections = writer.objectStore('provider_plan_selections');
      let hold = true;
      function keepWriterOpen() {
        if (hold) selections.count().onsuccess = keepWriterOpen;
      }
      keepWriterOpen();

      // Act: change account or navigate away after validation has handed off the save.
      try {
        fireEvent.click(save);
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
        expect(save).toBeDisabled();
        if (action === 'change account') {
          mockAccount('user-2');
          rerender(form());
          expect(screen.getByLabelText(/provider/i)).toHaveValue('');
        } else {
          unmount();
          if (action === 'leave form then sign out') owner.abort();
        }
      } finally {
        await act(async () => {
          hold = false;
          await new Promise<void>((resolve) => { writer.oncomplete = () => resolve(); });
        });
      }

      // Assert: navigation leaves the save intact, an account switch cancels every write.
      if (action === 'leave form') {
        await waitFor(() => expect(onSubmit).toHaveResolvedTimes(1));
        expect(await db.sessions.count()).toBe(1);
        expect(await db.provider_plan_selections.count()).toBe(1);
        expect(await db.sync_outbox.count()).toBe(2);
        return;
      }
      await expect(onSubmit.mock.results[0].value).rejects.toThrow();
      if (action === 'change account') {
        expect(await screen.findByRole('alert')).toHaveTextContent(/active account changed/i);
        expect(save).toBeEnabled();
      }
      expect(await db.sessions.count()).toBe(0);
      expect(await db.provider_plan_selections.count()).toBe(0);
      expect(await db.sync_outbox.count()).toBe(0);
    },
  );

  it.each(['new', 'edit'] as const)(
    'stores and queues the current tariff selection when it changes during submission (%s)',
    async (mode) => {
      // Arrange: An earlier session leaves an open selection that the form can reuse.
      const day = '2026-06-29';
      await saveSession(await submit(newSessionValues('2026-06-01', 'DC', 'standard')));
      let initialValues = newSessionValues(day, 'DC', 'standard');
      if (mode === 'edit') {
        const created = await submit(initialValues);
        await saveSession(created);
        initialValues = (await db.sessions.get(created.session.id))!;
      }

      // Another tab selects a different tariff from a date in between while this form submits.
      // The starts differ because equal starts are ordered by random ID.
      const onSubmit = vi.fn(async (request: SaveSessionRequest) => {
        await db.charging_plans.add(otherTariff);
        await setActivePlanSelection({
          userId: 'user-1',
          providerId: 'boundary-provider',
          tariffPlanId: otherTariff.id,
          validFrom: utc('2026-06-15'),
          priceSnapshot: { label: 'Other Tariff', kWhPrice: 55, sessionFee: 0 },
        });
        await saveSession(request);
      });
      render(<SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={initialValues} />);
      const save = screen.getByRole('button', { name: /save session/i });
      await waitFor(() => expect(save).toBeEnabled());
      if (mode === 'edit') {
        fireEvent.click(screen.getByRole('radio', { name: /roaming dc/i }));
      }

      // Act: Submit the form into the real save.
      fireEvent.click(save);
      await waitFor(() => expect(onSubmit).toHaveResolvedTimes(1));
      await waitFor(() => expect(save).toBeEnabled());

      // Assert: The session and its queued upload use the selection that now covers the date.
      const { id } = onSubmit.mock.calls[0][0].session;
      const current = await getActivePlanSelectionAt('boundary-provider', 'user-1', utc(day));
      const session = await db.sessions.get(id);
      expect(session?.tariff_plan_id).toBe('predecessor');
      expect(session?.plan_selection_id).toBe(current?.id);
      expect(current?.tariff_plan_id).toBe('predecessor');
      const uploads = await db.sync_outbox
        .filter((entry) => entry.table_name === 'sessions' && (entry.payload as ChargingSession).id === id)
        .sortBy('id');
      expect(uploads.at(-1)?.payload).toMatchObject({ plan_selection_id: current?.id });
    },
  );

  describe('when another tab deletes the tariff during submission', () => {
    const gapMessage = 'No tariff version applies on the selected date';

    /** Fills in a session, then deletes its tariff between the submission and the real save. */
    async function submitWhileTariffIsDeleted() {
      const onSubmit = vi.fn(async (request: SaveSessionRequest) => {
        await db.charging_plans.update('predecessor', { deleted_at: utc('2026-07-10') });
        await saveSession(request);
      });
      const initialValues = { ...newSessionValues('2026-06-29', 'DC', 'standard'), notes: 'Row 3' };
      render(<SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={initialValues} />);
      const save = screen.getByRole('button', { name: /save session/i });
      await waitFor(() => expect(save).toBeEnabled());
      const plan = screen.getByRole('combobox', { name: /plan/i });
      if (!(plan as HTMLSelectElement).disabled) {
        fireEvent.change(plan, { target: { value: 'boundary-provider::boundary tariff' } });
      }

      fireEvent.click(save);
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(save).toBeEnabled());
      // The live tariff data drops the deleted version.
      await waitFor(() => expect(screen.queryByRole('option', { name: 'Boundary Tariff' })).not.toBeInTheDocument());
    }

    async function expectRefusal() {
      const message = screen.getByText(gapMessage);
      const plan = screen.getByRole('combobox', { name: /plan/i });
      expect(plan).toHaveAttribute('aria-invalid', 'true');
      expect(plan).toHaveAttribute('aria-describedby', message.id);
      expect(screen.getByLabelText(/kwh billed/i)).toHaveValue('10');
      expect(screen.getByLabelText(/^notes$/i)).toHaveValue('Row 3');
      expect(await db.sessions.count()).toBe(0);
      expect(await db.provider_plan_selections.count()).toBe(0);
      expect(await db.sync_outbox.count()).toBe(0);
    }

    it('keeps the message until the user chooses the only other tariff', async () => {
      // Arrange: without the later version, the deletion removes the whole tariff.
      await db.charging_plans.delete('successor');
      await db.charging_plans.add(otherTariff);

      // Act
      await submitWhileTariffIsDeleted();

      // Assert: the user has to choose the other tariff, which has a different price.
      await expectRefusal();
      const plan = screen.getByRole('combobox', { name: /plan/i });
      expect(plan).toHaveValue('');
      expect(plan).toBeEnabled();
      expect(plan).toHaveFocus();

      // Act: choose it and save again.
      fireEvent.change(plan, { target: { value: 'boundary-provider::other tariff' } });
      expect(screen.queryByText(gapMessage)).not.toBeInTheDocument();
      // A field that is disabled while in use loses the keyboard focus.
      expect(plan).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: /save session/i }));

      // Assert
      await waitFor(async () => expect(await db.sessions.toArray()).toEqual([
        expect.objectContaining({ tariff_plan_id: 'other-tariff', applied_price_per_kwh: 55, notes: 'Row 3' }),
      ]));
    });

    it.each(['date', 'pricing source'])('still requires a tariff after confirming the unchanged %s', async (field) => {
      // Arrange: the refused tariff has disappeared and only a differently priced one remains.
      await db.charging_plans.delete('successor');
      await db.charging_plans.add(otherTariff);
      await submitWhileTariffIsDeleted();
      const plan = screen.getByRole('combobox', { name: /plan/i });
      expect(plan).toHaveValue('');

      // Act: confirm the current choice without changing what tariffs apply.
      if (field === 'date') {
        fireEvent.click(screen.getByRole('button', { name: /date/i }));
        fireEvent.click(screen.getByRole('button', { name: /set date/i }));
      } else {
        const source = screen.getByRole('radio', { name: 'Charging Plan' });
        expect(source).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(source);
      }

      // Assert: the refusal remains and another save cannot accept the replacement price.
      expect(plan).toHaveValue('');
      await expectRefusal();
      fireEvent.click(screen.getByRole('button', { name: /save session/i }));
      await screen.findByText('Plan is required');
      expect(await db.sessions.count()).toBe(0);
      expect(await db.provider_plan_selections.count()).toBe(0);
      expect(await db.sync_outbox.count()).toBe(0);
    });

    it('does not select the only other tariff when the user saves again without choosing', async () => {
      // Arrange
      await db.charging_plans.delete('successor');
      await db.charging_plans.add(otherTariff);
      await submitWhileTariffIsDeleted();

      // Act: press Save twice more; the first press replaces the refusal with a required error.
      const save = screen.getByRole('button', { name: /save session/i });
      fireEvent.click(save);
      await screen.findByText('Plan is required');
      await waitFor(() => expect(save).toBeEnabled());
      fireEvent.click(save);
      await waitFor(() => expect(save).toBeEnabled());

      // Assert: the plan still waits for a choice and nothing was saved at another price.
      const plan = screen.getByRole('combobox', { name: /plan/i });
      expect(plan).toHaveValue('');
      expect(plan).toBeEnabled();
      expect(await db.sessions.count()).toBe(0);
    });

    it('focuses the Provider field when the provider has no other tariff to choose', async () => {
      // Arrange and act: the provider has only one tariff on this date, so its Plan field is disabled.
      await submitWhileTariffIsDeleted();

      // Assert
      await expectRefusal();
      expect(screen.getByRole('combobox', { name: /plan/i })).toBeDisabled();
      const provider = screen.getByRole('combobox', { name: /provider/i });
      expect(provider).toHaveFocus();
      expect(provider).toHaveAttribute('aria-describedby', screen.getByText(gapMessage).id);
    });

    it.each(['before', 'during'] as const)(
      'keeps the message on every attempt to reprice a session whose tariff was deleted %s the save',
      async (moment) => {
        // Arrange: change the rate of a stored session. Without the later version, the
        // deletion removes the whole tariff. Two others remain, so none is selected instead.
        await db.charging_plans.delete('successor');
        const created = await submit(newSessionValues('2026-06-29', 'DC', 'standard'));
        await saveSession(created);
        await db.charging_plans.bulkAdd([
          otherTariff,
          buildVersion({ id: 'third-tariff', name: 'Third Tariff', dc_price_per_kwh: 65 }),
        ]);
        const stored = (await db.sessions.get(created.session.id))!;
        const deleteTariff = () => db.charging_plans.update('predecessor', { deleted_at: utc('2026-07-10') });
        const onSubmit = vi.fn(async (request: SaveSessionRequest) => {
          await deleteTariff();
          await saveSession(request);
        });
        render(<SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={stored} />);
        const save = screen.getByRole('button', { name: /save session/i });
        await waitFor(() => expect(save).toBeEnabled());
        fireEvent.click(screen.getByRole('radio', { name: /roaming dc/i }));
        const plan = screen.getByRole('combobox', { name: /plan/i });
        if (moment === 'before') {
          await deleteTariff();
          await waitFor(() => expect(plan).toHaveValue('historical::predecessor'));
        }

        for (let attempt = 1; attempt <= 2; attempt += 1) {
          // Act
          save.focus();
          fireEvent.click(save);
          await waitFor(() => expect(plan).toHaveFocus());
          await waitFor(() => expect(save).toBeEnabled());
          await waitFor(() => expect(plan).toHaveValue('historical::predecessor'));

          // Assert
          expect(screen.getByText(gapMessage)).toBeInTheDocument();
          expect(await db.sessions.toArray()).toEqual([stored]);
        }
      },
    );

    it('refuses a repricing edit without switching it to the only other tariff', async () => {
      // Arrange: a stored session whose tariff another tab deletes while its rate is changed.
      await db.charging_plans.delete('successor');
      const created = await submit(newSessionValues('2026-06-29', 'DC', 'standard'));
      await saveSession(created);
      await db.charging_plans.add(otherTariff);
      const stored = (await db.sessions.get(created.session.id))!;
      const queued = await db.sync_outbox.count();
      const onSubmit = vi.fn(async (request: SaveSessionRequest) => {
        await db.charging_plans.update('predecessor', { deleted_at: utc('2026-07-10') });
        await saveSession(request);
      });
      render(<SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={stored} />);
      const save = screen.getByRole('button', { name: /save session/i });
      await waitFor(() => expect(save).toBeEnabled());
      fireEvent.click(screen.getByRole('radio', { name: /roaming dc/i }));

      // Act
      fireEvent.click(save);
      await waitFor(() => expect(screen.getByRole('combobox', { name: /plan/i })).toHaveValue('historical::predecessor'));

      // Assert: the session keeps its stored tariff in the form and in the database.
      expect(await screen.findByText(gapMessage)).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: /plan/i })).toHaveFocus();
      expect(await db.sessions.toArray()).toEqual([stored]);
      expect(await db.sync_outbox.count()).toBe(queued);
    });
  });

  it.each(['new', 'stored'])('can save a %s session as soon as Save is enabled', async (kind) => {
    // Arrange: Open the form while its tariffs are still loading.
    const onSubmit = vi.fn<(request: SaveSessionRequest) => Promise<void>>().mockResolvedValue(undefined);
    const newValues = newSessionValues('2026-06-30', 'DC', 'standard');
    const initialValues = kind === 'new' ? newValues : (await submit(newValues)).session;
    render(<SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={initialValues} />);
    const save = screen.getByRole<HTMLButtonElement>('button', { name: /save session/i });
    expect(save).toBeDisabled();

    // Act: Click the moment they have loaded, before React has run any later effects.
    await new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (save.disabled) return;
        observer.disconnect();
        fireEvent.click(save);
        resolve();
      });
      observer.observe(save, { attributes: true });
    });

    // Assert: The tariff on show was already selected.
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].session).toMatchObject({ tariff_plan_id: 'predecessor' });
  });
});
