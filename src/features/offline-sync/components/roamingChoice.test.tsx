import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, type ChargingPlan, type ChargingSession, type Provider } from '../../../infra/db';
import { useAuth } from '../../auth';
import { prepareSession, saveSession, SessionForm } from '../../charging-sessions';
import { decodeChargingSessions, encodeChargingSession } from '../model/remoteRowMapping';

vi.mock('../../auth', () => ({
  useAuth: vi.fn(),
}));

const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`);

const provider: Provider = {
  id: 'provider',
  user_id: 'user-1',
  name: 'Ionity',
  created_at: utc('2026-01-01'),
  updated_at: utc('2026-01-01'),
};

const tariff: ChargingPlan = {
  id: 'tariff',
  user_id: 'user-1',
  provider_id: 'provider',
  name: 'Power',
  valid_from: utc('2026-01-01'),
  valid_to: null,
  dc_price_per_kwh: 37,
  roaming_dc_price_per_kwh: 88,
  monthly_base_fee: 0,
  session_fee: 35,
  created_at: utc('2026-01-01'),
  updated_at: utc('2026-01-01'),
};

/**
 * Test suite for a roaming receipt that replaced its local copy after sync.
 *
 * Runs the form against the real local database, starting from the row as a
 * download decodes it, which carries no locally stored choice.
 */
describe('downloaded roaming session', () => {
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

  beforeAll(() => {
    // jsdom does not implement scrolling.
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  afterAll(() => {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  });

  beforeEach(async () => {
    vi.mocked(useAuth).mockReturnValue({
      user: { id: 'user-1' } as NonNullable<ReturnType<typeof useAuth>['user']>,
      ownerSignal: undefined,
      loading: false,
      session: null,
      signIn: vi.fn(),
      signOut: vi.fn(),
    });
    await Promise.all(db.tables.map((table) => table.clear()));
    await db.providers.add(provider);
    await db.charging_plans.add(tariff);
  });

  /** Records 10 kWh of roaming DC, then replaces the local row with its download. */
  async function downloadReceipt(): Promise<ChargingSession> {
    const session = prepareSession({
      user_id: 'user-1',
      session_mode: 'plan',
      session_timestamp: utc('2026-06-15'),
      provider_id: 'provider',
      tariff_plan_id: 'tariff',
      charging_type: 'DC',
      pricing_context: 'roaming',
      kwh_billed: 10,
    }, tariff, provider);
    await saveSession({ session, mode: 'new' });
    const decoded = decodeChargingSessions([encodeChargingSession(session)]);
    if (decoded.status !== 'decoded') throw new Error('Expected a valid receipt');
    await db.sessions.put(decoded.value[0].row);
    return (await db.sessions.get(session.id))!;
  }

  it('keeps the roaming rate and total on a note-only edit', async () => {
    // Arrange
    const receipt = await downloadReceipt();
    const onSubmit = vi.fn(saveSession);
    render(<SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={receipt} />);
    const save = screen.getByRole('button', { name: /save session/i });
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.getByRole('radio', { name: 'Roaming DC 0,88 €/kWh' })).toBeChecked();

    // Act
    fireEvent.change(screen.getByLabelText(/^notes$/i), { target: { value: 'Row 3' } });
    fireEvent.click(save);
    await waitFor(() => expect(onSubmit).toHaveResolvedTimes(1));

    // Assert
    expect(await db.sessions.get(receipt.id)).toMatchObject({
      notes: 'Row 3',
      pricing_context: 'roaming',
      applied_price_per_kwh: 88,
      total_cost: 915,
    });
  });

  it('preselects roaming from the recent provider shortcut', async () => {
    // Arrange
    await downloadReceipt();
    render(<SessionForm onSubmit={vi.fn()} onCancel={vi.fn()} />);

    // Act
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Ionity' }));

    // Assert
    expect(screen.getByRole('radio', { name: 'Roaming DC 0,88 €/kWh' })).toBeChecked();
  });
});
