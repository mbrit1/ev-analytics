import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { db, type ChargingPlan, type ChargingSession } from '../../../infra/db';
import { supabase } from '../../../infra/supabase';
import { TariffList } from '../../charging-plans';
import { initialSync } from './syncEngine';

vi.mock('../../auth', () => ({ useAuth: () => ({ user: { id: 'owner' } }) }));
vi.mock('../../../infra/supabase', () => ({ supabase: { from: vi.fn() } }));

function openEditor() {
  const saved = vi.fn();
  const view = render(
    <TariffList
      tariffFormState={{ mode: 'edit', logicalTariffKey: 'provider::standard', target: { kind: 'default' } }}
      tariffLocationHydration={{ providers: { status: 'ready' }, chargingPlans: { status: 'ready' }, onRetry: vi.fn() }}
      onCreateTariff={vi.fn()} getTariffEditHref={() => '#'} onEditTariff={vi.fn()} onSwitchTariffPrices={vi.fn()}
      onCloseForm={vi.fn()} onSaveComplete={saved} onRestorationComplete={vi.fn()}
    />,
  );
  return async (field: string, value: string) => {
    fireEvent.change(await screen.findByLabelText(field), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Save current prices' }));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    view.unmount();
  };
}

/** Exercises offline saves and the reopened editor against durable local data and a stale server. */
describe('tariff refresh', () => {
  it('keeps the offline rate in the editor and the next save without repricing a past charge', async () => {
    // Arrange: An existing receipt and the remote version both use the original 35 cents.
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    onTestFinished(() => scroll.mockRestore());
    const start = new Date('2025-01-01T00:00:00Z');
    const provider = { id: 'provider', user_id: 'owner', name: 'Example', created_at: start, updated_at: start };
    const plan: ChargingPlan = {
      id: 'version', user_id: 'owner', provider_id: provider.id, name: 'Standard',
      valid_from: start, valid_to: null, created_at: start, updated_at: start,
      ac_price_per_kwh: 35, dc_price_per_kwh: 50, monthly_base_fee: 0, session_fee: 0,
    };
    const receipt: ChargingSession = {
      id: 'receipt', user_id: 'owner', session_mode: 'plan', provider_id: provider.id, tariff_plan_id: plan.id,
      provider_name_snapshot: provider.name, charging_plan_name_snapshot: plan.name,
      session_timestamp: start, created_at: start, updated_at: start, charging_type: 'AC', kwh_billed: 10,
      applied_ac_price_per_kwh: 35, applied_session_fee: 0, price_snapshot: { label: 'Standard', kWhPrice: 35 },
      total_cost: 350,
    };
    await db.providers.add(provider);
    await db.charging_plans.add(plan);
    await db.sessions.add(receipt);

    // Act and Assert: Save without network access, reload, then receive the old tariff.
    const save = openEditor();
    await save('AC Price', '0,40');
    expect(supabase.from).not.toHaveBeenCalled();
    const pending = await db.sync_outbox.toArray();
    expect(pending).toMatchObject([{ action: 'UPDATE', payload: { ac_price_per_kwh: 40 } }]);
    db.close();
    await db.open();
    vi.mocked(supabase.from).mockImplementation((table: string) => ({
      select: async () => ({ data: table === 'charging_plans' ? [plan] : [], error: null }),
    }) as unknown as ReturnType<typeof supabase.from>);
    expect((await initialSync({ userId: 'owner' })).charging_plans.status).toBe('ready');

    // Assert: The refresh keeps the queued edit and the editor shows its rate.
    expect(await db.sync_outbox.toArray()).toEqual(pending);
    const saveAgain = openEditor();
    expect(await screen.findByLabelText('AC Price')).toHaveValue('0,40');

    // Act: Change only DC pricing.
    await saveAgain('DC Price', '0,55');

    // Assert: The later edit carries forward the offline AC rate.
    expect(await db.sync_outbox.toArray()).toMatchObject([
      pending[0], { action: 'UPDATE', payload: { ac_price_per_kwh: 40, dc_price_per_kwh: 55 } },
    ]);
    expect(await db.sessions.get(receipt.id)).toEqual(receipt);
  });
});
