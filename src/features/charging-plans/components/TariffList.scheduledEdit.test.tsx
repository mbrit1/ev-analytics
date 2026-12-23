import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { db, type ChargingPlan } from '../../../infra/db';
import { useAuth } from '../../auth';
import { addUtcDays, resolveEffectivePlanForDate } from '../model/logicalTariffs';
import {
  createSuccessorTariffVersion,
  getChargingPlanVersions,
  scheduleTemporaryPromotion,
} from '../services/planService';
import { TariffList } from './TariffList';

vi.mock('../../auth');

const identity = { userId: 'user-1', providerId: 'p1', name: 'Lidl' };
const now = new Date();
const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const promoEnd = addUtcDays(today, 9);
const resumeDate = addUtcDays(today, 10);
type FormState = React.ComponentProps<typeof TariffList>['tariffFormState'];

function Harness() {
  const [formState, setFormState] = useState<FormState>({ mode: 'closed' });
  return (
    <TariffList
      tariffFormState={formState}
      onCreateTariff={vi.fn()}
      getTariffEditHref={(key) => `#tariffs/edit/${encodeURIComponent(key)}`}
      onEditTariff={(logicalTariffKey, event) => {
        event.preventDefault();
        setFormState({ mode: 'edit', logicalTariffKey });
      }}
      onEditScheduledTariff={(logicalTariffKey, scheduledVersionId) => (
        setFormState({ mode: 'edit', logicalTariffKey, scheduledVersionId })
      )}
      tariffLocationHydration={{
        providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn(),
      }}
      onCloseForm={() => setFormState({ mode: 'closed' })}
      onSaveComplete={() => setFormState({ mode: 'closed' })}
      onRestorationComplete={vi.fn()}
    />
  );
}

const plansByStart = async (): Promise<ChargingPlan[]> => (
  (await db.charging_plans.toArray()).sort((left, right) => left.valid_from.getTime() - right.valid_from.getTime())
);

/**
 * Integration suite for editing scheduled tariff versions.
 *
 * Runs the real list, form, hook, and service against IndexedDB so routing the
 * edit to the wrong version or creating a duplicate cannot pass unnoticed.
 */
describe('TariffList scheduled tariff editing', () => {
  beforeEach(async () => {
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
    await scheduleTemporaryPromotion({
      ...identity, promoStart: today, promoEndInclusive: promoEnd,
      prices: { ac_price_per_kwh: 29, dc_price_per_kwh: 27, monthly_base_fee: 0, session_fee: 0 },
    });
    const [base, promotion, restoration] = await plansByStart();
    const queuedBefore = await db.sync_outbox.count();
    const user = userEvent.setup();
    render(<Harness />);

    // Act: Open the scheduled version from the card menu and change one price.
    await user.click(await screen.findByRole('button', { name: /tariff actions for lidl/i }));
    await user.click(screen.getByRole('button', { name: /edit scheduled tariff/i }));
    expect(await screen.findByLabelText('AC Price')).toHaveValue('0,39');
    expect(screen.getByLabelText('DC Price')).toHaveValue('0,49');
    fireEvent.change(screen.getByLabelText('AC Price'), { target: { value: '0,44' } });
    await user.click(screen.getByRole('button', { name: /save tariff/i }));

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
    await createSuccessorTariffVersion({
      ...identity, nextName: 'Lidl', effectiveFrom: resumeDate,
      prices: { ac_price_per_kwh: 45, monthly_base_fee: 0, session_fee: 0 },
    });
    const scheduled = (await plansByStart())[1];
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByRole('button', { name: /tariff actions for lidl/i }));
    await user.click(screen.getByRole('button', { name: /edit scheduled tariff/i }));
    fireEvent.change(await screen.findByLabelText('AC Price'), { target: { value: '0,51' } });

    // Act: Replace the row elsewhere (for example through sync), let the live query settle, then save.
    await db.charging_plans.put({
      ...scheduled, dc_price_per_kwh: 60, updated_at: new Date(scheduled.updated_at.getTime() + 1000),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await user.click(screen.getByRole('button', { name: /save tariff/i }));

    // Assert: The newer row survives and the user can see why and what to do.
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed since you opened it/i);
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,51');
    expect(await db.charging_plans.get(scheduled.id)).toMatchObject({ ac_price_per_kwh: 45, dc_price_per_kwh: 60 });
  });

  it('closes the editor once the scheduled version has started', async () => {
    // Arrange: Address a version that is already in effect as if it were scheduled.
    render(
      <TariffList
        tariffFormState={{ mode: 'edit', logicalTariffKey: 'p1::lidl', scheduledVersionId: 'base' }}
        onCreateTariff={vi.fn()} getTariffEditHref={() => '#'} onEditTariff={vi.fn()} onEditScheduledTariff={vi.fn()}
        tariffLocationHydration={{
          providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn(),
        }}
        onCloseForm={vi.fn()} onSaveComplete={vi.fn()} onRestorationComplete={vi.fn()}
      />,
    );

    // Assert: No writable form is offered for it.
    expect(await screen.findByText(/scheduled tariff is no longer available/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save tariff/i })).not.toBeInTheDocument();
  });
});
