import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { db, type ChargingPlan } from '../../../infra/db';
import { useAuth } from '../../auth';
import { addUtcDays, formatLongDisplayDate, formatUtcDate, resolveEffectivePlanForDate } from '../model/logicalTariffs';
import { snapshotTariffVersions } from '../model/tariffTimelineRules';
import { getChargingPlanVersions } from '../services/planService';
import * as timeline from '../services/tariffTimeline';
import { changeTariff } from '../services/tariffTimeline';
import { applyDeviceProfile } from '../../../test/deviceProfile';
import { TariffList } from './TariffList';

vi.mock('../../auth');

const identity = { userId: 'user-1', providerId: 'p1', name: 'Lidl' };
const now = new Date();
const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const promoEnd = addUtcDays(today, 9);
const resumeDate = addUtcDays(today, 10);
type FormState = React.ComponentProps<typeof TariffList>['tariffFormState'];

type RestorationRequest = React.ComponentProps<typeof TariffList>['restorationRequest'];

/** Coordinates the list and the editor like the app shell. */
function Harness() {
  const [formState, setFormState] = useState<FormState>({ mode: 'closed' });
  const [restorationRequest, setRestorationRequest] = useState<RestorationRequest>();
  const [completeRestoration] = useState(() => () => setRestorationRequest(undefined));
  return (
    <TariffList
      tariffFormState={formState}
      onCreateTariff={() => setFormState({ mode: 'create' })}
      getTariffEditHref={(key) => `#tariffs/edit/${encodeURIComponent(key)}`}
      onEditTariff={(logicalTariffKey, event) => {
        event.preventDefault();
        setFormState({ mode: 'edit', logicalTariffKey, target: { kind: 'default' } });
      }}
      onSwitchTariffPrices={(logicalTariffKey, target) => setFormState({ mode: 'edit', logicalTariffKey, target })}
      tariffLocationHydration={{
        providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn(),
      }}
      onCloseForm={() => setFormState({ mode: 'closed' })}
      onSaveComplete={(key) => {
        setFormState({ mode: 'closed' });
        setRestorationRequest({
          scrollY: 0, focusTariffKey: key, ...(key == null ? { focusAction: 'add-tariff' } : {}),
        });
      }}
      restorationRequest={restorationRequest}
      onRestorationComplete={completeRestoration}
    />
  );
}

const plansByStart = async (): Promise<ChargingPlan[]> => (
  (await db.charging_plans.toArray()).sort((left, right) => left.valid_from.getTime() - right.valid_from.getTime())
);

const openTariff = async () => ({ ...identity, openedVersions: snapshotTariffVersions(await plansByStart()) });

const openTariffAction = async (user: UserEvent, action: RegExp): Promise<void> => {
  await user.click(await screen.findByRole('button', { name: /tariff actions for lidl/i }));
  await user.click(screen.getByRole('button', { name: action }));
};

/** Opens the editor from the card, then other prices from its list. */
const openPrices = async (user: UserEvent, name: RegExp): Promise<void> => {
  await user.click(await screen.findByRole('link', { name: /open tariff lidl/i }));
  await user.click(within(await screen.findByRole('navigation', { name: 'Prices' })).getByRole('link', { name }));
};

/** Picks a day in the current or a neighboring month. */
const pickDay = (label: RegExp, date: Date): void => {
  const day = formatUtcDate(date);
  fireEvent.click(screen.getByRole('button', { name: label }));
  for (let month = 0; month < 2; month += 1) {
    const shown = screen.getByTestId('date-picker-month').getAttribute('data-month')!;
    if (shown === day.slice(0, 7)) break;
    fireEvent.click(screen.getByRole('button', { name: shown < day.slice(0, 7) ? /next month/i : /previous month/i }));
  }
  fireEvent.click(screen.getByRole('button', { name: `Choose ${day.split('-').reverse().join('.')}` }));
  fireEvent.click(screen.queryByRole('button', { name: /apply/i }) ?? screen.getByRole('button', { name: /set date/i }));
};

