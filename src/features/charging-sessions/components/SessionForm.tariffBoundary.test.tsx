import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

const rates = [
  { chargingType: 'AC', context: 'standard', field: 'ac_price_per_kwh' },
  { chargingType: 'DC', context: 'standard', field: 'dc_price_per_kwh' },
  { chargingType: 'AC', context: 'roaming', field: 'roaming_ac_price_per_kwh' },
  { chargingType: 'DC', context: 'roaming', field: 'roaming_dc_price_per_kwh' },
] as const;

const dates = [
  { day: '2026-06-30', version: predecessor },
  { day: '2026-07-01', version: successor },
  { day: '2026-07-02', version: successor },
];

/**
 * Test suite for session pricing across a tariff version boundary.
 *
 * Runs the form against the real local database and persistence services, so the
 * stored rate, total, and fee snapshot are verified independently of the tariff
 * card. The process runs east of UTC, where local and UTC days differ.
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

  beforeEach(async () => {
    vi.mocked(useAuth).mockReturnValue({
      user: { id: 'user-1' } as NonNullable<ReturnType<typeof useAuth>['user']>,
      loading: false,
      session: null,
      signIn: vi.fn(),
      signOut: vi.fn(),
    });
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

  /** Submits the form once its live tariff data has loaded and returns the request. */
  async function submit(initialValues: Partial<ChargingSession>): Promise<SaveSessionRequest> {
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

  it.each(dates.flatMap((date) => rates.map((rate) => ({ ...date, ...rate }))))(
    'persists the $context $chargingType price of the version effective on $day',
    async ({ day, version, chargingType, context, field }) => {
      // Arrange: Enter a backdated session for one side of the boundary.
      const values = newSessionValues(day, chargingType, context);

      // Act: Submit the form and persist the prepared request locally.
      const request = await submit(values);
      await saveSession(request);

      // Assert: The stored row carries that version's rate, total, and fees.
      const price = version[field] as number;
      expect(await db.sessions.get(request.session.id)).toMatchObject({
        session_timestamp: utc(day),
        tariff_plan_id: version.id,
        applied_price_per_kwh: price,
        applied_session_fee: version.session_fee,
        applied_monthly_base_fee: version.monthly_base_fee,
        total_cost: 10 * price + version.session_fee,
      });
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