/**
 * Integration suite for editing and adding upcoming prices and for refused changes.
 *
 * Runs the real list, form, hook, and service against IndexedDB so routing the
 * edit to the wrong version, creating a duplicate, or saving over a tariff that
 * changed after it was opened cannot pass unnoticed.
 */
describe('TariffList with stored tariffs', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(async () => {
    applyDeviceProfile('touch');
    await Promise.all([db.providers.clear(), db.charging_plans.clear(), db.sync_outbox.clear()]);
    vi.mocked(useAuth).mockReturnValue({
      user: { id: 'user-1' } as never, session: null, loading: false, signIn: vi.fn(), signOut: vi.fn(),
    });
    const createdAt = addUtcDays(today, -100);
    await db.providers.add({ id: 'p1', user_id: 'user-1', name: 'Lidl', created_at: createdAt, updated_at: createdAt });
    await db.charging_plans.add({
      id: 'base', user_id: 'user-1', provider_id: 'p1', name: 'Lidl', valid_from: createdAt, valid_to: null,
      ac_price_per_kwh: 39, dc_price_per_kwh: 49, monthly_base_fee: 0, session_fee: 0,
      created_at: createdAt, updated_at: createdAt,
    });
  });

  it('edits the version that starts right after an active promotion without touching the promotion', async () => {
    // Arrange: Run a promotion that is active today and restores regular prices afterwards.
    await changeTariff({
      kind: 'add-promotion', tariff: await openTariff(), firstDay: today, lastDay: promoEnd,
      prices: { ac_price_per_kwh: 29, dc_price_per_kwh: 27, monthly_base_fee: 0, session_fee: 0 },
    });
    const [base, promotion, restoration] = await plansByStart();
    const queuedBefore = await db.sync_outbox.count();
    const user = userEvent.setup();
    render(<Harness />);

    // Act: Open the upcoming prices from the version list and change one price.
    await openPrices(user, /^upcoming/i);
    expect(await screen.findByLabelText('AC Price')).toHaveValue('0,39');
    expect(screen.getByLabelText('DC Price')).toHaveValue('0,49');
    fireEvent.change(screen.getByLabelText('AC Price'), { target: { value: '0,44' } });
    await user.click(screen.getByRole('button', { name: 'Save upcoming prices' }));

    // Assert: Only the scheduled row changes, and prices switch exactly at its start date.
    await waitFor(async () => expect((await db.charging_plans.get(restoration.id))?.ac_price_per_kwh).toBe(44));
    const after = await plansByStart();
    expect(after).toHaveLength(3);
    expect(after[0]).toEqual(base);
    expect(after[1]).toEqual(promotion);
    expect(after[2]).toMatchObject({ id: restoration.id, valid_from: resumeDate, valid_to: null, dc_price_per_kwh: 49 });
    const stored = await getChargingPlanVersions('user-1');
    expect(resolveEffectivePlanForDate(stored, promoEnd)?.ac_price_per_kwh).toBe(29);
    expect(resolveEffectivePlanForDate(stored, resumeDate)?.ac_price_per_kwh).toBe(44);
    expect(await db.sync_outbox.count()).toBe(queuedBefore + 1);
  });

  it('rejects a save based on values another change has since replaced and keeps the typed input', async () => {
    // Arrange: Open the editor for a manually scheduled successor.
    await changeTariff({
      kind: 'add-version', tariff: await openTariff(), validFrom: resumeDate, validTo: null,
      affiliation: undefined, notes: undefined,
      prices: { ac_price_per_kwh: 45, monthly_base_fee: 0, session_fee: 0 },
    });
    const scheduled = (await plansByStart())[1];
    const user = userEvent.setup();
    render(<Harness />);
    await openPrices(user, /^upcoming/i);
    fireEvent.change(await screen.findByLabelText('AC Price'), { target: { value: '0,51' } });

    // Act: Replace the row elsewhere (for example through sync), let the live query settle, then save.
    await db.charging_plans.put({
      ...scheduled, dc_price_per_kwh: 60, updated_at: new Date(scheduled.updated_at.getTime() + 1000),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await user.click(screen.getByRole('button', { name: 'Save upcoming prices' }));

    // Assert: The newer row survives and the user can see why and what to do.
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed since you opened it/i);
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,51');
    expect(await db.charging_plans.get(scheduled.id)).toMatchObject({ ac_price_per_kwh: 45, dc_price_per_kwh: 60 });
  });

  it('closes the editor once the upcoming prices have started', async () => {
    // Arrange: Address a version that is already in effect as if it were scheduled.
    render(
      <TariffList
        tariffFormState={{ mode: 'edit', logicalTariffKey: 'p1::lidl', target: { kind: 'upcoming', versionId: 'base' } }}
        onCreateTariff={vi.fn()} getTariffEditHref={() => '#'} onEditTariff={vi.fn()} onSwitchTariffPrices={vi.fn()}
        tariffLocationHydration={{
          providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn(),
        }}
        onCloseForm={vi.fn()} onSaveComplete={vi.fn()} onRestorationComplete={vi.fn()}
      />,
    );

    // Assert: No writable form is offered for it.
    expect(await screen.findByText(/upcoming prices are no longer available/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^save/i })).not.toBeInTheDocument();
  });

  it.each([
    ['editing current prices', 'Save current prices', async (user: UserEvent) => {
      await user.click(await screen.findByRole('link', { name: /open tariff lidl/i }));
      fireEvent.change(await screen.findByLabelText('AC Price'), { target: { value: '0,51' } });
    }],
    ['adding a promotion', 'Save promotion', async (user: UserEvent) => {
      await openTariffAction(user, /promotion/i);
      pickDay(/promo start/i, today);
      pickDay(/promo end/i, today);
    }],
    ['deleting', 'Delete tariff', (user: UserEvent) => openTariffAction(user, /delete/i)],
  ])('refuses %s when the tariff changed after it was opened', async (_name, confirmLabel, open) => {
    // Arrange: Open the form or confirmation from the list.
    const user = userEvent.setup();
    render(<Harness />);
    await open(user);

    // Act: Let a newer row arrive and reach the live query, then confirm.
    await db.charging_plans.update('base', { dc_price_per_kwh: 60, updated_at: today });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await user.click(screen.getByRole('button', { name: confirmLabel }));

    // Assert: The user is told, and only the newer row is stored.
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed since you opened it/i);
    expect(await plansByStart()).toMatchObject([{ id: 'base', ac_price_per_kwh: 39, dc_price_per_kwh: 60, valid_to: null }]);
    expect(await db.sync_outbox.count()).toBe(0);
  });

  it('lets the user correct overlapping prices from the message, even if other prices follow directly', async () => {
    // Arrange: Prices from today overlap the current ones, which end where a third version starts.
    const base = (await db.charging_plans.get('base'))!;
    await db.charging_plans.bulkPut([
      { ...base, valid_to: resumeDate },
      { ...base, id: 'overlapping', valid_from: today, valid_to: resumeDate },
      { ...base, id: 'following', valid_from: resumeDate },
    ]);
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByRole('link', { name: /open tariff lidl/i }));

    // Act: Save unchanged, then set the end date that the refusal asks for.
    await user.click(await screen.findByRole('button', { name: 'Save current prices' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      `set “Valid to” to ${formatLongDisplayDate(addUtcDays(today, -1))}`,
    );
    pickDay(/valid to/i, addUtcDays(today, -1));
    await user.click(screen.getByRole('button', { name: 'Save current prices' }));

    // Assert: The corrected end date is stored and queued.
    await waitFor(async () => expect((await db.charging_plans.get('base'))?.valid_to).toEqual(today));
    expect(await db.sync_outbox.count()).toBeGreaterThan(0);
  });

  it('can schedule prices across an empty future row without changing it', async () => {
    // Arrange
    const base = (await db.charging_plans.get('base'))!;
    await db.charging_plans.add({ ...base, id: 'empty', valid_from: resumeDate, valid_to: resumeDate });
    const user = userEvent.setup();
    render(<Harness />);

    // Act
    await openPrices(user, /add upcoming prices/i);
    pickDay(/valid from/i, resumeDate);
    await user.click(screen.getByRole('button', { name: 'Save upcoming prices' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      `This tariff already has a version starting on ${formatLongDisplayDate(resumeDate)}`,
    );
    expect(await db.sync_outbox.count()).toBe(0);
    pickDay(/valid from/i, promoEnd);
    await user.click(screen.getByRole('button', { name: 'Save upcoming prices' }));

    // Assert
    await waitFor(async () => expect((await db.charging_plans.get('base'))?.valid_to).toEqual(promoEnd));
    expect(await db.charging_plans.get('empty')).toEqual({ ...base, id: 'empty', valid_from: resumeDate, valid_to: resumeDate });
    expect(await db.sync_outbox.count()).toBe(2);
  });

  it('adds upcoming prices offline and ends the current ones the day before', async () => {
    // Arrange: Open the form for new prices of a tariff with only current ones.
    await db.charging_plans.update('base', { affiliation: 'Lidl Plus', notes: 'With the app' });
    const user = userEvent.setup();
    render(<Harness />);
    await openPrices(user, /add upcoming prices/i);

    // Act: Change one price, clear the notes, pick the start and save without a connection.
    expect(await screen.findByLabelText('AC Price')).toHaveValue('0,39');
    fireEvent.change(screen.getByLabelText('AC Price'), { target: { value: '0,44' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: '' } });
    pickDay(/valid from/i, resumeDate);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await user.click(screen.getByRole('button', { name: 'Save upcoming prices' }));

    // Assert: Both versions are stored and queued, the cleared note stays empty and the list is back.
    expect(await screen.findByRole('link', { name: /open tariff lidl/i })).toBeInTheDocument();
    const [base, added] = await plansByStart();
    expect(base).toMatchObject({ id: 'base', valid_to: resumeDate, notes: 'With the app' });
    expect(added).toMatchObject({
      name: 'Lidl', valid_from: resumeDate, valid_to: null, ac_price_per_kwh: 44, dc_price_per_kwh: 49, affiliation: 'Lidl Plus',
    });
    expect(added.notes).toBeUndefined();
    expect((await db.sync_outbox.toArray()).map(({ table_name }) => table_name)).toEqual(['charging_plans', 'charging_plans']);
  });

  it('edits and renames a tariff that has not started from its first upcoming prices', async () => {
    // Arrange: Keep only prices that start later, in two versions.
    const base = (await db.charging_plans.get('base'))!;
    await db.charging_plans.bulkPut([
      { ...base, valid_from: promoEnd, valid_to: resumeDate },
      { ...base, id: 'second', valid_from: resumeDate },
    ]);
    const user = userEvent.setup();
    render(<Harness />);

    // Act: Tap the card, change the name and a price, and save.
    await user.click(await screen.findByRole('link', { name: /open tariff lidl/i }));
    expect(await screen.findByRole('heading', { name: 'Upcoming prices' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/tariff name/i), { target: { value: 'eCharge' } });
    fireEvent.change(screen.getByLabelText('AC Price'), { target: { value: '0,44' } });
    await user.click(screen.getByRole('button', { name: 'Save upcoming prices' }));

    // Assert: Every version has the new name, and only the edited one has the new price.
    await waitFor(async () => expect(await plansByStart()).toMatchObject([
      { id: 'base', name: 'eCharge', ac_price_per_kwh: 44 },
      { id: 'second', name: 'eCharge', ac_price_per_kwh: 39 },
    ]));
  });

  it('can reuse the name of a tariff with no active days without copying its prices', async () => {
    // Arrange
    await db.charging_plans.update('base', { valid_from: promoEnd, valid_to: promoEnd });
    const user = userEvent.setup();
    render(<Harness />);

    // Act
    await user.click(await screen.findByRole('button', { name: /retired tariffs/i }));
    await user.click(screen.getByRole('button', { name: 'Create new from retired' }));

    // Assert
    expect(await screen.findByLabelText(/tariff name/i)).toHaveValue('Lidl');
    expect(screen.getByLabelText('AC Price')).toHaveValue('');
  });

  it('focuses the card of a retired tariff that was added again, not its old entry', async () => {
    // Arrange: The tariff ended yesterday.
    await db.charging_plans.update('base', { valid_to: today });
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByRole('button', { name: /retired tariffs/i }));

    // Act: Add it again under the same name.
    await user.click(screen.getByRole('button', { name: 'Create new from retired' }));
    await user.click(await screen.findByRole('button', { name: 'Save Tariff' }));

    // Assert: The same tariff is active again, and focus is on its card.
    const card = await screen.findByRole('link', { name: /open tariff lidl/i });
    await waitFor(() => expect(card).toHaveFocus());
  });

  describe('adding a paid tariff that reaches into the time of another one', () => {
    const lastDay = addUtcDays(today, -5);
    const start = addUtcDays(today, -10);
    const refusal = 'These dates overlap “Lidl Plus”, a retired tariff with a monthly base fee. '
      + `Set “Valid from” after ${formatLongDisplayDate(lastDay)}, or add the new tariff without a monthly base fee.`;

    const addPaidVersion = async (
      id: string, firstDay: Date, endsBefore: Date | null, name = 'Lidl Plus',
    ): Promise<void> => {
      const createdAt = addUtcDays(today, -100);
      await db.charging_plans.add({
        id, user_id: 'user-1', provider_id: 'p1', name, valid_from: firstDay, valid_to: endsBefore,
        ac_price_per_kwh: 29, monthly_base_fee: 499, session_fee: 0, created_at: createdAt, updated_at: createdAt,
      });
    };

    /** Fills the add form with a second paid tariff and saves it. */
    const addPaidTariff = async (user: UserEvent): Promise<void> => {
      await user.click(await screen.findByRole('button', { name: 'Add tariff' }));
      await user.type(await screen.findByLabelText(/tariff name/i), 'Lidl Pro');
      await user.click(await screen.findByRole('radio', { name: 'Lidl' }));
      pickDay(/valid from/i, start);
      fireEvent.change(screen.getByLabelText('AC Price'), { target: { value: '0,25' } });
      fireEvent.change(screen.getByLabelText('Monthly Base Fee'), { target: { value: '7,99' } });
      await user.click(screen.getByRole('button', { name: 'Save Tariff' }));
    };

    const addFromRetired = async (user: UserEvent): Promise<void> => {
      await user.click(await screen.findByRole('button', { name: /retired tariffs/i }));
      await user.click(screen.getByRole('button', { name: 'Create new from retired' }));
      const name = await screen.findByLabelText(/tariff name/i);
      await user.clear(name);
      await user.type(name, 'Lidl Pro');
      pickDay(/valid from/i, start);
      await user.click(screen.getByRole('button', { name: 'Save Tariff' }));
    };

    it.each([
      ['a new tariff', addPaidTariff],
      ['a tariff created from the retired one', addFromRetired],
    ])('refuses %s in the form instead of offering a switch from a retired tariff', async (_name, add) => {
      // Arrange: The paid tariff ended some days ago.
      await addPaidVersion('plus', addUtcDays(today, -50), addUtcDays(lastDay, 1));
      const storedBefore = await plansByStart();
      const user = userEvent.setup();
      render(<Harness />);

      // Act: Save a paid tariff that starts while the retired one applied.
      await add(user);

      // Assert: The form says what to do, keeps the input and stores nothing.
      expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
      expect(screen.queryByRole('dialog', { name: 'Switch tariff?' })).not.toBeInTheDocument();
      expect(screen.getByLabelText(/tariff name/i)).toHaveValue('Lidl Pro');
      expect(await plansByStart()).toEqual(storedBefore);
      expect(await db.sync_outbox.count()).toBe(0);
    });

    it('gives the same refusal when the retired tariff had several paid prices', async () => {
      // Arrange: The prices changed once before the tariff ended.
      const change = addUtcDays(today, -8);
      await addPaidVersion('plus', addUtcDays(today, -50), change);
      await addPaidVersion('plus-later', change, addUtcDays(lastDay, 1));
      const user = userEvent.setup();
      render(<Harness />);

      // Act: Save a paid tariff that reaches into both.
      await addPaidTariff(user);

      // Assert: The advice is the same, without naming a fee to remove.
      expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
      expect(await db.sync_outbox.count()).toBe(0);
    });

    it.each([
      ['a tariff retired earlier', addUtcDays(today, -50), addUtcDays(today, -8)],
      ['a current tariff', addUtcDays(lastDay, 1), null],
    ])('names the latest retired tariff when %s overlaps too', async (_name, otherStart, otherEnd) => {
      // Arrange: The other tariff is stored ahead of the retired one.
      await addPaidVersion('a-other', otherStart, otherEnd, 'Lidl Max');
      await addPaidVersion('plus', otherEnd ?? addUtcDays(today, -50), addUtcDays(lastDay, 1));
      const user = userEvent.setup();
      render(<Harness />);

      // Act: Save a paid tariff that reaches into both.
      await addPaidTariff(user);

      // Assert: The refusal is about the retired tariff that ended last.
      expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
      expect(screen.queryByRole('dialog', { name: 'Switch tariff?' })).not.toBeInTheDocument();
    });

    it('uses the stored last day when the tariff retires while Save waits', async () => {
      // Arrange: The form sees an ongoing tariff. Sync ends it before the add transaction starts.
      await addPaidVersion('plus', addUtcDays(today, -50), null);
      const save = changeTariff;
      vi.spyOn(timeline, 'changeTariff').mockImplementationOnce(async (change) => {
        await db.charging_plans.update('plus', { valid_to: addUtcDays(lastDay, 1) });
        return save(change);
      });
      const user = userEvent.setup();
      render(<Harness />);

      // Act
      await addPaidTariff(user);

      // Assert
      expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.getByLabelText(/tariff name/i)).toHaveValue('Lidl Pro');
      expect(await db.sync_outbox.count()).toBe(0);
    });

    it('confirms offline with the full timeline even when it first arrives during Save', async () => {
      // Arrange: Neither version was in the list when the driver submitted the form.
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const save = changeTariff;
      vi.spyOn(timeline, 'changeTariff').mockImplementationOnce(async (change) => {
        await addPaidVersion('plus', addUtcDays(today, -50), today);
        await addPaidVersion('later', today, null);
        await db.charging_plans.update('later', { monthly_base_fee: 0 });
        return save(change);
      });
      const user = userEvent.setup();
      render(<Harness />);
      await addPaidTariff(user);
      const dialog = await screen.findByRole('dialog', { name: 'Switch tariff?' });
      const later = await db.charging_plans.get('later');
      expect(dialog).not.toHaveTextContent('Retired tariffs');
      expect(await db.sync_outbox.count()).toBe(0);

      // Act
      await user.click(within(dialog).getByRole('button', { name: 'Switch tariff' }));

      // Assert: Confirmation can only succeed if it saw both versions.
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect((await db.charging_plans.get('plus'))?.valid_to).toEqual(start);
      expect(await db.charging_plans.get('later')).toEqual(later);
      expect(await db.sync_outbox.count()).toBe(2);
    });

    it('keeps the proposal stable after an edit and lets the driver cancel, review and save again', async () => {
      // Arrange
      await addPaidVersion('plus', addUtcDays(today, -50), today);
      await addPaidVersion('later', today, null);
      await db.charging_plans.update('later', { monthly_base_fee: 0 });
      const user = userEvent.setup();
      render(<Harness />);
      await addPaidTariff(user);
      const dialog = await screen.findByRole('dialog', { name: 'Switch tariff?' });
      const description = 'Later prices for Lidl Plus stay unchanged.';
      await db.charging_plans.update('later', { updated_at: today, notes: 'New details' });
      const before = await plansByStart();

      // Act
      await user.click(within(dialog).getByRole('button', { name: 'Switch tariff' }));

      // Assert: The offer is still the one the driver opened.
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(/cancel and review the switch/i);
      expect(dialog).toHaveTextContent(description);
      expect(await plansByStart()).toEqual(before);
      expect(await db.sync_outbox.count()).toBe(0);
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      const save = screen.getByRole('button', { name: 'Save Tariff' });
      expect(save).toHaveFocus();
      expect(screen.getByLabelText(/tariff name/i)).toHaveValue('Lidl Pro');
      expect(screen.getByLabelText('Monthly Base Fee')).toHaveValue('7,99');
      expect(await plansByStart()).toEqual(before);
      expect(await db.sync_outbox.count()).toBe(0);

      // Act: A fresh Save captures the changed timeline.
      await user.click(save);
      await user.click(await screen.findByRole('button', { name: 'Switch tariff' }));

      // Assert
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect((await db.charging_plans.get('plus'))?.valid_to).toEqual(start);
      expect((await db.charging_plans.get('later'))?.notes).toBe('New details');
      expect(await db.sync_outbox.count()).toBe(2);
    });

    it.each([
      ['the last day passes', /tariff has ended.*cancel and review the dates/i],
      ['another fee starts', /cancel and review the dates/i],
    ] as const)('explains why the switch failed when %s', async (scenario, message) => {
      // Arrange
      vi.useFakeTimers({ toFake: ['Date'], now: today });
      try {
        await addPaidVersion('plus', addUtcDays(today, -50), addUtcDays(today, 1));
        const user = userEvent.setup();
        render(<Harness />);
        await addPaidTariff(user);
        const dialog = await screen.findByRole('dialog', { name: 'Switch tariff?' });
        if (scenario === 'the last day passes') vi.setSystemTime(addUtcDays(today, 1));
        else await addPaidVersion('max', addUtcDays(today, 1), null, 'Max');
        const before = await plansByStart();

        // Act
        await user.click(within(dialog).getByRole('button', { name: 'Switch tariff' }));

        // Assert
        expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
        expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();
        expect(await plansByStart()).toEqual(before);
        expect(await db.sync_outbox.count()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('names an existing fee conflict outside the proposed dates when the resulting timeline is invalid', async () => {
      // Arrange: Max conflicts with the part of Plus that the switch would keep.
      await addPaidVersion('plus', addUtcDays(today, -50), null);
      await addPaidVersion('max', addUtcDays(today, -30), start, 'Max');
      const user = userEvent.setup();
      render(<Harness />);
      await addPaidTariff(user);
      const dialog = await screen.findByRole('dialog', { name: 'Switch tariff?' });
      const before = await plansByStart();

      // Act
      await user.click(within(dialog).getByRole('button', { name: 'Switch tariff' }));

      // Assert
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        `“Max” already has a monthly base fee from ${formatLongDisplayDate(addUtcDays(today, -30))}`,
      );
      expect(await plansByStart()).toEqual(before);
      expect(await db.sync_outbox.count()).toBe(0);
    });

    it('still offers a switch from a tariff whose last day is today', async () => {
      // Arrange: The paid tariff applies for the last time today.
      await addPaidVersion('plus', addUtcDays(today, -50), addUtcDays(today, 1));
      const user = userEvent.setup();
      render(<Harness />);

      // Act: Save a paid tariff that starts before today.
      await addPaidTariff(user);

      // Assert: The switch is offered.
      expect(await screen.findByRole('dialog', { name: 'Switch tariff?' })).toHaveTextContent('Lidl Plus');
    });
  });

  describe('removing upcoming prices', () => {
    const addUpcoming = async () => {
      await changeTariff({
        kind: 'add-version', tariff: await openTariff(), validFrom: resumeDate, validTo: null,
        affiliation: undefined, notes: undefined, prices: { ac_price_per_kwh: 45, monthly_base_fee: 0, session_fee: 0 },
      });
      return (await plansByStart())[1];
    };

    it('removes them offline, continues the current prices and returns to the tariff', async () => {
      // Arrange: Open prices that were never synced, and type into them.
      const upcoming = await addUpcoming();
      const user = userEvent.setup();
      render(<Harness />);
      await openPrices(user, /^upcoming/i);
      fireEvent.change(await screen.findByLabelText('AC Price'), { target: { value: '0,51' } });

      // Act: Remove them.
      await user.click(screen.getByRole('button', { name: 'Remove upcoming prices' }));
      expect(screen.getByText('The current prices will continue with no end date.')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Remove prices' }));

      // Assert: The unsaved price is gone too, without another question.
      await waitFor(() => expect(screen.getByRole('link', { name: /open tariff lidl/i })).toHaveFocus());
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(await db.charging_plans.get('base')).toMatchObject({ valid_to: null, ac_price_per_kwh: 39 });
      expect(await db.charging_plans.get(upcoming.id)).toMatchObject({ ac_price_per_kwh: 45, deleted_at: expect.any(Date) });
      expect((await db.sync_outbox.orderBy('id').toArray()).map(({ action }) => action)).toEqual(['UPDATE', 'INSERT', 'DELETE', 'UPDATE']);
    });

    it('shows and focuses the tariff among the retired ones when its other prices have ended', async () => {
      // Arrange: The earlier prices ended yesterday, and the upcoming ones follow a gap.
      const base = (await db.charging_plans.get('base'))!;
      await db.charging_plans.bulkPut([
        { ...base, valid_to: today }, { ...base, id: 'upcoming', valid_from: resumeDate },
      ]);
      const user = userEvent.setup();
      render(<Harness />);
      await user.click(await screen.findByRole('link', { name: /open tariff lidl/i }));

      // Act: Remove the upcoming prices.
      await user.click(await screen.findByRole('button', { name: 'Remove upcoming prices' }));
      await user.click(screen.getByRole('button', { name: 'Remove prices' }));

      // Assert: Focus is on the tariff, not on the button that would add it again.
      const retired = await screen.findByRole('region', { name: 'Retired tariffs' });
      await waitFor(() => expect(within(retired).getByRole('heading', { name: 'Lidl' })).toHaveFocus());
    });

    it('deletes a tariff without other prices and focuses the page action', async () => {
      // Arrange: The tariff has not started.
      await db.charging_plans.update('base', { valid_from: resumeDate });
      const user = userEvent.setup();
      render(<Harness />);
      await user.click(await screen.findByRole('link', { name: /open tariff lidl/i }));

      // Act: Delete it from the editor.
      await user.click(await screen.findByRole('button', { name: 'Delete tariff' }));
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete tariff' }));

      // Assert: No card is left to focus.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Add tariff' })).toHaveFocus());
      expect(await screen.findByText('No Tariffs Yet')).toBeInTheDocument();
      expect((await db.charging_plans.get('base'))?.deleted_at).toEqual(expect.any(Date));
    });

    it('explains the old address of removed prices', async () => {
      // Arrange: Remove upcoming prices.
      const upcoming = await addUpcoming();
      await changeTariff({ kind: 'remove-upcoming', tariff: await openTariff(), versionId: upcoming.id });

      // Act: Open their address again.
      render(
        <TariffList
          tariffFormState={{ mode: 'edit', logicalTariffKey: 'p1::lidl', target: { kind: 'upcoming', versionId: upcoming.id } }}
          onCreateTariff={vi.fn()} getTariffEditHref={() => '#'} onEditTariff={vi.fn()} onSwitchTariffPrices={vi.fn()}
          tariffLocationHydration={{ providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn() }}
          onCloseForm={vi.fn()} onSaveComplete={vi.fn()} onRestorationComplete={vi.fn()}
        />,
      );

      // Assert: The page says so and offers no form.
      expect(await screen.findByText('Upcoming prices are no longer available')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^save/i })).not.toBeInTheDocument();
    });
  });
});
