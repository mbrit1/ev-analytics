import { StrictMode, act } from 'react';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionForm } from './SessionForm';
import {
  getLogicalTariffKey,
  useChargingPlans,
  useProviders,
} from '../../charging-plans';
import { db, type AdHocPricingSnapshot, type ChargingPlan, type ChargingSession, type Provider } from '../../../infra/db';
import {
  AdHocTariffConflictError,
  saveSession,
  TariffVersionUnavailableError,
  type SaveSessionRequest,
} from '../services/sessionService';
import { useAuth } from '../../auth';

// Mock dependent hooks so form tests can exercise validation and submission UI
// without requiring tariff/provider IndexedDB state.
vi.mock('../../charging-plans', async () => {
  const actual = await vi.importActual<typeof import('../../charging-plans')>('../../charging-plans');
  return {
    ...actual,
    useChargingPlans: vi.fn(),
    useProviders: vi.fn(),
  };
});
vi.mock('../../auth', () => ({
  useAuth: vi.fn(),
}));

/**
 * Test suite for the charging-session form.
 *
 * Verifies required field rendering and mobile-friendly numeric input modes
 * while provider, tariff, and auth hooks are mocked.
 */
describe('SessionForm', () => {
  const mockOnSubmit = vi.fn<(request: SaveSessionRequest) => Promise<void>>();
  const mockOnCancel = vi.fn();
  const mockScrollIntoView = vi.fn();
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  const originalNavigatorOnLine = Object.getOwnPropertyDescriptor(window.navigator, 'onLine');
  const getLabelByTextContent = (labelText: string) =>
    screen.getByText((_, element) => element?.tagName === 'LABEL' && element.textContent?.replace(/\s+/g, ' ').trim() === labelText);
  const utc = (date: string): Date => new Date(`${date}T00:00:00.000Z`);
  const authUser = (id: string): NonNullable<ReturnType<typeof useAuth>['user']> => ({ id } as NonNullable<ReturnType<typeof useAuth>['user']>);

  function openMoreDetails(): void {
    const details = screen.getByRole('button', { name: 'More details' });
    if (details.getAttribute('aria-expanded') === 'false') fireEvent.click(details);
  }

  function getPickerMonth(): string {
    const monthHeading = screen.getByTestId('date-picker-month');
    const month = monthHeading.getAttribute('data-month');
    if (!month) {
      throw new Error('Date picker month heading is missing data-month');
    }
    return month;
  }

  function movePickerToMonth(targetDate: string): void {
    const targetMonth = targetDate.slice(0, 7);
    let guard = 0;

    while (getPickerMonth() !== targetMonth) {
      if (guard > 48) {
        throw new Error(`Could not navigate date picker to ${targetMonth}`);
      }
      const currentMonth = getPickerMonth();
      fireEvent.click(screen.getByRole('button', {
        name: currentMonth.localeCompare(targetMonth) < 0 ? /next month/i : /previous month/i,
      }));
      guard += 1;
    }
  }

  function formatPickerLabel(date: string): string {
    const [year, month, day] = date.split('-');
    return `${day}.${month}.${year}`;
  }

  function pickDate(label: RegExp, date: string): void {
    fireEvent.click(screen.getByRole('button', { name: label }));
    movePickerToMonth(date);
    fireEvent.click(screen.getByRole('button', { name: `Choose ${formatPickerLabel(date)}` }));
    fireEvent.click(screen.getByRole('button', { name: /set date/i }));
  }

  function buildPlanFixture(overrides: Partial<ChargingPlan> = {}): ChargingPlan {
    return {
      id: 'plan-fixture',
      user_id: 'user-1',
      provider_id: 'p1',
      name: 'P1 Home',
      valid_from: utc('2024-01-01'),
      valid_to: null,
      ac_price_per_kwh: 40,
      dc_price_per_kwh: 60,
      roaming_ac_price_per_kwh: 50,
      roaming_dc_price_per_kwh: 70,
      monthly_base_fee: 0,
      session_fee: 0,
      created_at: utc('2024-01-01'),
      updated_at: utc('2024-01-01'),
      ...overrides,
    };
  }

  function buildVersionedPlans(): ChargingPlan[] {
    return [
      buildPlanFixture({
        id: 'baseline',
        name: 'P1 Home',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-08-10'),
        ac_price_per_kwh: 40,
        dc_price_per_kwh: 60,
        roaming_ac_price_per_kwh: 50,
        roaming_dc_price_per_kwh: 70,
      }),
      buildPlanFixture({
        id: 'promo',
        name: 'P1 Home',
        valid_from: utc('2026-08-10'),
        valid_to: utc('2026-09-01'),
        ac_price_per_kwh: 35,
        dc_price_per_kwh: 55,
        roaming_ac_price_per_kwh: 45,
        roaming_dc_price_per_kwh: 65,
      }),
      buildPlanFixture({
        id: 'restore',
        name: 'P1 Home',
        valid_from: utc('2026-09-01'),
        valid_to: null,
      }),
      buildPlanFixture({
        id: 't2',
        name: 'P1 Flex',
        provider_id: 'p1',
        ac_price_per_kwh: 44,
        dc_price_per_kwh: 64,
        roaming_ac_price_per_kwh: 54,
        roaming_dc_price_per_kwh: 74,
      }),
      buildPlanFixture({
        id: 't3',
        name: 'P2 Solo',
        provider_id: 'p2',
        ac_price_per_kwh: 39,
        dc_price_per_kwh: 59,
        roaming_ac_price_per_kwh: 49,
        roaming_dc_price_per_kwh: 69,
      }),
    ];
  }

  function buildCurrentPlansFromVersions(planVersions: ChargingPlan[]): ChargingPlan[] {
    return planVersions.filter((plan) => ['baseline', 't2', 't3'].includes(plan.id));
  }

  function setChargingPlansMock(
    plansOrConfig: ChargingPlan[] | { plans?: ChargingPlan[]; planVersions?: ChargingPlan[] }
  ): void {
    if (Array.isArray(plansOrConfig)) {
      vi.mocked(useChargingPlans).mockReturnValue(buildChargingPlansResult({
        planVersions: plansOrConfig,
        isLoading: false,
      }));
      return;
    }

    vi.mocked(useChargingPlans).mockReturnValue(buildChargingPlansResult({
      planVersions: plansOrConfig.planVersions ?? plansOrConfig.plans ?? [],
      isLoading: false,
    }));
  }

  type ChargingPlansHookValue = ReturnType<typeof useChargingPlans>;

  function buildChargingPlansResult(
    overrides: Partial<ChargingPlansHookValue> = {}
  ): ChargingPlansHookValue {
    return {
      planVersions: [],
      logicalTariffs: [],
      isLoading: false,
      changeTariff: vi.fn(),
      ...overrides,
    };
  }

  type SessionOverrides =
    | Partial<Extract<ChargingSession, { session_mode: 'plan' }>>
    | Partial<Extract<ChargingSession, { session_mode: 'ad_hoc' }>>;

  function buildSessionFixture(overrides: SessionOverrides = {}): ChargingSession {
    const timestamp = new Date('2026-06-01T00:00:00.000Z');

    return {
      id: 'session-form-fixture',
      user_id: 'user-1',
      session_timestamp: timestamp,
      provider_id: 'p1',
      provider_name_snapshot: 'ChargePoint',
      charging_plan_name_snapshot: 'P1 Home',
      charging_type: 'AC',
      kwh_billed: 25,
      total_cost: 1000,
      session_mode: 'plan',
      tariff_plan_id: 't1',
      plan_selection_id: 'selection-1',
      price_snapshot: { label: 'ChargePoint P1 Home', kWhPrice: 40, sessionFee: 0 },
      pricing_context: 'standard',
      applied_price_per_kwh: 40,
      applied_ac_price_per_kwh: 40,
      applied_dc_price_per_kwh: 60,
      applied_roaming_ac_price_per_kwh: 50,
      applied_roaming_dc_price_per_kwh: 70,
      applied_monthly_base_fee: 0,
      applied_session_fee: 0,
      created_at: timestamp,
      updated_at: timestamp,
      ...overrides,
    } as unknown as ChargingSession;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // The date picker opens on today and is stepped month by month to fixed 2026 dates.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-08-10T12:00:00.000Z') });
    vi.mocked(useAuth).mockReturnValue({
      user: authUser('user-1'),
      loading: false,
      session: null,
      signIn: vi.fn(),
      signOut: vi.fn(),
    });
    HTMLElement.prototype.scrollIntoView = mockScrollIntoView;
    setChargingPlansMock([
      buildPlanFixture({
        id: 't1',
        name: 'P1 Home',
      }),
      buildPlanFixture({
        id: 't2',
        name: 'P1 Flex',
      }),
      buildPlanFixture({
        id: 't3',
        name: 'P2 Solo',
        provider_id: 'p2',
        ac_price_per_kwh: 39,
        dc_price_per_kwh: 59,
        roaming_ac_price_per_kwh: 49,
        roaming_dc_price_per_kwh: 69,
      }),
    ]);
    vi.mocked(useProviders).mockReturnValue({
      providers: [
        { id: 'p1', user_id: 'user-1', name: 'ChargePoint' },
        { id: 'p2', user_id: 'user-1', name: 'Ionity' },
        { id: 'p3', user_id: 'user-1', name: 'NoPlan Energy' }
      ] as unknown as Provider[],
      isLoading: false
    });
  });

  afterEach(() => {
    // Unmount first: a pending effect may still scroll, and jsdom has no scrollIntoView.
    cleanup();
    vi.useRealTimers();
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    if (originalNavigatorOnLine) {
      Object.defineProperty(window.navigator, 'onLine', originalNavigatorOnLine);
      return;
    }
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: undefined,
    });
  });

  it('uses a recent provider offline and saves the applicable tariff version and remembered rate', async () => {
    // Arrange: the remembered tariff has a different price on the chosen date.
    const recent = buildSessionFixture({
      id: 'recent-provider',
      tariff_plan_id: 'baseline',
      charging_type: 'DC',
      pricing_context: 'roaming',
    });
    const plans = buildVersionedPlans();
    const [provider] = vi.mocked(useProviders)().providers;
    setChargingPlansMock(plans);
    mockOnSubmit.mockImplementationOnce(saveSession);
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    await db.providers.add(provider);
    await db.charging_plans.bulkAdd(plans);
    await db.sessions.add(recent);

    try {
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      expect(screen.getByLabelText(/^provider/i)).toHaveValue('');

      // Act: use the shortcut by keyboard, then type billed energy and save.
      const user = userEvent.setup();
      const shortcut = await screen.findByRole('button', { name: 'ChargePoint' });
      shortcut.focus();
      await user.keyboard('{Enter}');
      expect(shortcut).toHaveFocus();
      fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '12' } });
      await user.click(screen.getByRole('button', { name: 'Save Session' }));

      // Assert: the visible pricing and save request agree on the dated rate.
      expect(screen.getByLabelText(/^provider/i)).toHaveValue('p1');
      expect(screen.getByLabelText(/^plan/i)).toHaveValue(getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }));
      expect(screen.getByRole('radio', { name: /roaming dc/i })).toBeChecked();
      expect(screen.getByRole('status', { name: 'Pricing selection' })).toHaveTextContent(/P1 Home.*Roaming DC.*0,65/);
      expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        mode: 'new',
        session: expect.objectContaining({
          provider_id: 'p1',
          tariff_plan_id: 'promo',
          pricing_context: 'roaming',
          charging_type: 'DC',
          price_snapshot: expect.objectContaining({ kWhPrice: 65 }),
        }),
      }));

      // The form's normal persistence callback commits both the snapshot and upload intent locally.
      await mockOnSubmit.mock.results[0].value;
      const savedId = mockOnSubmit.mock.calls[0][0].session.id;
      expect(await db.sessions.get(savedId)).toMatchObject({
        tariff_plan_id: 'promo', price_snapshot: { kWhPrice: 65 }, total_cost: 780,
      });
      expect(await db.sync_outbox.where('table_name').equals('sessions').toArray()).toContainEqual(
        expect.objectContaining({ action: 'INSERT', payload: expect.objectContaining({ id: savedId }) }),
      );
    } finally {
      cleanup();
      const sessionId = mockOnSubmit.mock.calls[0]?.[0].session.id;
      const selections = db.provider_plan_selections.where('provider_id').equals(provider.id);
      const selectionIds = await selections.primaryKeys();
      const createdIds = new Set([sessionId, ...selectionIds]);
      await db.sync_outbox.filter(item => createdIds.has(item.payload.id)).delete();
      await selections.delete();
      await db.sessions.bulkDelete(sessionId ? [recent.id, sessionId] : [recent.id]);
      await db.charging_plans.bulkDelete(plans.map(plan => plan.id));
      await db.providers.delete(provider.id);
    }
  });

  it('announces an odometer warning without blocking a new session save', async () => {
    // Arrange: the useful comparison is the latest earlier reading, regardless of provider.
    const earlier = buildSessionFixture({
      id: 'previous-odometer',
      session_timestamp: utc('2026-08-09'),
      odometer_km: 41250,
    });
    await db.sessions.add(earlier);

    try {
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      fireEvent.change(screen.getByLabelText(/^provider/i), { target: { value: 'p1' } });
      fireEvent.change(screen.getByLabelText(/^plan/i), {
        target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
      });
      fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '12' } });
      const odometer = screen.getByRole('textbox', { name: 'Odometer' });
      await screen.findByText('Previous reading: 41.250 km on 9 Aug 2026');

      // Act: commit a reading below the earlier session.
      fireEvent.change(odometer, { target: { value: '41000' } });
      const warning = screen.getByRole('status', { name: 'Odometer warning' });
      expect(warning).toBeEmptyDOMElement();
      fireEvent.blur(odometer);

      // Assert: the comparison is accessible and the advisory value is saved.
      expect(warning).toHaveTextContent('Lower than 41.250 km on 9 Aug 2026');
      expect(odometer).toHaveAccessibleDescription(/Previous reading:.*Lower than/);
      expect(odometer).not.toHaveAttribute('aria-invalid', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'Save Session' }));
      await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({ odometer_km: 41000 }),
      })));
    } finally {
      cleanup();
      await db.sessions.delete(earlier.id);
    }
  });

  it.each([
    ['pressing Enter in the field', async (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Enter}')],
    ['tapping Save straight from the field', async (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByRole('button', { name: 'Save Session' }))],
  ] as const)('holds the first save for an unseen odometer warning when %s', async (_gesture, save) => {
    // Arrange: a dropped digit, typed and saved without leaving the field first.
    const earlier = buildSessionFixture({
      id: 'held-odometer', session_timestamp: utc('2026-08-09'), odometer_km: 41250,
    });
    await db.sessions.add(earlier);
    const user = userEvent.setup();

    try {
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      fireEvent.change(screen.getByLabelText(/^provider/i), { target: { value: 'p1' } });
      fireEvent.change(screen.getByLabelText(/^plan/i), {
        target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
      });
      fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '12' } });
      await screen.findByText('Previous reading: 41.250 km on 9 Aug 2026');
      const odometer = screen.getByRole('textbox', { name: 'Odometer' });
      await user.type(odometer, '4125');

      // Act
      await save(user);

      // Assert: the warning is shown and nothing is saved yet.
      await waitFor(() => expect(screen.getByRole('status', { name: 'Odometer warning' }))
        .toHaveTextContent('Lower than 41.250 km on 9 Aug 2026.'));
      await waitFor(() => expect(odometer).toHaveFocus());
      expect(mockOnSubmit).not.toHaveBeenCalled();

      expect(screen.getByRole('status', { name: 'Odometer warning' }))
        .toHaveTextContent('Not saved yet. Save again to keep this value.');

      // Act: a held Enter key and the second tap of a double tap do not confirm.
      fireEvent.keyDown(odometer, { key: 'Enter', repeat: true });
      fireEvent.click(screen.getByRole('button', { name: 'Save Session' }), { detail: 2 });
      expect(mockOnSubmit).not.toHaveBeenCalled();

      // Act: a changed value, still in the field, is held again.
      await user.clear(odometer);
      await user.type(odometer, '4126{Enter}');
      await waitFor(() => expect(screen.getByRole('status', { name: 'Odometer warning' }))
        .toHaveTextContent('Not saved yet.'));
      expect(mockOnSubmit).not.toHaveBeenCalled();

      // Act: saving again keeps the value.
      fireEvent.click(screen.getByRole('button', { name: 'Save Session' }));

      // Assert
      await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({ odometer_km: 4126 }),
      })));
    } finally {
      cleanup();
      await db.sessions.delete(earlier.id);
    }
  });

  it('reveals and focuses a hidden kWh Added error on save', async () => {
    // Arrange: make a valid session except for an optional field in More details.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/^provider/i), { target: { value: 'p2' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '12' } });
    const details = screen.getByRole('button', { name: /more details/i });
    expect(details).toHaveAttribute('aria-expanded', 'false');
    expect(details).toHaveAccessibleDescription('kWh Added and Notes');
    expect(screen.queryByRole('textbox', { name: 'kWh Added' })).not.toBeInTheDocument();

    // Act: open by keyboard, enter an invalid value, collapse, and save.
    const user = userEvent.setup();
    details.focus();
    await user.keyboard(' ');
    const added = screen.getByRole('textbox', { name: 'kWh Added' });
    fireEvent.change(added, { target: { value: '-1' } });
    await user.click(details);
    await user.click(screen.getByRole('button', { name: 'Save Session' }));

    // Assert: the invalid value is preserved and its labelled field takes focus.
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(added).toBeVisible();
    expect(added).toHaveValue('-1');
    expect(added).toHaveFocus();
    expect(added).toHaveAccessibleDescription('Invalid kWh format');
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('uses a retired tariff on its historical date and asks for a plan when it no longer applies', async () => {
    // Arrange: today only Flex applies, but the retired Home tariff still covers yesterday.
    const retired = buildPlanFixture({ id: 'retired', valid_to: utc('2026-08-10') });
    const replacement = buildPlanFixture({ id: 'replacement', name: 'P1 Flex' });
    setChargingPlansMock([retired, replacement]);
    const recent = buildSessionFixture({ id: 'recent-retired', tariff_plan_id: retired.id });
    await db.sessions.add(recent);

    try {
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      const shortcut = await screen.findByRole('button', { name: 'ChargePoint' });
      const plan = screen.getByRole('combobox', { name: /^plan/i });
      const status = screen.getByRole('status', { name: 'Pricing selection' });

      // Act and assert: the same shortcut uses the retired tariff on a covered day.
      pickDate(/^date/i, '2026-08-09');
      fireEvent.click(shortcut);
      expect(plan).toHaveValue(getLogicalTariffKey(retired));
      expect(status).toHaveTextContent(/Selected ChargePoint, P1 Home/);

      // Move back to today and explicitly request the shortcut again.
      pickDate(/^date/i, '2026-08-10');
      expect(status).toHaveTextContent('Choose a plan for ChargePoint that applies on this date.');
      fireEvent.click(shortcut);
      expect(screen.getByRole('combobox', { name: /^provider/i })).toHaveValue('p1');
      expect(plan).toHaveValue('');
      expect(plan).toBeEnabled();
      expect(status).toHaveTextContent('The last tariff does not apply on this date. Choose a plan for ChargePoint.');
      expect(screen.queryByRole('radiogroup', { name: 'Charging Rate' })).not.toBeInTheDocument();

      fireEvent.change(plan, { target: { value: getLogicalTariffKey(replacement) } });
      expect(plan).toHaveValue(getLogicalTariffKey(replacement));
      expect(status).toBeEmptyDOMElement();

      fireEvent.click(shortcut);
      expect(plan).toHaveValue('');
      expect(status).toHaveTextContent('Choose a plan for ChargePoint.');
    } finally {
      cleanup();
      await db.sessions.delete(recent.id);
    }
  });

  it('still selects a sole plan through the existing fallback when the remembered tariff was deleted', async () => {
    // Arrange: today the provider has one selectable tariff, and history refers to a deleted one.
    const replacement = buildPlanFixture({ id: 'sole-fallback', name: 'P1 Flex' });
    setChargingPlansMock([replacement]);
    const recent = buildSessionFixture({ id: 'recent-deleted-tariff', tariff_plan_id: 'deleted-tariff' });
    await db.sessions.add(recent);

    try {
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      const shortcut = await screen.findByRole('button', { name: 'ChargePoint' });

      // Act: use the shortcut on a form where the sole plan is already selected.
      fireEvent.change(screen.getByRole('combobox', { name: 'Provider' }), { target: { value: 'p1' } });
      fireEvent.click(shortcut);

      // Assert: the provider-only fallback reselects the sole available plan.
      expect(screen.getByRole('combobox', { name: 'Plan' })).toHaveValue(getLogicalTariffKey(replacement));
      expect(screen.getByRole('status', { name: 'Pricing selection' })).toHaveTextContent(
        /last tariff does not apply.*Selected ChargePoint, P1 Flex/,
      );
    } finally {
      cleanup();
      await db.sessions.delete(recent.id);
    }
  });

  it('uses the existing default when the remembered rate is unpriced and keeps manual changes on a new date', async () => {
    // Arrange: roaming DC is absent, but the current Domestic AC default is free.
    const versions = buildVersionedPlans().map(plan => plan.id === 'promo'
      ? { ...plan, ac_price_per_kwh: 0, roaming_dc_price_per_kwh: undefined }
      : plan);
    setChargingPlansMock(versions);
    const recent = buildSessionFixture({
      id: 'recent-unpriced-rate',
      tariff_plan_id: 'baseline',
      charging_type: 'DC',
      pricing_context: 'roaming',
    });
    await db.sessions.add(recent);

    try {
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

      // Act and assert: a missing remembered rate uses the priced default, including zero.
      const shortcut = await screen.findByRole('button', { name: 'ChargePoint' });
      fireEvent.click(shortcut);
      expect(screen.getByRole('radio', { name: /domestic ac/i })).toBeChecked();
      expect(screen.getByRole('status', { name: 'Pricing selection' })).toHaveTextContent(/last charging rate.*0,00/);

      const domesticDc = screen.getByRole('radio', { name: /domestic dc/i });
      fireEvent.click(domesticDc);
      fireEvent.click(shortcut);
      expect(screen.getByRole('radio', { name: /domestic ac/i })).toBeChecked();

      fireEvent.click(domesticDc);
      pickDate(/^date/i, '2026-08-09');
      expect(screen.getByRole('radio', { name: /domestic dc/i })).toBeChecked();
      expect(screen.getByRole('status', { name: 'Pricing selection' })).toHaveTextContent(/Pricing for this date.*Domestic DC.*0,60/);
    } finally {
      cleanup();
      await db.sessions.delete(recent.id);
    }
  });

  it('shows up to four distinct recent providers and refreshes eligibility when the date changes', async () => {
    // Arrange: local records include duplicates, an ineligible provider, and deleted and foreign sessions.
    const providers = Array.from({ length: 6 }, (_, index) => ({
      id: `recent-provider-${index + 1}`, user_id: 'user-1', name: `Provider ${index + 1}`,
    }) as Provider);
    vi.mocked(useProviders).mockReturnValue({ providers, isLoading: false });
    setChargingPlansMock(providers.map((provider, index) => buildPlanFixture({
      id: `tariff-${index + 1}`, provider_id: provider.id,
      valid_from: utc(index === 5 ? '2026-08-11' : '2024-01-01'),
    })));
    const from = (provider: number, date: string, suffix = '') => buildSessionFixture({
      id: `recent-session-${provider}${suffix}`,
      provider_id: providers[provider - 1].id,
      tariff_plan_id: `tariff-${provider}`,
      session_timestamp: utc(date),
    });
    const rows = [
      from(1, '2026-08-08'), from(1, '2026-08-07', '-duplicate'),
      from(2, '2026-08-06'), from(3, '2026-08-05'),
      from(4, '2026-08-04'), from(5, '2026-08-03'), from(6, '2026-08-12'),
      { ...from(5, '2026-08-10', '-deleted'), deleted_at: utc('2026-08-10') },
      { ...from(4, '2026-08-10', '-foreign'), user_id: 'user-2' },
    ];
    await db.sessions.bulkAdd(rows);

    try {
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

      // Act and assert: eligibility is relative to the selected date, and mode gates visibility.
      const list = await screen.findByRole('group', { name: 'Recent providers' });
      const labels = () => within(list).getAllByRole('button').map(button => button.textContent);
      expect(labels()).toEqual(['Provider 1', 'Provider 2', 'Provider 3', 'Provider 4']);
      pickDate(/^date/i, '2026-08-11');
      expect(labels()).toEqual(['Provider 6', 'Provider 1', 'Provider 2', 'Provider 3']);
      fireEvent.click(within(list).getByRole('button', { name: 'Provider 6' }));
      pickDate(/^date/i, '2026-08-10');
      expect(screen.getByRole('combobox', { name: /^provider/i })).toHaveValue('');
      expect(screen.getByRole('status', { name: 'Pricing selection' })).toHaveTextContent('Provider 6 has no tariff for this date.');
      expect(labels()).toEqual(['Provider 1', 'Provider 2', 'Provider 3', 'Provider 4']);
      fireEvent.click(screen.getByRole('radio', { name: 'Ad-Hoc' }));
      expect(screen.queryByRole('group', { name: 'Recent providers' })).not.toBeInTheDocument();

      cleanup();
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={rows[0]} />);
      expect(screen.queryByRole('group', { name: 'Recent providers' })).not.toBeInTheDocument();
    } finally {
      cleanup();
      await db.sessions.bulkDelete(rows.map(row => row.id));
    }
  });

  describe.each(['new', 'edited'] as const)('odometer guidance for %s sessions', mode => {
    it.each([
      { day: '2026-08-09', recorded: 41250, entered: '41000', expected: 'Lower than 41.250 km on 9 Aug 2026.' },
      { day: '2026-08-11', recorded: 41900, entered: '42100', expected: 'Higher than 41.900 km on 11 Aug 2026.' },
      { day: '2026-08-07', recorded: 41250, entered: '47250', expected: '6.000 km more than 41.250 km on 7 Aug 2026.' },
      { day: '2026-08-10', recorded: 41250, entered: '39750', expected: '' },
      { day: '2026-08-10', recorded: 41250, entered: '39749', expected: '1.501 km less than 41.250 km on 10 Aug 2026.' },
      { day: '2026-08-09', recorded: 41250, entered: '', expected: '' },
    ])('compares $entered with $recorded on $day', async ({ day, recorded, entered, expected }) => {
      // Arrange: the stored record being edited and a deleted row would both produce false warnings.
      const initial = buildSessionFixture({
        id: 'odometer-edit', session_timestamp: utc('2026-08-12'), odometer_km: 1,
      });
      const rows = [
        buildSessionFixture({ id: 'odometer-comparison', session_timestamp: utc(day), odometer_km: recorded }),
        buildSessionFixture({ id: 'odometer-reference', session_timestamp: utc('2026-07-01'), odometer_km: 39000 }),
        buildSessionFixture({
          id: 'odometer-deleted', session_timestamp: utc('2026-08-09'), odometer_km: 100000, deleted_at: utc('2026-08-10'),
        }),
        ...(mode === 'edited' ? [initial] : []),
      ];
      await db.sessions.bulkAdd(rows);

      try {
        render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel}
          initialValues={mode === 'edited' ? initial : undefined} />);
        const odometer = screen.getByRole('textbox', { name: 'Odometer' });
        const status = screen.getByRole('status', { name: 'Odometer warning' });

        // Act: backdate the edit, then commit the input.
        if (mode === 'edited') {
          await screen.findByText(new RegExp(`Previous reading: ${recorded.toLocaleString('de-DE').replace('.', '\\.')}`));
          pickDate(/^date/i, '2026-08-10');
        }
        fireEvent.change(odometer, { target: { value: entered } });
        fireEvent.blur(odometer);

        // Assert: the exact comparison or settled absence, including the same-day boundary.
        if (expected) {
          await waitFor(() => expect(status).toHaveTextContent(expected));
        } else {
          const previous = day < '2026-08-10'
            ? 'Previous reading: 41.250 km on 9 Aug 2026'
            : 'Previous reading: 39.000 km on 1 Jul 2026';
          expect(await screen.findByText(previous)).toBeVisible();
          expect(status).toBeEmptyDOMElement();
        }
      } finally {
        cleanup();
        await db.sessions.bulkDelete(rows.map(row => row.id));
      }
    });
  });

  it('renders correctly with required fields', () => {
    // Arrange: Render the form with mocked providers, tariffs, and auth state.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    
    // Assert: Core data-entry controls are present.
    expect(screen.getByLabelText(/date/i)).toBeDefined();
    expect(screen.getByLabelText(/provider/i)).toBeDefined();
    expect(screen.getByText(/pricing source/i)).toBeDefined();
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toBeDefined();
    expect(screen.queryByText(/charging rate/i)).toBeNull();
    expect(screen.getByLabelText(/kwh billed/i)).toBeDefined();
    expect(screen.getByText(/required fields/i)).toBeDefined();
  });

  it('moves focus to the form heading and scrolls it into view on mount', async () => {
    // Arrange: render a fresh session form and spy on heading focus.
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');

    // Act: mount the form in the document.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    const heading = screen.getByRole('heading', { name: 'New Session', level: 1 });

    // Assert: the heading becomes the stable top anchor for edit/create mode.
    await waitFor(() => {
      expect(mockScrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' });
    });
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('uses create-mode labels for the shared close and cancel actions', () => {
    // Arrange: render the form without an existing session id.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: both controls expose the create-specific wording.
    expect(screen.getByRole('button', { name: 'Close new session form' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to history' })).toBeInTheDocument();
  });

  it('uses edit-mode labels for the shared close and cancel actions', () => {
    // Arrange: render the form with an existing session id.
    render(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={buildSessionFixture()}
      />
    );

    // Assert: both controls expose the edit-specific wording.
    expect(screen.getByRole('heading', { name: 'Edit Session', level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close session editor' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard changes' })).toBeInTheDocument();
  });

  it('shows charging-plan provider/plan and combined charging-rate controls by default', () => {
    // Arrange: Render a fresh session form.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: Charging plan mode controls are visible.
    expect(screen.getByRole('radio', { name: /charging plan/i })).toBeDefined();
    expect(screen.getByRole('radio', { name: /ad-hoc/i })).toBeDefined();
    expect(screen.getByLabelText(/provider/i)).toBeDefined();
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toBeDefined();
    expect(screen.queryByText(/charging rate/i)).toBeNull();
    expect(screen.queryByText(/^pricing mode$/i)).toBeNull();
    expect(screen.queryByText(/^charging type$/i)).toBeNull();
  });

  it('gives charging-plan controls enough width at compact desktop sizes', () => {
    // Arrange: Render a persisted plan session with rate options available.
    render(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={buildSessionFixture()}
      />
    );

    // Act: Locate the responsive grid and charging-rate matrix.
    const provider = screen.getByLabelText(/provider/i);
    const detailsGrid = provider.closest('.grid');
    const chargingRate = screen.getByRole('radiogroup', { name: 'Charging Rate' });

    // Assert: The section stacks until large screens and the rate spans the desktop row.
    expect(detailsGrid).toHaveClass('lg:grid-cols-2');
    expect(detailsGrid).not.toHaveClass('md:grid-cols-2');
    expect(chargingRate).toHaveClass('lg:col-span-2');
  });

  it('switches to ad-hoc pricing fields when pricing source is ad-hoc', () => {
    // Arrange: Render form in default charging-plan mode.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Act: Select ad-hoc as pricing source.
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));

    // Assert: Saved-provider controls are replaced by ad-hoc identity fields.
    expect(screen.getByLabelText(/^billing provider/i)).toBeDefined();
    expect(screen.queryByRole('combobox', { name: /provider/i })).toBeNull();
    expect(screen.queryByLabelText(/^plan\s*\*?$/i)).toBeNull();
    expect(screen.getByLabelText(/^charging-station operator \(cpo\)$/i)).toBeDefined();
    expect(screen.getByLabelText(/price per kwh/i)).toBeDefined();
    expect(screen.getByLabelText(/session fee/i)).toBeDefined();
    expect(screen.getByLabelText(/receipt url/i)).toBeDefined();
    expect(screen.getByLabelText(/other fees/i)).toBeDefined();
    expect(screen.queryByText(/charging rate/i)).toBeNull();
  });

  it('defaults new ad-hoc pricing to AC and keeps its draft independent from plan rates', () => {
    // Arrange: render a new session and choose a DC plan rate before first visiting ad-hoc.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.click(screen.getByRole('radio', { name: /domestic dc\s+0,60 €\/kwh/i }));
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));

    // Assert: ad-hoc starts at AC, then retains an independent DC choice across plan normalization.
    const group = screen.getByRole('radiogroup', { name: 'Charging Type' });
    const ac = within(group).getByRole('radio', { name: 'AC' });
    const dc = within(group).getByRole('radio', { name: 'DC' });
    expect(group).toHaveAttribute('aria-required', 'true');
    expect(ac).toHaveAttribute('aria-checked', 'true');
    expect(ac).toHaveAttribute('tabindex', '0');
    expect(dc).toHaveAttribute('tabindex', '-1');
    fireEvent.click(within(group).getByRole('radio', { name: 'DC' }));
    fireEvent.click(screen.getByRole('radio', { name: /charging plan/i }));
    fireEvent.click(screen.getByRole('radio', { name: /domestic ac\s+0,40 €\/kwh/i }));
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    expect(within(screen.getByRole('radiogroup', { name: 'Charging Type' })).getByRole('radio', { name: 'DC' }))
      .toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: /charging plan/i }));
    expect(screen.getByRole('radio', { name: /domestic ac\s+0,40 €\/kwh/i })).toHaveAttribute('aria-checked', 'true');
  });

  it.each(['AC', 'DC'] as const)('initializes an ad-hoc edit from saved %s and preserves it on unrelated save', async (type) => {
    // Arrange: render an existing ad-hoc session with a saved charging type.
    const initialValues = buildSessionFixture({
      id: `session-ad-hoc-${type.toLowerCase()}`,
      session_mode: 'ad_hoc',
      provider_id: null,
      tariff_plan_id: null,
      plan_selection_id: null,
      pricing_context: 'ad_hoc',
      charging_type: type,
      charging_plan_name_snapshot: null,
      ad_hoc_pricing: { cpoName: 'FastNet', pricePerKwh: 59 },
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    const group = screen.getByRole('radiogroup', { name: 'Charging Type' });
    expect(within(group).getByRole('radio', { name: type })).toHaveAttribute('aria-checked', 'true');

    // Act: make an unrelated edit and save.
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Updated note' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the active ad-hoc selection reaches the persisted session payload.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ session_mode: 'ad_hoc', charging_type: type }),
    })));
  });

  it.each(['AC', 'DC'] as const)('saves a new ad-hoc session with selected %s charging type', async (type) => {
    // Arrange: enter valid ad-hoc values and choose the requested charging type.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: 'Cariqa' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: '0,59' } });
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Charging Type' })).getByRole('radio', { name: type }));

    // Act: save the new session.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: selected type is included in the ad-hoc session payload.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ session_mode: 'ad_hoc', charging_type: type }),
    })));
  });

  it.each([
    { saved: 'AC', selected: 'DC' },
    { saved: 'DC', selected: 'AC' },
  ] as const)('saves an ad-hoc edit changed from $saved to $selected', async ({ saved, selected }) => {
    // Arrange: open a saved ad-hoc session and change its charging type.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={buildSessionFixture({
      id: `session-ad-hoc-${saved.toLowerCase()}-to-${selected.toLowerCase()}`,
      session_mode: 'ad_hoc', provider_id: null, tariff_plan_id: null, plan_selection_id: null,
      pricing_context: 'ad_hoc', charging_type: saved, charging_plan_name_snapshot: null,
      ad_hoc_pricing: { cpoName: 'FastNet', pricePerKwh: 59 },
    })} />);
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Charging Type' })).getByRole('radio', { name: selected }));

    // Act: submit the edit.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the changed type replaces the saved type in the submission.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ session_mode: 'ad_hoc', charging_type: selected }),
    })));
  });

  it('submits the active AC plan rate after an ad-hoc DC detour without changing its pricing snapshot', async () => {
    // Arrange: select a plan AC rate, visit ad-hoc, and choose DC there.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.click(screen.getByRole('radio', { name: /domestic ac\s+0,40 €\/kwh/i }));
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Charging Type' })).getByRole('radio', { name: 'DC' }));

    // Act: return to plan pricing and save.
    fireEvent.click(screen.getByRole('radio', { name: /charging plan/i }));
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: active plan type, rate, and price snapshot retain the plan selection.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({
        session_mode: 'plan', charging_type: 'AC', pricing_context: 'standard',
        applied_price_per_kwh: 40,
        price_snapshot: expect.objectContaining({ kWhPrice: 40 }),
      }),
    })));
  });

  it('retains ad-hoc DC through switching to an AC-only plan that normalizes its plan rate', async () => {
    // Arrange: supply an AC-only plan beside the standard plan.
    setChargingPlansMock([
      buildPlanFixture({ id: 't1', name: 'P1 Home' }),
      buildPlanFixture({
        id: 't2', name: 'P1 AC Only', ac_price_per_kwh: 42, dc_price_per_kwh: undefined,
        roaming_ac_price_per_kwh: undefined, roaming_dc_price_per_kwh: undefined,
      }),
    ]);
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.click(screen.getByRole('radio', { name: /domestic dc\s+0,60 €\/kwh/i }));
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Charging Type' })).getByRole('radio', { name: 'DC' }));

    // Act: choose the AC-only plan, then return to ad-hoc and back to plan.
    fireEvent.click(screen.getByRole('radio', { name: /charging plan/i }));
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 AC Only' }) },
    });
    expect(screen.getByRole('radio', { name: /domestic ac\s+0,42 €\/kwh/i })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));

    // Assert: the independent ad-hoc draft remains DC after plan normalization.
    expect(within(screen.getByRole('radiogroup', { name: 'Charging Type' })).getByRole('radio', { name: 'DC' }))
      .toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: /charging plan/i }));
    expect(screen.getByRole('radio', { name: /domestic ac\s+0,42 €\/kwh/i })).toHaveAttribute('aria-checked', 'true');
  });

  it('retains pricing-source focus and does not scroll when switching modes', async () => {
    // Arrange: wait for mount focus/scroll to finish before measuring source switching.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    await waitFor(() => expect(mockScrollIntoView).toHaveBeenCalledTimes(1));
    const scrollCount = mockScrollIntoView.mock.calls.length;
    const adHoc = screen.getByRole('radio', { name: /ad-hoc/i });

    // Act: switch into ad-hoc and back to plan mode.
    const user = userEvent.setup();
    await user.click(adHoc);
    const chargingPlan = screen.getByRole('radio', { name: /charging plan/i });
    await user.click(chargingPlan);

    // Assert: focus stays on the pricing-source control and no extra scroll occurs.
    expect(chargingPlan).toHaveFocus();
    expect(mockScrollIntoView).toHaveBeenCalledTimes(scrollCount);
  });

  it('changes an ad-hoc edit type and supports keyboard selection without submitting', async () => {
    // Arrange: open a saved AC ad-hoc session and focus its AC choice.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={buildSessionFixture({
      id: 'session-ad-hoc-keyboard', session_mode: 'ad_hoc', provider_id: null, tariff_plan_id: null,
      plan_selection_id: null, pricing_context: 'ad_hoc', charging_type: 'AC', charging_plan_name_snapshot: null,
      ad_hoc_pricing: { cpoName: 'FastNet', pricePerKwh: 59 },
    })} />);
    const group = screen.getByRole('radiogroup', { name: 'Charging Type' });
    const ac = within(group).getByRole('radio', { name: 'AC' });
    const dc = within(group).getByRole('radio', { name: 'DC' });

    // Act: move through radio options using arrow, Space, and Enter.
    const user = userEvent.setup();
    ac.focus();
    await user.keyboard('{ArrowRight}');
    expect(dc).toHaveFocus();
    expect(dc).toHaveAttribute('aria-checked', 'true');
    await user.keyboard(' ');
    await user.keyboard('{Enter}');

    // Assert: selection is retained and radio keys do not submit the form.
    expect(dc).toHaveFocus();
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('starts the next new form at AC after closing a DC ad-hoc draft', () => {
    // Arrange: choose DC in a new ad-hoc session.
    const view = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Charging Type' })).getByRole('radio', { name: 'DC' }));

    // Act: close and mount a fresh form.
    fireEvent.click(screen.getByRole('button', { name: 'Close new session form' }));
    expect(mockOnCancel).toHaveBeenCalled();
    view.unmount();
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));

    // Assert: a new form begins with AC selected.
    expect(within(screen.getByRole('radiogroup', { name: 'Charging Type' })).getByRole('radio', { name: 'AC' }))
      .toHaveAttribute('aria-checked', 'true');
  });

  it('connects custom plan-field validation errors to the provider and plan controls', async () => {
    // Arrange: Render a fresh session form in charging-plan mode.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Act: Submit without choosing a provider or plan.
    fireEvent.click(screen.getByRole('button', { name: 'Save Session' }));

    // Assert: Both custom selects expose invalid state and describe their own error text.
    const provider = screen.getByLabelText(/provider/i);
    const providerError = await screen.findByText('Provider is required');
    expect(provider).toHaveAttribute('aria-invalid', 'true');
    expect(provider).toHaveAttribute('aria-describedby', providerError.getAttribute('id'));

    const plan = screen.getByLabelText(/^plan\s*\*?$/i);
    const planError = await screen.findByText('Plan is required');
    expect(plan).toHaveAttribute('aria-invalid', 'true');
    expect(plan).toHaveAttribute('aria-describedby', planError.getAttribute('id'));
  });

  it('shows required markers for default charging-plan required fields', () => {
    // Arrange: Render form in charging-plan mode.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: Required labels include textual marker.
    expect(getLabelByTextContent('Date *')).toBeDefined();
    expect(getLabelByTextContent('Provider *')).toBeDefined();
    expect(getLabelByTextContent('Plan *')).toBeDefined();
    expect(getLabelByTextContent('kWh Billed *')).toBeDefined();
  });

  it('updates required markers when switching to ad-hoc pricing', () => {
    // Arrange: Render form and switch to ad-hoc mode.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));

    // Assert: Only the required ad-hoc identity field receives a marker.
    expect(getLabelByTextContent('Date *')).toBeDefined();
    expect(getLabelByTextContent('Billing provider *')).toBeDefined();
    expect(getLabelByTextContent('Charging-station operator (CPO)')).toBeDefined();
    expect(() => getLabelByTextContent('Charging-station operator (CPO) *')).toThrow();
    expect(getLabelByTextContent('Price per kWh *')).toBeDefined();
    expect(getLabelByTextContent('kWh Billed *')).toBeDefined();
    expect(screen.getByLabelText(/^billing provider/i)).toHaveAttribute('required');
    expect(screen.getByLabelText(/^billing provider/i)).toHaveAttribute('aria-required', 'true');
    expect(screen.getByLabelText(/^charging-station operator \(cpo\)$/i)).not.toHaveAttribute('required');
    expect(screen.getByLabelText(/^charging-station operator \(cpo\)$/i)).not.toHaveAttribute('aria-required', 'true');
    expect(screen.queryByLabelText(/^plan\s*\*?$/i)).toBeNull();
  });

  it('associates persistent helper text with both ad-hoc identity fields', () => {
    // Arrange: Render the form in ad-hoc mode.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));

    // Act: Locate the identity fields and their visible helper text.
    const billingProvider = screen.getByLabelText(/^billing provider/i);
    const billingHelper = screen.getByText('Company or app that charged you');
    const cpo = screen.getByLabelText(/^charging-station operator \(cpo\)$/i);
    const cpoHelper = screen.getByText('Who operates the charger? Leave blank if unknown.');

    // Assert: Stable helper IDs are exposed through aria-describedby.
    expect(billingHelper).toHaveAttribute('id', 'ad-hoc-billing-provider-help');
    expect(billingProvider).toHaveAttribute('aria-describedby', billingHelper.getAttribute('id'));
    expect(cpoHelper).toHaveAttribute('id', 'ad-hoc-cpo-help');
    expect(cpo).toHaveAttribute('aria-describedby', cpoHelper.getAttribute('id'));
  });

  it('allows thin ad-hoc inputs to shrink within a 320px layout', () => {
    // Arrange: Render the dense ad-hoc form where input intrinsic width matters.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));

    // Act: Inspect identity and pricing inputs that share the thin-input primitive.
    const billingProvider = screen.getByLabelText(/^billing provider/i);
    const pricePerKwh = screen.getByLabelText(/price per kwh/i);

    // Assert: Both can shrink with their responsive container instead of forcing overflow.
    expect(billingProvider).toHaveClass('min-w-0');
    expect(pricePerKwh).toHaveClass('min-w-0');
  });

  it('announces and focuses a blank billing-provider error while retaining helper context', async () => {
    // Arrange: Fill every other required ad-hoc field.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: '0,59' } });
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: '   ' } });

    // Act: Submit the otherwise valid form.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: Exact validation copy is announced, described, and focused.
    const billingProvider = screen.getByLabelText(/^billing provider/i);
    const error = await screen.findByText('Billing provider is required');
    expect(error).toHaveAttribute('id', 'ad-hoc-billing-provider-error');
    expect(error.closest('[aria-live]')).toHaveAttribute('aria-live', 'polite');
    expect(billingProvider).toHaveAttribute('aria-invalid', 'true');
    expect(billingProvider).toHaveAttribute(
      'aria-describedby',
      'ad-hoc-billing-provider-help ad-hoc-billing-provider-error'
    );
    expect(billingProvider).toHaveFocus();
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('preserves source-specific values and ignores hidden validation when modes switch', async () => {
    // Arrange: Enter a plan provider, then create a visible ad-hoc validation error.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: 'Cariqa' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: '0,59' } });
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));
    expect(await screen.findByText('Billing provider is required')).toBeInTheDocument();

    // Act: Restore the ad-hoc value, switch away and back, then inspect both modes.
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: 'Cariqa' } });
    fireEvent.click(screen.getByRole('radio', { name: /charging plan/i }));
    expect(screen.queryByText('Billing provider is required')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/provider/i)).toHaveValue('p1');
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));

    // Assert: In-progress values survive without leaking hidden errors.
    expect(screen.getByLabelText(/^billing provider/i)).toHaveValue('Cariqa');
    expect(screen.queryByText('Provider is required')).not.toBeInTheDocument();
  });

  it('sets required and aria-required attributes on required controls', () => {
    // Arrange: Render in default charging-plan mode.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: Required controls are explicitly marked for forms and assistive tech.
    expect(screen.getByLabelText(/date/i)).toHaveAttribute('aria-required', 'true');
    expect(screen.getByLabelText(/provider/i)).toHaveAttribute('required');
    expect(screen.getByLabelText(/provider/i)).toHaveAttribute('aria-required', 'true');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveAttribute('required');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveAttribute('aria-required', 'true');
    expect(screen.getByLabelText(/kwh billed/i)).toHaveAttribute('required');
    expect(screen.getByLabelText(/kwh billed/i)).toHaveAttribute('aria-required', 'true');
  });

  it('uses numeric/decimal input modes for mobile optimization', () => {
    // Arrange: Render the form with default values.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    
    // Assert: Decimal and numeric fields request the correct mobile keyboards.
    const kwhInput = screen.getByLabelText(/kwh billed/i);
    expect(kwhInput).toHaveAttribute('inputMode', 'decimal');
    
    const startSocInput = screen.getByLabelText(/start soc/i);
    expect(startSocInput).toHaveAttribute('inputMode', 'numeric');
    expect(startSocInput).toHaveAttribute('placeholder', '20');
  });

  it('submits correctly with initial values', async () => {
    // Arrange: Seed edit-mode initial values for a complete session.
    const initialValues = {
      session_timestamp: new Date('2024-05-15'),
      provider_id: 'p1',
      tariff_plan_id: 't1',
      kwh_billed: 25.5,
      start_soc_percentage: undefined,
      end_soc_percentage: undefined,
      charging_type: 'AC' as const,
      pricing_context: 'standard' as const,
    };
    
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    
    // Act: Submit the form without changing initial values.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));
    
    // Assert: The prepared session should be passed to the submit callback.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalled();
    });
  });

  it('formats persisted kWh decimals with a comma in edit mode', () => {
    // Arrange: Persisted numeric values use JavaScript numbers internally.
    const initialValues = buildSessionFixture({
      kwh_billed: 45.2,
      kwh_added: 42.75,
    });

    // Act: Open the existing session in the editor.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Assert: User-facing decimal values follow European formatting.
    expect(screen.getByLabelText(/kwh billed/i)).toHaveValue('45,2');
    expect(screen.getByLabelText(/kwh added/i)).toHaveValue('42,75');
  });

  it('opens More details for a recorded zero kWh Added value', () => {
    // Arrange and act: open an edit with a recorded optional zero.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel}
      initialValues={buildSessionFixture({ kwh_added: 0 })} />);

    // Assert: the value is present and discoverable without another action.
    expect(screen.getByRole('button', { name: 'More details' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('textbox', { name: 'kWh Added' })).toHaveValue('0');
  });

  it('prefills plan selector from legacy tariff_id when tariff_plan_id is absent', () => {
    // Arrange: legacy session shape where only tariff_id exists.
    const initialValues = {
      session_timestamp: new Date('2024-05-15'),
      provider_id: 'p1',
      tariff_id: 't1',
      kwh_billed: 25.5,
      charging_type: 'AC' as const,
      pricing_context: 'roaming' as const,
    } as unknown as Partial<import('../../../infra/db').ChargingSession>;

    // Act: Render edit form with legacy initial values.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Assert: Legacy tariff id maps to the active logical tariff selection.
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(getLogicalTariffKey({
      provider_id: 'p1',
      name: 'P1 Home',
    }));
  });

  it('keeps edit provider and plan selected when active options hydrate', () => {
    // Arrange: Start with only historical fallback options available.
    const initialValues = buildSessionFixture({
      provider_id: 'p1',
      tariff_plan_id: 't1',
      session_mode: 'plan',
    });
    vi.mocked(useProviders).mockReturnValue({ providers: [], isLoading: true });
    vi.mocked(useChargingPlans).mockReturnValue(buildChargingPlansResult({
      isLoading: true,
    }));

    const { rerender } = render(
      <StrictMode>
        <SessionForm
          onSubmit={mockOnSubmit}
          onCancel={mockOnCancel}
          initialValues={initialValues}
        />
      </StrictMode>
    );

    expect(screen.getByLabelText(/provider/i)).toHaveValue('p1');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue('historical::t1');

    // Act: Replace historical fallbacks with asynchronously hydrated active options.
    vi.mocked(useProviders).mockReturnValue({
      providers: [{ id: 'p1', user_id: 'user-1', name: 'ChargePoint' }] as unknown as Provider[],
      isLoading: false,
    });
    setChargingPlansMock([
      buildPlanFixture({
        id: 't1',
        name: 'P1 Home',
      }),
    ]);
    rerender(
      <StrictMode>
        <SessionForm
          onSubmit={mockOnSubmit}
          onCancel={mockOnCancel}
          initialValues={initialValues}
        />
      </StrictMode>
    );

    // Assert: Native select values remain aligned with form state.
    expect(screen.getByLabelText(/provider/i)).toHaveValue('p1');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(getLogicalTariffKey({
      provider_id: 'p1',
      name: 'P1 Home',
    }));
  });

  it('renders one logical tariff option per provider plus normalized tariff name', () => {
    // Arrange: provider p1 has three raw versions of one logical tariff and one separate tariff.
    const planVersions = buildVersionedPlans();
    setChargingPlansMock({
      plans: buildCurrentPlansFromVersions(planVersions),
      planVersions,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Act: select provider p1 and inspect the logical tariff options.
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    const logicalOptions = Array.from(screen.getByLabelText(/^plan\s*\*?$/i).querySelectorAll('option'))
      .filter((option) => option.value);

    // Assert: raw versions collapse into one logical choice per tariff identity.
    expect(logicalOptions).toHaveLength(2);
    expect(logicalOptions.map((option) => option.textContent)).toEqual(['P1 Flex', 'P1 Home']);
  });

  it('changing the date updates displayed rates and submits the effective raw tariff version id', async () => {
    // Arrange: choose a logical tariff with multiple effective versions.
    const planVersions = buildVersionedPlans();
    setChargingPlansMock({
      plans: buildCurrentPlansFromVersions(planVersions),
      planVersions,
    });
    const logicalKey = getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), { target: { value: logicalKey } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    pickDate(/date/i, '2026-08-09');

    // Assert: the baseline date shows baseline pricing first.
    expect(screen.getByRole('radio', { name: /domestic ac\s+0,40 €\/kwh/i })).toBeInTheDocument();

    // Act: move into the promotion window and submit.
    pickDate(/date/i, '2026-08-10');
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: displayed prices and submitted raw persistence id follow the effective version.
    expect(screen.getByRole('radio', { name: /domestic ac\s+0,35 €\/kwh/i })).toBeInTheDocument();
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({
          tariff_plan_id: 'promo',
        }),
      }));
    });
  });

  it('shows a gap warning and blocks save when no tariff version applies on the selected date', async () => {
    // Arrange: create a logical tariff with a gap between raw versions.
    setChargingPlansMock([
      buildPlanFixture({ id: 'gap-provider-remains-eligible', name: 'P1 Flex', valid_from: utc('2024-01-01'), valid_to: null }),
      buildPlanFixture({
        id: 'gap-before',
        name: 'P1 Home',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-08-10'),
      }),
      buildPlanFixture({
        id: 'gap-after',
        name: 'P1 Home',
        valid_from: utc('2026-08-15'),
        valid_to: null,
      }),
    ]);
    const logicalKey = getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), { target: { value: logicalKey } });
    pickDate(/date/i, '2026-08-12');
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    const planSelect = screen.getByLabelText(/^plan\s*\*?$/i);
    const gapWarning = screen.getByText('No tariff version applies on the selected date');

    // Assert: The visible pre-submit gap guidance is announced by the plan select.
    expect(gapWarning).toHaveAttribute('id');
    expect(planSelect).toHaveAttribute('aria-describedby', gapWarning.getAttribute('id'));

    // Act: attempt to save in the uncovered date gap.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the form warns and does not submit a repriced session.
    expect(screen.getByText('No tariff version applies on the selected date')).toBeInTheDocument();
    await waitFor(() => expect(planSelect).toHaveFocus());
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('clears the gap warning after the user picks a date with an effective version', async () => {
    // Arrange: select a logical tariff whose chosen date starts in a gap.
    setChargingPlansMock([
      buildPlanFixture({ id: 'gap-provider-remains-eligible', name: 'P1 Flex', valid_from: utc('2024-01-01'), valid_to: null }),
      buildPlanFixture({
        id: 'gap-before',
        name: 'P1 Home',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-08-10'),
      }),
      buildPlanFixture({
        id: 'gap-after',
        name: 'P1 Home',
        valid_from: utc('2026-08-15'),
        valid_to: null,
      }),
    ]);
    const logicalKey = getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), { target: { value: logicalKey } });
    pickDate(/date/i, '2026-08-12');
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));
    expect(screen.getByText('No tariff version applies on the selected date')).toBeInTheDocument();

    // Act: move to a date covered by the later version.
    pickDate(/date/i, '2026-08-15');

    // Assert: the stale gap message is cleared before another submit.
    await waitFor(() => {
      expect(screen.queryByText('No tariff version applies on the selected date')).not.toBeInTheDocument();
    });
  });

  it('clears the gap message when the tariff data is extended over the selected date', async () => {
    // Arrange: a refused save for a date that the chosen tariff does not cover yet.
    const otherPlan = buildPlanFixture({ id: 'other', name: 'P1 Flex', valid_from: utc('2024-01-01'), valid_to: null });
    const endingPlan = buildPlanFixture({
      id: 'ending',
      name: 'P1 Home',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-10'),
    });
    setChargingPlansMock([otherPlan, endingPlan]);
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    const planSelect = screen.getByLabelText(/^plan\s*\*?$/i);
    fireEvent.change(planSelect, {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    pickDate(/date/i, '2026-08-12');
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));
    await waitFor(() => expect(planSelect).toHaveAttribute('aria-invalid', 'true'));

    // Act: another tab removes the end date.
    setChargingPlansMock([otherPlan, { ...endingPlan, valid_to: null }]);
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert
    await waitFor(() => {
      expect(screen.queryByText('No tariff version applies on the selected date')).not.toBeInTheDocument();
    });
    expect(planSelect).toHaveAttribute('aria-invalid', 'false');
  });

  it('reopens persisted roaming sessions with roaming pricing context', async () => {
    // Arrange: existing session preserves roaming mode.
    const initialValues = {
      session_timestamp: new Date('2024-05-15'),
      provider_id: 'p1',
      tariff_plan_id: 't1',
      kwh_billed: 25.5,
      charging_type: 'AC' as const,
      session_mode: 'plan' as const,
      pricing_context: 'roaming' as const,
    } as unknown as Partial<import('../../../infra/db').ChargingSession>;

    // Act: Render and submit unchanged edit values.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    expect(screen.getByRole('radio', { name: /roaming ac\s+0,50 €\/kwh/i })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: Stored roaming context is preserved through re-save.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({ pricing_context: 'roaming', session_mode: 'plan' }),
          mode: 'new',
        })
      );
    });
  });

  it('renders pricing source as read-only while keeping persisted plan values visible', () => {
    // Arrange: the persisted provider and plan are absent from active hook results.
    vi.mocked(useProviders).mockReturnValue({ providers: [], isLoading: false });
    vi.mocked(useChargingPlans).mockReturnValue(buildChargingPlansResult({
      isLoading: false,
    }));
    const initialValues = buildSessionFixture({
      id: 'session-plan-edit',
      provider_id: 'retired-provider',
      provider_name_snapshot: 'Retired Provider',
      tariff_plan_id: 'retired-plan',
      charging_plan_name_snapshot: 'Retired Plan',
      session_mode: 'plan',
    });

    // Act: render edit mode.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Assert: source is fixed and historical selections remain represented.
    expect(screen.getByText('Charging Plan')).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /charging plan/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /ad-hoc/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/provider/i)).toHaveValue('retired-provider');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue('historical::retired-plan');
  });

  it('does not keep a historical plan selectable after changing edit mode to another provider', async () => {
    // Arrange: edit mode starts with a retired plan tied to the original provider.
    const initialValues = buildSessionFixture({
      id: 'session-provider-swap',
      provider_id: 'p1',
      provider_name_snapshot: 'ChargePoint',
      tariff_plan_id: 'retired-plan',
      charging_plan_name_snapshot: 'Retired ChargePoint Plan',
      session_mode: 'plan',
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Assert: the historical plan is initially represented for the original provider.
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue('historical::retired-plan');

    // Act: switch the provider to a different provider that has its own live plan.
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p2' } });

    // Assert: the stale historical plan is cleared and replaced by the valid p2 plan.
    await waitFor(() => {
      expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(getLogicalTariffKey({
        provider_id: 'p2',
        name: 'P2 Solo',
      }));
    });
    const optionValues = Array.from(screen.getByLabelText(/^plan\s*\*?$/i).querySelectorAll('option'))
      .map((option) => option.getAttribute('value'));
    expect(optionValues).not.toContain('historical::retired-plan');
  });

  it('preserves snapshots and the stored selection for an unchanged plan edit', async () => {
    // Arrange: current hooks contain changed prices for the same ids.
    const initialValues = buildSessionFixture({
      id: 'session-plan-stable',
      provider_id: 'p1',
      tariff_plan_id: 't1',
      plan_selection_id: 'selection-old',
      kwh_billed: 25,
      applied_price_per_kwh: 40,
      applied_session_fee: 100,
      price_snapshot: { label: 'Historical Plan', kWhPrice: 40, sessionFee: 100 },
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '30' } });

    // Act: save without changing provider, plan, date, or rate.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the stored selection is kept and historical prices calculate the total.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledTimes(1);
    });
    expect(mockOnSubmit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      session: expect.objectContaining({
        id: 'session-plan-stable',
        tariff_plan_id: 't1',
        plan_selection_id: 'selection-old',
        price_snapshot: { label: 'Historical Plan', kWhPrice: 40, sessionFee: 100 },
        total_cost: 1300,
        session_timestamp: initialValues.session_timestamp,
      }),
    }));
    expect(mockOnSubmit.mock.calls[0]?.[0]?.mode).toBe('edit');
  });

  it('resolves a retired tariff for its historical date but rejects the same tariff after retirement', async () => {
    // Arrange: A retired version closes after August 16 with no later applicable version.
    const retiredPlan = buildPlanFixture({
      id: 'retired-version',
      name: 'P1 Retired',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-17'),
    });
    setChargingPlansMock([retiredPlan]);
    render(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={{ session_timestamp: utc('2026-08-16') } as Partial<ChargingSession>}
      />
    );
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey(retiredPlan) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '25' } });
    pickDate(/date/i, '2026-08-16');

    // Act: Save once on the inclusive final active date, then once after retirement.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ tariff_plan_id: retiredPlan.id }),
    })));
    pickDate(/date/i, '2026-08-17');
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: Historical pricing remains available, but the following UTC day is not persisted.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledTimes(1));
  });

  it('preserves an existing retired session snapshot and total without repricing it', async () => {
    // Arrange: The existing session references a version that retired after its historical date.
    const retiredPlan = buildPlanFixture({
      id: 'retired-version',
      name: 'P1 Retired',
      valid_from: utc('2026-01-01'),
      valid_to: utc('2026-08-17'),
      ac_price_per_kwh: 40,
      session_fee: 100,
    });
    setChargingPlansMock([retiredPlan]);
    const initialValues = buildSessionFixture({
      id: 'retired-session',
      session_timestamp: utc('2026-08-16'),
      tariff_plan_id: retiredPlan.id,
      plan_selection_id: 'retired-selection',
      price_snapshot: { label: 'ChargePoint P1 Retired', kWhPrice: 40, sessionFee: 100 },
      applied_price_per_kwh: 40,
      applied_session_fee: 100,
      total_cost: 1100,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Act: Save the unchanged historical session after the tariff has retired.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: Retirement does not rewrite stored tariff identity, snapshot, or total.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({
        tariff_plan_id: retiredPlan.id,
        price_snapshot: initialValues.price_snapshot,
        total_cost: 1100,
      }),
    })));
    expect(mockOnSubmit.mock.calls[0]?.[0]?.mode).toBe('edit');
  });

  it('preserves raw identities and pricing when the referenced tariff is deleted and its provider is ineligible', async () => {
    // Arrange: The original owner retains a saved session after its provider tariff was deleted.
    const deletedPlan = buildPlanFixture({
      id: 'deleted-historical-version',
      name: 'P1 Deleted',
      deleted_at: utc('2026-08-11'),
      ac_price_per_kwh: 40,
      session_fee: 100,
    });
    setChargingPlansMock([deletedPlan]);
    const initialValues = buildSessionFixture({
      id: 'deleted-historical-session',
      session_timestamp: utc('2026-08-12'),
      tariff_plan_id: deletedPlan.id,
      plan_selection_id: 'deleted-historical-selection',
      price_snapshot: { label: 'ChargePoint P1 Deleted', kWhPrice: 40, sessionFee: 100 },
      applied_price_per_kwh: 40,
      applied_session_fee: 100,
      total_cost: 1100,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    expect(screen.getByLabelText(/provider/i)).toHaveValue(initialValues.provider_id);
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(`historical::${deletedPlan.id}`);
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Receipt note added later' } });

    // Act: Save an unrelated note edit without selecting a newly eligible tariff.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: Historical raw identifiers and the exact pricing snapshot remain untouched.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledTimes(1));
    expect(mockOnSubmit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      session: expect.objectContaining({
        provider_id: initialValues.provider_id,
        tariff_plan_id: deletedPlan.id,
        plan_selection_id: initialValues.plan_selection_id,
        price_snapshot: initialValues.price_snapshot,
        total_cost: initialValues.total_cost,
        notes: 'Receipt note added later',
      }),
    }));
    expect(mockOnSubmit.mock.calls[0]?.[0]?.mode).toBe('edit');
  });

  it('saves an unchanged snapshot when the original provider and tariff are absent from active queries', async () => {
    // Arrange: Historical session identities remain owner-matched even when both active queries omit them.
    vi.mocked(useProviders).mockReturnValue({ providers: [], isLoading: false });
    vi.mocked(useChargingPlans).mockReturnValue(buildChargingPlansResult({ isLoading: false }));
    const initialValues = buildSessionFixture({
      id: 'missing-historical-session',
      provider_id: 'missing-original-provider',
      provider_name_snapshot: 'Original Provider',
      tariff_plan_id: 'missing-original-tariff',
      plan_selection_id: 'missing-original-selection',
      charging_plan_name_snapshot: 'Original Tariff',
      price_snapshot: { label: 'Original Provider Original Tariff', kWhPrice: 40, sessionFee: 100 },
      applied_price_per_kwh: 40,
      applied_session_fee: 100,
      total_cost: 1100,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    expect(screen.getByLabelText(/provider/i)).toHaveValue(initialValues.provider_id);
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(`historical::${initialValues.tariff_plan_id}`);
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Saved with original pricing' } });

    // Act: Save a note-only edit while no active provider or plan can be selected.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: Missing live rows do not replace raw identifiers or historical pricing.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledTimes(1));
    expect(mockOnSubmit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      session: expect.objectContaining({
        provider_id: initialValues.provider_id,
        provider_name_snapshot: initialValues.provider_name_snapshot,
        tariff_plan_id: initialValues.tariff_plan_id,
        plan_selection_id: initialValues.plan_selection_id,
        price_snapshot: initialValues.price_snapshot,
        total_cost: initialValues.total_cost,
        notes: 'Saved with original pricing',
      }),
    }));
    expect(mockOnSubmit.mock.calls[0]?.[0]?.mode).toBe('edit');
  });

  it('preserves the original exact timestamp when the visible edit date is unchanged', async () => {
    // Arrange: persisted sessions may store a non-midnight UTC timestamp.
    const originalTimestamp = new Date('2026-06-01T14:37:12.000Z');
    const initialValues = buildSessionFixture({
      id: 'session-plan-same-day',
      session_timestamp: originalTimestamp,
      plan_selection_id: 'selection-original',
      price_snapshot: { label: 'Historical Plan', kWhPrice: 40, sessionFee: 0 },
      applied_price_per_kwh: 40,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '30' } });

    // Act: save without changing the visible calendar date.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: unchanged visible date keeps the persisted timestamp and avoids repricing writes.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledTimes(1);
    });
    expect(mockOnSubmit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      session: expect.objectContaining({
        tariff_plan_id: initialValues.tariff_plan_id,
        session_timestamp: originalTimestamp,
        plan_selection_id: 'selection-original',
        total_cost: 1200,
      }),
    }));
    expect(mockOnSubmit.mock.calls[0]?.[0]?.mode).toBe('edit');
  });

  it('changing only billed kWh keeps the stored tariff selection', async () => {
    // Arrange: edit a persisted plan session without changing provider, date, or rate.
    const initialValues = buildSessionFixture({
      id: 'session-billed-only',
      tariff_plan_id: 't1',
      plan_selection_id: 'selection-preserved',
      price_snapshot: { label: 'Historical Plan', kWhPrice: 40, sessionFee: 0 },
      applied_price_per_kwh: 40,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '31' } });

    // Act: save the usage-only edit.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the request keeps the stored tariff, selection and price snapshot.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledTimes(1);
    });
    expect(mockOnSubmit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      session: expect.objectContaining({
        tariff_plan_id: 't1',
        plan_selection_id: 'selection-preserved',
        price_snapshot: { label: 'Historical Plan', kWhPrice: 40, sessionFee: 0 },
      }),
    }));
    expect(mockOnSubmit.mock.calls[0]?.[0]?.mode).toBe('edit');
  });

  it('submits an edit with the stored timestamp after a deliberate plan pricing change', async () => {
    // Arrange: edit an existing session and switch its charging rate.
    const originalTimestamp = new Date('2026-06-01T14:37:12.000Z');
    const initialValues = buildSessionFixture({
      id: 'session-plan-change',
      session_timestamp: originalTimestamp,
      provider_id: 'p1',
      tariff_plan_id: 't1',
      charging_type: 'AC',
      pricing_context: 'standard',
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Act: select the roaming AC rate and save.
    fireEvent.click(screen.getByRole('radio', { name: /roaming ac/i }));
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: repricing keeps the stored time of day.
    await waitFor(() => expect(mockOnSubmit).toHaveBeenCalled());
    expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({
        id: 'session-plan-change',
        pricing_context: 'roaming',
        session_timestamp: originalTimestamp,
      }),
      mode: 'edit',
    }));
  });

  it('changing the visible date can resolve a new raw version without relying on connectivity state', async () => {
    // Arrange: edit an existing logical tariff while the browser reports offline.
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    const planVersions = buildVersionedPlans();
    setChargingPlansMock({
      plans: buildCurrentPlansFromVersions(planVersions),
      planVersions,
    });
    const initialValues = buildSessionFixture({
      id: 'session-date-reprice',
      session_timestamp: utc('2026-08-09'),
      tariff_plan_id: 'baseline',
      plan_selection_id: 'selection-baseline',
      charging_plan_name_snapshot: 'P1 Home',
      price_snapshot: { label: 'ChargePoint P1 Home', kWhPrice: 40, sessionFee: 0 },
      applied_price_per_kwh: 40,
      applied_ac_price_per_kwh: 40,
      applied_dc_price_per_kwh: 60,
      applied_roaming_ac_price_per_kwh: 50,
      applied_roaming_dc_price_per_kwh: 70,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    pickDate(/date/i, '2026-08-10');

    // Act: save after crossing into the promotion effective date.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: offline mode still resolves locally and submits the effective raw version.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({
          tariff_plan_id: 'promo',
        }),
        mode: 'edit',
      }));
    });
  });

  describe.each(['America/New_York', 'Europe/Berlin'])('UTC session calendar day in %s', (timeZone) => {
    beforeEach(() => {
      vi.stubEnv('TZ', timeZone);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    function renderVersionedEdit(timestamp: Date, tariffPlanId: string, kWhPrice: number): ChargingSession {
      const planVersions = buildVersionedPlans();
      setChargingPlansMock({ plans: buildCurrentPlansFromVersions(planVersions), planVersions });
      const initialValues = buildSessionFixture({
        session_timestamp: timestamp,
        tariff_plan_id: tariffPlanId,
        price_snapshot: { label: 'Historical Plan', kWhPrice, sessionFee: 0 },
        applied_price_per_kwh: kWhPrice,
      });
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
      return initialValues;
    }

    it.each([
      { stored: '2026-08-10T00:00:00.000Z', shown: '10.08.2026', planId: 'promo', price: 35, roamingPrice: 45 },
      { stored: '2026-08-09T23:30:00.000Z', shown: '09.08.2026', planId: 'baseline', price: 40, roamingPrice: 50 },
    ])('shows $shown for $stored and reprices from that day\'s tariff version', async ({ stored, shown, planId, price, roamingPrice }) => {
      // Arrange
      const initialValues = renderVersionedEdit(new Date(stored), planId, price);
      expect(screen.getByRole('button', { name: /date/i })).toHaveTextContent(shown);

      // Act
      fireEvent.click(screen.getByRole('radio', { name: /roaming ac/i }));
      fireEvent.click(screen.getByRole('button', { name: /save session/i }));

      // Assert
      await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledTimes(1));
      expect(mockOnSubmit.mock.calls[0]?.[0]?.session).toEqual(expect.objectContaining({
        session_timestamp: initialValues.session_timestamp,
        tariff_plan_id: planId,
        price_snapshot: expect.objectContaining({ kWhPrice: roamingPrice }),
      }));
    });

    it('keeps the stored timestamp and snapshot when only usage changes', async () => {
      // Arrange
      const initialValues = renderVersionedEdit(utc('2026-08-10'), 'promo', 33);
      fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '30' } });

      // Act
      fireEvent.click(screen.getByRole('button', { name: /save session/i }));

      // Assert
      await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledTimes(1));
      expect(mockOnSubmit.mock.calls[0]?.[0]?.session).toEqual(expect.objectContaining({
        session_timestamp: initialValues.session_timestamp,
        tariff_plan_id: 'promo',
        price_snapshot: initialValues.price_snapshot,
      }));
      expect(mockOnSubmit.mock.calls[0]?.[0]?.mode).toBe('edit');
    });

    it('defaults a new session to the local calendar day', () => {
      // Arrange: a local time shortly before midnight, on a different UTC day in one of the zones.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 7, 10, timeZone === 'Europe/Berlin' ? 0 : 23, 30));

      // Act
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

      // Assert
      expect(screen.getByRole('button', { name: /date/i })).toHaveTextContent('10.08.2026');
    });
  });

  it('keeps edit mode open and shows the submit error when persistence rejects', async () => {
    // Arrange: reject the parent persistence callback.
    mockOnSubmit.mockRejectedValueOnce(new Error('Local update failed'));
    render(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={buildSessionFixture({ id: 'session-error' })}
      />
    );

    // Act: submit the edit.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the existing submit-level error pattern remains active.
    expect(await screen.findByRole('alert')).toHaveTextContent('Local update failed');
    expect(screen.getByRole('heading', { name: 'Edit Session' })).toBeInTheDocument();
    expect(mockOnCancel).not.toHaveBeenCalled();
  });

  it('maps an ad-hoc tariff conflict to actionable billing-provider guidance', async () => {
    // Arrange: reject a valid ad-hoc submission because a saved tariff applies on its date.
    mockOnSubmit.mockRejectedValueOnce(new AdHocTariffConflictError());
    render(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={buildSessionFixture({
          id: 'session-ad-hoc-conflict',
          provider_id: null,
          provider_name_snapshot: 'ChargePoint',
          session_mode: 'ad_hoc',
          tariff_plan_id: null,
          plan_selection_id: null,
          pricing_context: 'ad_hoc',
          charging_plan_name_snapshot: null,
          ad_hoc_pricing: {
            cpoName: 'FastNet',
            pricePerKwh: 59,
            pricePerSession: null,
            receiptUrl: null,
            notes: null,
          },
          price_snapshot: { label: 'Ad-Hoc', kWhPrice: 59 },
          applied_price_per_kwh: 59,
          applied_session_fee: 0,
        })}
      />
    );

    // Act: submit the otherwise valid ad-hoc session.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the conflict is actionable at the billing-provider field, without a generic root error.
    const billingProvider = screen.getByLabelText(/^billing provider/i);
    const guidance = await screen.findByText(/saved tariff applies on the selected date/i);
    const guidanceId = guidance.getAttribute('id');
    expect(guidanceId).toBeTruthy();
    expect(guidance).toHaveTextContent(/keep the original billing provider and date/i);
    expect(guidance).toHaveTextContent(/cancel and create a charging plan session/i);
    expect(billingProvider).toHaveAttribute('aria-invalid', 'true');
    expect(billingProvider).toHaveAttribute('aria-describedby', expect.stringContaining(guidanceId ?? ''));
    expect(billingProvider).toHaveFocus();
    expect(screen.queryByText(/saved charging plan is active/i)).not.toBeInTheDocument();
  });

  describe('when a save is refused while the form still shows the tariff', () => {
    const message = 'No tariff version applies on the selected date';

    /** Submits a session that the save refuses; the mocked tariff data never changes. */
    async function submitRefusedSession() {
      const planVersions = buildVersionedPlans();
      setChargingPlansMock({ plans: buildCurrentPlansFromVersions(planVersions), planVersions });
      mockOnSubmit.mockRejectedValueOnce(new TariffVersionUnavailableError());
      const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      pickDate(/date/i, '2026-07-10');
      fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
      const plan = screen.getByLabelText(/^plan\s*\*?$/i);
      fireEvent.change(plan, { target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) } });
      fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
      fireEvent.click(screen.getByRole('button', { name: /save session/i }));
      await screen.findByText(message);
      return { plan, rerender };
    }

    it('keeps the message on the Plan field and leaves later focus changes alone', async () => {
      // Arrange and act: the helper fills in and submits the session.
      const { plan } = await submitRefusedSession();

      // Assert: the Plan field carries the message and the focus, without a generic error.
      const guidance = screen.getByText(message);
      expect(plan).toHaveFocus();
      expect(plan).toHaveAttribute('aria-invalid', 'true');
      expect(plan).toHaveAttribute('aria-describedby', guidance.id);
      expect(plan).toHaveValue(getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // Act: continue in another field.
      openMoreDetails();
      const notes = screen.getByRole('textbox', { name: 'Notes' });
      await userEvent.type(notes, 'Row 3');

      // Assert
      expect(notes).toHaveFocus();
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.getByLabelText(/kwh billed/i)).toHaveValue('10');
    });

    it('removes the message when the account changes', async () => {
      // Arrange
      const { rerender } = await submitRefusedSession();

      // Act
      vi.mocked(useAuth).mockReturnValue({
        user: authUser('user-2'), loading: false, session: null, signIn: vi.fn(), signOut: vi.fn(),
      });
      rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

      // Assert
      await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
    });

    it.each<[string, () => void]>([
      ['plan', () => fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
        target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Flex' }) },
      })],
      ['provider', () => fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p2' } })],
      ['date', () => pickDate(/date/i, '2026-07-11')],
      ['pricing source', () => {
        fireEvent.click(screen.getByRole('radio', { name: 'Ad-Hoc' }));
        fireEvent.click(screen.getByRole('radio', { name: 'Charging Plan' }));
      }],
    ])('removes the message when the user changes the %s', async (_field, change) => {
      // Arrange
      await submitRefusedSession();

      // Act
      change();

      // Assert
      await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
    });
  });

  it('opens in ad-hoc mode and clears stale tariff_plan_id from legacy initial values', async () => {
    // Arrange: newer payload without compatibility field should map mode on load.
    const initialValues = {
      session_timestamp: new Date('2024-05-15'),
      provider_id: 'p1',
      provider_name_snapshot: 'ChargePoint',
      tariff_plan_id: 't1',
      kwh_billed: 25.5,
      charging_type: 'AC' as const,
      session_mode: 'ad_hoc' as const,
      ad_hoc_pricing: {
        cpoName: 'FastNet',
        pricePerKwh: 59
      },
    } as unknown as Partial<import('../../../infra/db').ChargingSession>;

    // Act: Render with ad-hoc initial values.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    // Assert: ad-hoc fields are visible.
    expect(screen.getByLabelText(/^charging-station operator \(cpo\)$/i)).toBeDefined();
    expect(screen.getByLabelText(/^billing provider/i)).toHaveValue('ChargePoint');
    expect(screen.queryByLabelText(/^plan\s*\*?$/i)).toBeNull();

    // Act: submit without touching pricing source fields.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: stale plan id is normalized away for ad-hoc submissions.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            session_mode: 'ad_hoc',
            tariff_plan_id: null,
          }),
        })
      );
    });
  });

  it('submits a retired-provider ad-hoc edit when pricing remains ad-hoc and valid', async () => {
    // Arrange: the saved provider no longer exists in the live provider list.
    const initialValues = buildSessionFixture({
      id: 'session-retired-ad-hoc',
      provider_id: null,
      provider_name_snapshot: 'Retired Provider',
      session_mode: 'ad_hoc',
      tariff_plan_id: null,
      plan_selection_id: null,
      pricing_context: 'ad_hoc',
      charging_plan_name_snapshot: null,
      ad_hoc_pricing: {
        cpoName: 'FastNet',
        pricePerKwh: 59,
        pricePerSession: 150,
        receiptUrl: null,
        notes: null,
        otherFees: undefined,
      },
      price_snapshot: { label: 'Ad-Hoc', kWhPrice: 59, sessionFee: 150 },
      applied_price_per_kwh: 59,
      applied_session_fee: 150,
      total_cost: 1625,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Act: update both identities and submit the otherwise valid edit.
    expect(screen.getByLabelText(/^billing provider/i)).toHaveValue('Retired Provider');
    expect(screen.getByLabelText(/^charging-station operator \(cpo\)$/i)).toHaveValue('FastNet');
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: '  Cariqa  ' } });
    fireEvent.change(screen.getByLabelText(/^charging-station operator \(cpo\)$/i), { target: { value: '  TEAG  ' } });
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Updated note' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: edit submission preserves the billing-provider snapshot without restoring a provider link.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            id: 'session-retired-ad-hoc',
            session_mode: 'ad_hoc',
            provider_id: null,
            provider_name_snapshot: 'Cariqa',
            tariff_plan_id: null,
            ad_hoc_pricing: expect.objectContaining({
              cpoName: 'TEAG',
              pricePerKwh: 59,
              pricePerSession: 150,
              notes: 'Updated note',
            }),
          }),
        })
      );
    });
  });

  it('clears an existing optional CPO when an ad-hoc edit submits it blank', async () => {
    // Arrange: edit a valid ad-hoc session that currently has an operator snapshot.
    const initialValues = buildSessionFixture({
      id: 'session-clear-cpo',
      provider_id: null,
      provider_name_snapshot: 'Cariqa',
      session_mode: 'ad_hoc',
      tariff_plan_id: null,
      plan_selection_id: null,
      pricing_context: 'ad_hoc',
      charging_plan_name_snapshot: 'Ad-Hoc',
      ad_hoc_pricing: {
        cpoName: 'TEAG',
        pricePerKwh: 59,
        pricePerSession: null,
        receiptUrl: null,
        notes: null,
      },
      price_snapshot: { label: 'Ad-Hoc', kWhPrice: 59 },
      applied_price_per_kwh: 59,
      applied_session_fee: 0,
      total_cost: 1505,
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Act: clear the optional operator and save.
    fireEvent.change(screen.getByLabelText(/^charging-station operator \(cpo\)$/i), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the prepared edit explicitly replaces the prior snapshot with unavailable.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({
          provider_name_snapshot: 'Cariqa',
          ad_hoc_pricing: expect.objectContaining({ cpoName: null }),
        }),
      }));
    });
  });

  describe('optional ad-hoc fees', () => {
    function enterNewSession() {
      render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
      fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: 'Cariqa' } });
      fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '20' } });
      fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: '0,50' } });
    }

    function savedSession(pricing: Partial<AdHocPricingSnapshot> = {}) {
      return buildSessionFixture({
        id: 'ad-hoc-fee-edit',
        session_mode: 'ad_hoc',
        provider_id: null,
        provider_name_snapshot: 'Cariqa',
        tariff_plan_id: null,
        plan_selection_id: null,
        pricing_context: 'ad_hoc',
        kwh_billed: 20,
        applied_price_per_kwh: 50,
        price_snapshot: { label: 'Ad-Hoc', kWhPrice: 50 },
        ad_hoc_pricing: { pricePerKwh: 50, receiptUrl: 'https://example.com/receipt', ...pricing },
      });
    }

    it.each([
      ['5,00', '', 500, undefined, 1500],
      ['€5,00', '', 500, undefined, 1500],
      ['', '5,00', undefined, 500, 1500],
      ['', '€5,00', undefined, 500, 1500],
      ['0', '€0.00', 0, 0, 1000],
      ['0.01', '1.234,56 €', 1, 123456, 124457],
      ['€1,234.56', '0,01', 123456, 1, 124457],
      ['21474826,46', '0,01', 2147482646, 1, 2147483647],
    ] as const)('saves Session fee "%s" and Other fees "%s" as exact cents', async (fee, other, feeCents, otherCents, total) => {
      // Arrange
      enterNewSession();
      fireEvent.change(screen.getByLabelText('Session fee'), { target: { value: fee } });
      fireEvent.change(screen.getByLabelText('Other fees'), { target: { value: other } });

      // Act
      fireEvent.click(screen.getByRole('button', { name: /save session/i }));

      // Assert
      await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledOnce());
      const { session } = mockOnSubmit.mock.calls[0][0];
      expect(session.total_cost).toBe(total);
      expect(session.ad_hoc_pricing?.pricePerSession).toBe(feeCents);
      expect(session.ad_hoc_pricing?.otherFees).toEqual(
        otherCents == null ? undefined : [{ label: 'Other fees', amount: otherCents }]
      );
    });

    it.each([
      ['1.234', '1,2x', 'Session fee'],
      ['', '€5€', 'Other fees'],
      ['21474836,48', '', 'Session fee'],
      ['21474826,47', '0,01', 'Other fees'],
    ])('blocks invalid create amounts "%s" and "%s" and focuses %s', async (fee, other, field) => {
      // Arrange
      enterNewSession();
      fireEvent.change(screen.getByLabelText('Session fee'), { target: { value: fee } });
      fireEvent.change(screen.getByLabelText('Other fees'), { target: { value: other } });

      // Act
      fireEvent.click(screen.getByRole('button', { name: /save session/i }));

      // Assert
      const invalid = screen.getByLabelText(field);
      await waitFor(() => expect(invalid).toHaveFocus());
      expect(invalid).toHaveAttribute('aria-invalid', 'true');
      expect(invalid).toHaveAccessibleDescription(/5,00/);
      expect(screen.getByLabelText('Session fee')).toHaveValue(fee);
      expect(screen.getByLabelText('Other fees')).toHaveValue(other);
      expect(mockOnSubmit).not.toHaveBeenCalled();
    });

    it.each(['Session fee', 'Other fees'])('keeps pasted lines from becoming a different amount in %s', async field => {
      // Arrange
      const user = userEvent.setup();
      enterNewSession();
      const input = screen.getByLabelText<HTMLInputElement>(field);
      await user.type(input, '345');
      input.setSelectionRange(1, 2);

      // Act
      await user.paste('1\r\n2');
      await user.click(screen.getByRole('button', { name: /save session/i }));

      // Assert
      await waitFor(() => expect(mockScrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' })));
      expect(input).toHaveFocus();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input).toHaveValue('31↵25');
      expect(input).toHaveAccessibleDescription(/line break/i);
      expect(mockOnSubmit).not.toHaveBeenCalled();
    });

    it('leaves the stored receipt and queue intact until both invalid edits are corrected', async () => {
      // Arrange
      const initial = savedSession();
      const submit = vi.fn(saveSession);
      const entries = () => db.sync_outbox.filter(row => row.table_name === 'sessions' && row.payload.id === initial.id);
      await saveSession({ session: initial, mode: 'new' });
      try {
        const queued = await entries().toArray();
        expect(queued).toHaveLength(1);
        render(<SessionForm initialValues={initial} onSubmit={submit} onCancel={mockOnCancel} />);
        const fee = screen.getByLabelText('Session fee');
        const other = screen.getByLabelText('Other fees');
        const save = screen.getByRole('button', { name: /save session/i });

        // Act
        fireEvent.change(fee, { target: { value: '-1' } });
        fireEvent.change(other, { target: { value: '1,2x' } });
        fireEvent.click(save);

        // Assert
        await waitFor(() => expect(fee).toHaveFocus());
        expect(fee).toHaveValue('-1');
        expect(other).toHaveValue('1,2x');
        expect(other).toHaveAccessibleDescription(/5,00/);
        expect(submit).not.toHaveBeenCalled();
        expect(await db.sessions.get(initial.id)).toEqual(initial);
        expect(await entries().toArray()).toEqual(queued);

        // Act
        fireEvent.change(fee, { target: { value: '€5,00' } });
        fireEvent.change(other, { target: { value: '0,00 €' } });
        fireEvent.click(save);

        // Assert
        await waitFor(async () => expect(await entries().count()).toBe(2));
        expect(submit).toHaveBeenCalledOnce();
        expect(await db.sessions.get(initial.id)).toMatchObject({
          total_cost: 1500,
          ad_hoc_pricing: { pricePerSession: 500, otherFees: [{ label: 'Other fees', amount: 0 }] },
        });
      } finally {
        await entries().delete();
        await db.sessions.delete(initial.id);
      }
    });

    it('preserves zero-total itemization on an unrelated edit and allows explicit clearing', async () => {
      // Arrange
      const receipt = savedSession({
        pricePerSession: 0,
        notes: 'Original receipt note',
        otherFees: [{ label: 'Parking', amount: 0, notes: 'Waived' }],
      });
      render(<SessionForm initialValues={receipt} onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      const other = screen.getByLabelText('Other fees');
      const save = screen.getByRole('button', { name: /save session/i });

      // Act
      fireEvent.change(screen.getByRole('textbox', { name: 'Odometer' }), { target: { value: '28000' } });
      fireEvent.click(save);

      // Assert
      await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledOnce());
      expect(other).toHaveValue('0,00');
      expect(mockOnSubmit.mock.calls[0][0].session.ad_hoc_pricing).toMatchObject(receipt.ad_hoc_pricing!);

      // Act
      fireEvent.change(other, { target: { value: '' } });
      fireEvent.change(screen.getByLabelText('Session fee'), { target: { value: '' } });
      fireEvent.click(save);

      // Assert
      await waitFor(() => expect(mockOnSubmit).toHaveBeenCalledTimes(2));
      const cleared = mockOnSubmit.mock.calls[1][0].session.ad_hoc_pricing;
      expect(cleared?.otherFees).toBeUndefined();
      expect(cleared?.pricePerSession).toBeUndefined();
    });
  });

  it('prefills ad-hoc other fees using the summed persisted fee amount', () => {
    // Arrange: start from multiple stored other-fee rows.
    const initialValues = buildSessionFixture({
      id: 'session-ad-hoc-fee-sum',
      session_mode: 'ad_hoc',
      tariff_plan_id: null,
      plan_selection_id: null,
      pricing_context: 'ad_hoc',
      charging_plan_name_snapshot: null,
      ad_hoc_pricing: {
        cpoName: 'FastNet',
        pricePerKwh: 59,
        pricePerSession: 150,
        otherFees: [
          { label: 'Parking', amount: 50, notes: 'First hour' },
          { label: 'Idle', amount: 125, notes: 'Overstay' },
        ],
      },
    });

    // Act: render the edit form.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Assert: the simplified UI shows the aggregate fee amount.
    expect(screen.getByLabelText(/other fees/i)).toHaveValue('1,75');
  });

  it('preserves ad-hoc other-fee entries when the aggregate fee amount is unchanged', async () => {
    // Arrange: edit an ad-hoc session with multiple stored fee rows.
    const initialValues = buildSessionFixture({
      id: 'session-ad-hoc-unchanged-fees',
      session_mode: 'ad_hoc',
      tariff_plan_id: null,
      plan_selection_id: null,
      pricing_context: 'ad_hoc',
      charging_plan_name_snapshot: null,
      ad_hoc_pricing: {
        cpoName: 'FastNet',
        pricePerKwh: 59,
        pricePerSession: 150,
        otherFees: [
          { label: 'Parking', amount: 50, notes: 'First hour' },
          { label: 'Idle', amount: 125, notes: 'Overstay' },
        ],
      },
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Updated note' } });

    // Act: submit without changing the aggregate other-fees value.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: stored rows survive untouched.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({
          ad_hoc_pricing: expect.objectContaining({
            otherFees: [
              { label: 'Parking', amount: 50, notes: 'First hour' },
              { label: 'Idle', amount: 125, notes: 'Overstay' },
            ],
          }),
        }),
      }));
    });
  });

  it('collapses ad-hoc other fees to one synthesized row when the aggregate amount changes', async () => {
    // Arrange: edit an ad-hoc session with multiple stored fee rows.
    const initialValues = buildSessionFixture({
      id: 'session-ad-hoc-changed-fees',
      session_mode: 'ad_hoc',
      tariff_plan_id: null,
      plan_selection_id: null,
      pricing_context: 'ad_hoc',
      charging_plan_name_snapshot: null,
      ad_hoc_pricing: {
        cpoName: 'FastNet',
        pricePerKwh: 59,
        pricePerSession: 150,
        otherFees: [
          { label: 'Parking', amount: 50, notes: 'First hour' },
          { label: 'Idle', amount: 125, notes: 'Overstay' },
        ],
      },
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);
    fireEvent.change(screen.getByLabelText(/other fees/i), { target: { value: '2,50' } });

    // Act: submit with a changed aggregate fee total.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the simplified UI rewrites the collection to one synthetic row.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({
          ad_hoc_pricing: expect.objectContaining({
            otherFees: [{ label: 'Other fees', amount: 250 }],
          }),
        }),
      }));
    });
  });

  it('submits with optional SoC left empty', async () => {
    // Arrange: Render form with required provider/tariff defaults.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10,0' } });
    fireEvent.change(screen.getByLabelText(/start soc/i), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText(/end soc/i), { target: { value: '' } });

    // Act: Submit with blank SoC values.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: Blank SoC is accepted and submission proceeds.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalled();
    });
  });

  it('submits ad-hoc sessions with ad_hoc_pricing snapshot and session_mode', async () => {
    // Arrange: Fill required session fields in ad-hoc mode.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: '  Cariqa  ' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10,5' } });
    fireEvent.change(screen.getByLabelText(/^charging-station operator \(cpo\)$/i), { target: { value: '  TEAG  ' } });
    fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: '0,59' } });
    fireEvent.change(screen.getByLabelText(/session fee/i), { target: { value: '1,50' } });
    fireEvent.change(screen.getByLabelText(/receipt url/i), { target: { value: 'https://example.com/receipt' } });
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Night charge' } });
    fireEvent.change(screen.getByLabelText(/other fees/i), { target: { value: '2,00' } });

    // Act: Submit.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: Submission uses ad_hoc source and includes ad_hoc_pricing snapshot.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            session_mode: 'ad_hoc',
            provider_id: null,
            provider_name_snapshot: 'Cariqa',
            tariff_plan_id: null,
            ad_hoc_pricing: expect.objectContaining({
              cpoName: 'TEAG',
              pricePerKwh: 59,
              pricePerSession: 150,
              receiptUrl: 'https://example.com/receipt',
              notes: 'Night charge',
              otherFees: expect.any(Array),
            }),
          }),
        })
      );
    });
  });

  it('submits an ad-hoc session without a charging-station operator', async () => {
    // Arrange: Fill the required ad-hoc fields and leave the optional CPO blank.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.change(screen.getByLabelText(/^billing provider/i), {
      target: { value: 'A very long billing provider name that should remain intact' },
    });
    fireEvent.change(screen.getByLabelText(/^charging-station operator \(cpo\)$/i), {
      target: { value: '   ' },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: '0,59' } });

    // Act: Submit without supplying an operator.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: The billing name is preserved and blank CPO is canonicalized to unavailable.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(expect.objectContaining({
        session: expect.objectContaining({
          provider_id: null,
          provider_name_snapshot: 'A very long billing provider name that should remain intact',
          ad_hoc_pricing: expect.objectContaining({ cpoName: null }),
        }),
      }));
    });
  });

  it('disables plan select until a provider is selected', () => {
    // Arrange: render with no selected provider.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Act: inspect plan control before and after provider selection.
    const planSelect = screen.getByLabelText(/^plan\s*\*?$/i);

    // Assert: plan is disabled until provider is selected.
    expect(planSelect).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    expect(planSelect).not.toBeDisabled();
  });

  it('shows only plans belonging to the selected provider', () => {
    // Arrange: render and choose provider p1.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });

    // Act: read displayed plan option labels.
    const optionLabels = Array.from(screen.getByLabelText(/^plan\s*\*?$/i).querySelectorAll('option'))
      .map(option => option.textContent);

    // Assert: p1 plans are shown and p2 plans are hidden.
    expect(optionLabels).toContain('P1 Home');
    expect(optionLabels).toContain('P1 Flex');
    expect(optionLabels).not.toContain('P2 Solo');
  });

  it('auto-selects the plan when selected provider has exactly one plan', () => {
    // Arrange: render a fresh form.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Act: choose provider p2, which has a single available plan.
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p2' } });

    // Assert: the single matching plan is selected automatically.
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(
      getLogicalTariffKey({ provider_id: 'p2', name: 'P2 Solo' })
    );
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toBeDisabled();
  });

  it('keeps the plan select enabled when one active plan plus one historical fallback are both selectable', () => {
    // Arrange: edit mode starts with a retired plan and the same provider still has one active plan.
    const initialValues = buildSessionFixture({
      id: 'session-historical-plus-active',
      provider_id: 'p1',
      tariff_plan_id: 'retired-plan',
      charging_plan_name_snapshot: 'Retired Plan',
      session_mode: 'plan',
    });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={initialValues} />);

    // Assert: the user can switch from the historical fallback to the single live plan.
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).not.toBeDisabled();
  });

  it('shows charging-rate choices only after a plan is selected', () => {
    // Arrange: render a fresh form and choose a provider with multiple plans.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });

    // Assert: plan-dependent rate choices are not rendered while plan selection is empty.
    expect(screen.queryByText(/charging rate/i)).toBeNull();
    expect(screen.queryByRole('radio', { name: /domestic ac/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /roaming ac/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /domestic dc/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /roaming dc/i })).toBeNull();

    // Act: choose a plan.
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });

    // Assert: once a plan is selected, supported rate choices become available with prices.
    expect(screen.getByRole('radio', { name: /domestic ac\s+0,40 €\/kwh/i })).not.toBeDisabled();
    expect(screen.getByRole('radio', { name: /roaming ac\s+0,50 €\/kwh/i })).not.toBeDisabled();
    expect(screen.getByRole('radio', { name: /domestic dc\s+0,60 €\/kwh/i })).not.toBeDisabled();
    expect(screen.getByRole('radio', { name: /roaming dc\s+0,70 €\/kwh/i })).not.toBeDisabled();
  });

  it('keeps the plan select enabled when the selected provider has multiple plans', () => {
    // Arrange: render a fresh form.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Act: choose provider p1, which has multiple plans in the fixture set.
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });

    // Assert: the plan select remains interactive because the user must choose.
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).not.toBeDisabled();
  });

  it('clears stale plan when provider changes to one that does not own it', () => {
    // Arrange: choose provider p1 and its plan first.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });

    // Act: switch provider to p2.
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p2' } });

    // Assert: stale selection is replaced with the only valid p2 plan.
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(
      getLogicalTariffKey({ provider_id: 'p2', name: 'P2 Solo' })
    );
  });

  it('shows only active providers with an effective plan on the entered UTC date', () => {
    // Arrange: Include missing, deleted, future, gap, and exact-start plan histories.
    const providers = [
      { id: 'p1', user_id: 'user-1', name: 'Effective' },
      { id: 'p2', user_id: 'user-1', name: 'No Plans' },
      { id: 'p3', user_id: 'user-1', name: 'Deleted' },
      { id: 'p4', user_id: 'user-1', name: 'Future' },
      { id: 'p5', user_id: 'user-1', name: 'Gap' },
      { id: 'p6', user_id: 'user-1', name: 'Starts Today' },
    ] as unknown as Provider[];
    vi.mocked(useProviders).mockReturnValue({ providers, isLoading: false });
    setChargingPlansMock([
      buildPlanFixture({ id: 'p1-current', provider_id: 'p1', valid_from: utc('2026-08-10'), valid_to: utc('2026-08-13') }),
      buildPlanFixture({ id: 'p3-deleted', provider_id: 'p3', deleted_at: utc('2026-08-11') }),
      buildPlanFixture({ id: 'p4-future', provider_id: 'p4', valid_from: utc('2026-08-13') }),
      buildPlanFixture({ id: 'p5-before-gap', provider_id: 'p5', valid_from: utc('2026-08-01'), valid_to: utc('2026-08-10') }),
      buildPlanFixture({ id: 'p5-after-gap', provider_id: 'p5', valid_from: utc('2026-08-13') }),
      buildPlanFixture({ id: 'p6-starts-today', provider_id: 'p6', valid_from: utc('2026-08-12') }),
    ]);

    // Act: Enter the date inside p1's interval and at p6's inclusive start.
    render(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={{ session_timestamp: utc('2026-08-12') } as Partial<ChargingSession>}
      />
    );

    // Assert: Only plans effective at that UTC date make their active provider selectable.
    const options = Array.from(screen.getByLabelText(/provider/i).querySelectorAll('option'));
    expect(options.map((option) => option.value)).toEqual(['', 'p1', 'p6']);
  });

  it('clears an ineligible new-session provider and plan without switching providers or losing draft fields', async () => {
    // Arrange: Choose one provider whose tariff ends before the newly entered date.
    setChargingPlansMock([
      buildPlanFixture({
        id: 'p1-short',
        provider_id: 'p1',
        valid_from: utc('2026-01-01'),
        valid_to: utc('2026-08-10'),
      }),
      buildPlanFixture({ id: 'p2-current', provider_id: 'p2' }),
    ]);
    render(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={{ session_timestamp: utc('2026-08-09') } as Partial<ChargingSession>}
      />
    );
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Keep this receipt note' } });
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }));

    // Act: Move onto the tariff's exclusive end boundary.
    pickDate(/date/i, '2026-08-10');

    // Assert: Eligibility loss clears both bindings, keeps the other draft, and never selects p2.
    expect(screen.getByLabelText(/provider/i)).toHaveValue('');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue('');
    expect(screen.getByLabelText(/kwh billed/i)).toHaveValue('10');
    expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveValue('Keep this receipt note');
  });

  it('retains a selected draft while provider and plan queries are still loading empty', () => {
    // Arrange: Select a valid draft, then simulate a transient loading-empty query result.
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });

    // Act: Re-render against both owner-scoped hooks while they report loading.
    vi.mocked(useProviders).mockReturnValue({ providers: [], isLoading: true });
    vi.mocked(useChargingPlans).mockReturnValue(buildChargingPlansResult({ isLoading: true }));
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: A transient empty result does not erase the in-progress provider/plan draft.
    expect(screen.getByText(/^Loading providers and tariffs/)).toHaveAttribute('role', 'status');
    expect(screen.getByLabelText(/provider/i)).toBeDisabled();
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toBeDisabled();
    expect(screen.getByRole('button', { name: /save session/i })).toBeDisabled();
    expect(screen.getByLabelText(/provider/i)).toHaveValue('p1');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue(getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }));
  });

  it('clears only provider bindings when loaded owner-scoped queries are empty', () => {
    // Arrange: Keep a valid selected provider and unrelated session draft values.
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Keep this note' } });

    // Act: The completed local queries have no active provider or plan.
    vi.mocked(useProviders).mockReturnValue({ providers: [], isLoading: false });
    vi.mocked(useChargingPlans).mockReturnValue(buildChargingPlansResult({ isLoading: false }));
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: Provider and plan are cleared while the rest of the form draft survives.
    expect(screen.getByText('No providers have a tariff for this date.')).toHaveAttribute('role', 'status');
    expect(screen.getByLabelText(/provider/i)).toHaveValue('');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue('');
    expect(screen.getByLabelText(/kwh billed/i)).toHaveValue('10');
    expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveValue('Keep this note');
  });

  it('restores the same provider option when a local plan becomes eligible again', () => {
    // Arrange: Begin with p1 eligible and selected while p2 remains available.
    const plan = buildPlanFixture({ id: 'local-p1-plan', provider_id: 'p1' });
    setChargingPlansMock([plan]);
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    expect(screen.getByLabelText(/provider/i)).toHaveValue('p1');

    // Act: A local deletion hides p1, then a local replacement version restores eligibility.
    setChargingPlansMock([]);
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    expect(screen.getByLabelText(/provider/i)).toHaveValue('');
    setChargingPlansMock([buildPlanFixture({ id: 'local-p1-restored', provider_id: 'p1' })]);
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: The same UUID is immediately available again without an automatic provider switch.
    const providerOptions = Array.from(screen.getByLabelText(/provider/i).querySelectorAll('option'));
    expect(providerOptions.map((option) => option.value)).toContain('p1');
    expect(screen.getByLabelText(/provider/i)).toHaveValue('');
  });

  it('updates provider eligibility through the real Dexie live queries', async () => {
    // Arrange: Run the real owner-scoped hooks against the test IndexedDB.
    const actualChargingPlans = await vi.importActual<typeof import('../../charging-plans')>('../../charging-plans');
    const originalNavigatorOnLine = Object.getOwnPropertyDescriptor(window.navigator, 'onLine');
    const liveProvider = {
      id: 'live-query-provider', user_id: 'user-1', name: 'Live Query Provider',
      created_at: utc('2026-01-01'), updated_at: utc('2026-01-01'),
    };
    const initialLivePlan = buildPlanFixture({
      id: 'live-query-initial-plan', user_id: 'user-1', provider_id: liveProvider.id,
      name: 'Live Query Tariff',
    });
    await db.providers.add(liveProvider);
    await actualChargingPlans.changeTariff({ kind: 'add', plan: initialLivePlan });
    vi.mocked(useProviders).mockImplementation(actualChargingPlans.useProviders);
    vi.mocked(useChargingPlans).mockImplementation(actualChargingPlans.useChargingPlans);
    let unmount: (() => void) | undefined;

    try {
      // Act: Create a tariff through the local persistence service while offline.
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      const view = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
      unmount = view.unmount;
      expect(await screen.findByRole('option', { name: 'Live Query Provider' })).toBeInTheDocument();
      await act(async () => {
        await db.charging_plans.update(initialLivePlan.id, {
          deleted_at: utc('2026-01-02'),
          updated_at: utc('2026-01-02'),
        });
      });
      await waitFor(() => expect(screen.queryByRole('option', { name: 'Live Query Provider' })).not.toBeInTheDocument());
      await act(async () => {
        await actualChargingPlans.changeTariff({
          kind: 'add',
          plan: buildPlanFixture({
            id: 'live-query-plan',
            user_id: 'user-1',
            provider_id: liveProvider.id,
            name: 'Live Query Tariff',
          }),
        });
      });

      // Assert: The real Dexie live query exposes the same retained provider UUID immediately.
      expect(await screen.findByRole('option', { name: 'Live Query Provider' })).toHaveValue(liveProvider.id);
      expect(await db.charging_plans.get('live-query-plan')).toMatchObject({ provider_id: liveProvider.id });
      expect(await db.providers.get(liveProvider.id)).toEqual(liveProvider);
      expect(window.navigator.onLine).toBe(false);
    } finally {
      unmount?.();
      const ownPlanIds = new Set([initialLivePlan.id, 'live-query-plan']);
      const ownOutboxEntries = (await db.sync_outbox.toArray()).filter((entry) => (
        entry.table_name === 'charging_plans'
        && ownPlanIds.has((entry.payload as unknown as { id?: string }).id ?? '')
      ));
      await db.sync_outbox.bulkDelete(ownOutboxEntries.flatMap((entry) => entry.id == null ? [] : [entry.id]));
      await db.provider_plan_selections.where('provider_id').equals(liveProvider.id).delete();
      await db.providers.delete(liveProvider.id);
      await db.charging_plans.delete(initialLivePlan.id);
      await db.charging_plans.delete('live-query-plan');
      if (originalNavigatorOnLine) {
        Object.defineProperty(window.navigator, 'onLine', originalNavigatorOnLine);
      }
    }
  });

  it('hides prior-owner options and blocks a saved session owned by another user', async () => {
    // Arrange: Render a stored user-1 session while auth and active reads belong to user-2.
    vi.mocked(useAuth).mockReturnValue({
      user: authUser('user-2'), loading: false, session: null, signIn: vi.fn(), signOut: vi.fn(),
    });
    vi.mocked(useProviders).mockReturnValue({
      providers: [{ id: 'p2', user_id: 'user-2', name: 'Other owner' }] as unknown as Provider[],
      isLoading: false,
    });
    setChargingPlansMock([buildPlanFixture({ id: 'user-2-plan', provider_id: 'p2', user_id: 'user-2' })]);
    const originalSession = buildSessionFixture({ user_id: 'user-1' });
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} initialValues={originalSession} />);

    // Act: Attempt to save the historical row from the different owner.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: The old provider is not offered and no cross-owner write is submitted.
    expect(Array.from(screen.getByLabelText(/provider/i).querySelectorAll('option')).map((option) => option.value))
      .not.toContain('p1');
    await waitFor(() => expect(mockOnSubmit).not.toHaveBeenCalled());
  });

  it.each(['replacement owner', 'logout'])('clears stale bindings and hides hook results after %s', async (transition) => {
    // Arrange: Start with a valid user-1 binding and old owner rows in both hooks.
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    vi.mocked(useProviders).mockReturnValue({
      providers: [{ id: 'p1', user_id: 'user-1', name: 'ChargePoint' }] as unknown as Provider[],
      isLoading: false,
    });
    setChargingPlansMock([buildPlanFixture({ id: 'old-owner-plan', provider_id: 'p1', user_id: 'user-1' })]);
    vi.mocked(useAuth).mockReturnValue({
      user: transition === 'logout' ? null : authUser('user-2'),
      loading: false, session: null, signIn: vi.fn(), signOut: vi.fn(),
    });

    // Act: Keep the prior owner's arrays in place across the auth transition.
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: No stale provider or plan choice survives the owner boundary.
    expect(screen.getByLabelText(/provider/i)).toHaveValue('');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toHaveValue('');
    expect(Array.from(screen.getByLabelText(/provider/i).querySelectorAll('option')).map((option) => option.value))
      .not.toContain('p1');
  });

  it('does not submit a plan after auth changes during async form validation', async () => {
    // Arrange: Start a valid user-1 submit, which RHF validates asynchronously.
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Act: Change owner and active local data before validation settles.
    vi.mocked(useAuth).mockReturnValue({
      user: authUser('user-2'), loading: false, session: null, signIn: vi.fn(), signOut: vi.fn(),
    });
    vi.mocked(useProviders).mockReturnValue({
      providers: [{ id: 'p2', user_id: 'user-2', name: 'Other owner' }] as unknown as Provider[],
      isLoading: false,
    });
    setChargingPlansMock([buildPlanFixture({ id: 'user-2-plan', provider_id: 'p2', user_id: 'user-2' })]);
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: The stale user-1 request is stopped before persistence callback invocation.
    expect(await screen.findByRole('alert')).toHaveTextContent('The active account changed while this session was being validated');
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('blocks a pending plan submit when eligibility queries reload with retained rows', async () => {
    // Arrange: Start a valid plan submission, which RHF validates asynchronously.
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Act: Keep the same rows while the provider query reports a refresh in progress.
    vi.mocked(useProviders).mockReturnValue({
      providers: [{ id: 'p1', user_id: 'user-1', name: 'ChargePoint' }] as unknown as Provider[],
      isLoading: true,
    });
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: The pending request stops when eligibility becomes unknown.
    expect(await screen.findByRole('alert')).toHaveTextContent('Wait for providers and tariffs to finish loading');
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('blocks a pending plan submit when providers disappear but prior plan rows remain', async () => {
    // Arrange: Start a valid plan submission, which RHF validates asynchronously.
    const initialValues = buildSessionFixture({ id: 'session-provider-refresh', tariff_plan_id: 't1' });
    const { rerender } = render(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={initialValues}
      />
    );
    fireEvent.click(screen.getByRole('radio', { name: /roaming ac/i }));
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Act: Remove the provider and commit the settled query while retaining historical bindings.
    vi.mocked(useProviders).mockReturnValue({ providers: [], isLoading: false });
    rerender(
      <SessionForm
        onSubmit={mockOnSubmit}
        onCancel={mockOnCancel}
        initialValues={initialValues}
      />
    );

    // Assert: A provider absent from the settled owner query cannot be submitted.
    expect(await screen.findByText('No tariff version applies on the selected date')).toBeInTheDocument();
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('blocks an old pending plan submit after logout and reauthentication to the same owner', async () => {
    // Arrange: Start a valid user-1 submission, which RHF validates asynchronously.
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Act: Complete logout, then reauthenticate as the same owner with the same local rows.
    vi.mocked(useAuth).mockReturnValue({
      user: null, loading: false, session: null, signIn: vi.fn(), signOut: vi.fn(),
    });
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    expect(screen.getByLabelText(/provider/i)).toHaveValue('');
    vi.mocked(useAuth).mockReturnValue({
      user: authUser('user-1'), loading: false, session: null, signIn: vi.fn(), signOut: vi.fn(),
    });
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });

    // Assert: A request begun before logout cannot persist after identity returns to the same ID.
    expect(await screen.findByRole('alert')).toHaveTextContent('The active account changed while this session was being validated');
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('blocks an ad-hoc submit when auth becomes loading during async form validation', async () => {
    // Arrange: Enter valid ad-hoc details while the authenticated user is available.
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: 'Cariqa' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: '0,59' } });

    // Act: Start RHF's async resolver and synchronously transition auth before it settles.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));
    vi.mocked(useAuth).mockReturnValue({
      user: null, loading: true, session: null, signIn: vi.fn(), signOut: vi.fn(),
    });
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: Wait for the async submit path to settle before checking persistence was blocked.
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: /save session/i })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Wait for account loading to finish');
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('blocks an ad-hoc submit when the same owner returns before async validation settles', async () => {
    // Arrange: Enter valid ad-hoc details while RHF will validate asynchronously.
    const { rerender } = render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: 'Cariqa' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: '0,59' } });

    // Act: Round-trip through logout and back to user-1 before the resolver continuation runs.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));
    vi.mocked(useAuth).mockReturnValue({
      user: null, loading: false, session: null, signIn: vi.fn(), signOut: vi.fn(),
    });
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    vi.mocked(useAuth).mockReturnValue({
      user: authUser('user-1'), loading: false, session: null, signIn: vi.fn(), signOut: vi.fn(),
    });
    rerender(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: The auth generation captured before validation makes this request stale.
    expect(await screen.findByRole('alert')).toHaveTextContent('changed while this session was being validated');
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('shows validation feedback when ad-hoc price per kwh format is invalid', async () => {
    // Arrange: Switch to ad-hoc mode and enter invalid price text.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.click(screen.getByRole('radio', { name: /ad-hoc/i }));
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10,5' } });
    fireEvent.change(screen.getByLabelText(/^billing provider/i), { target: { value: 'Ionity' } });
    fireEvent.change(screen.getByLabelText(/price per kwh/i), { target: { value: 'abc' } });

    // Act: Submit with invalid ad-hoc price per kWh format.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: User sees a field error and submit callback is not invoked.
    await waitFor(() => {
      expect(screen.getByText(/invalid price format/i)).toBeDefined();
    });
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('keeps the plan control disabled when no provider has an eligible tariff', () => {
    // Arrange: render with p3 as the active provider that has no plan history.
    setChargingPlansMock([]);
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);

    // Assert: the ineligible provider is hidden and no plan can be selected.
    expect(Array.from(screen.getByLabelText(/provider/i).querySelectorAll('option')).map((option) => option.value))
      .not.toContain('p3');
    expect(screen.getByText('No providers have a tariff for this date.')).toHaveAttribute('role', 'status');
    expect(screen.getByLabelText(/^plan\s*\*?$/i)).toBeDisabled();
  });

  it('shows plan required validation when charging-plan mode has no selected plan', async () => {
    // Arrange: pick provider with multiple plans but do not select one.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10,5' } });

    // Act: submit while plan remains empty.
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: field-level validation blocks submit and explains missing plan.
    await waitFor(() => {
      expect(screen.getByText(/plan is required/i)).toBeDefined();
    });
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('shows validation feedback when kwh billed is zero', async () => {
    // Arrange: pick provider+plan and set invalid zero billed kWh.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '0' } });

    // Act
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert
    await waitFor(() => {
      expect(screen.getByText(/must be greater than 0/i)).toBeDefined();
    });
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('shows validation feedback when kwh added is negative', async () => {
    // Arrange: pick provider+plan and set invalid negative added kWh.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    openMoreDetails();
    fireEvent.change(screen.getByRole('textbox', { name: 'kWh Added' }), { target: { value: '-1' } });

    // Act
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert
    await waitFor(() => {
      expect(screen.getByText(/invalid kwh format/i)).toBeDefined();
    });
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('shows validation feedback when end SoC is below start SoC', async () => {
    // Arrange: pick provider+plan and set reversed SoC values.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText(/start soc/i), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText(/end soc/i), { target: { value: '60' } });

    // Act
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert
    await waitFor(() => {
      expect(screen.getByText(/end soc must be greater than or equal to start soc/i)).toBeDefined();
    });
    expect(mockOnSubmit).not.toHaveBeenCalled();
  });

  it('submits the selected combined charging rate as charging type and pricing context', async () => {
    // Arrange: fill required plan-mode fields.
    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10,0' } });

    // Act: select roaming DC as the combined rate and submit.
    fireEvent.click(screen.getByRole('radio', { name: /roaming dc/i }));
    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    // Assert: the domain payload keeps the existing fields expected by services.
    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            charging_type: 'DC',
            pricing_context: 'roaming',
            applied_price_per_kwh: 70,
          }),
          mode: 'new',
        })
      );
    });
  });

  it('renders only combined charging rates backed by tariff prices', () => {
    // Arrange: Render a plan that has domestic AC and roaming DC pricing only.
    setChargingPlansMock([
      buildPlanFixture({
        id: 't1',
        name: 'P1 Home',
        dc_price_per_kwh: undefined,
        roaming_ac_price_per_kwh: undefined,
        roaming_dc_price_per_kwh: 70,
      }),
    ]);

    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 Home' }) },
    });

    // Assert: Only priced rates are rendered, in the approved label order.
    const rateOptions = screen.getAllByRole('radio', { name: /(domestic|roaming)/i });
    expect(rateOptions).toHaveLength(2);
    expect(rateOptions.map((option) => option.getAttribute('aria-label') ?? option.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Domestic AC 0,40 €/kWh',
      'Roaming DC 0,70 €/kWh',
    ]);
    expect(screen.queryByRole('radio', { name: /roaming ac/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /domestic dc/i })).toBeNull();
  });

  it('auto-selects the only available charging rate', async () => {
    // Arrange: Render a plan that has domestic AC pricing only.
    setChargingPlansMock([
      buildPlanFixture({
        id: 't2',
        name: 'P1 AC Only',
        ac_price_per_kwh: 42,
        dc_price_per_kwh: undefined,
        roaming_ac_price_per_kwh: undefined,
        roaming_dc_price_per_kwh: undefined,
      }),
    ]);

    render(<SessionForm onSubmit={mockOnSubmit} onCancel={mockOnCancel} />);
    fireEvent.change(screen.getByLabelText(/provider/i), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText(/^plan\s*\*?$/i), {
      target: { value: getLogicalTariffKey({ provider_id: 'p1', name: 'P1 AC Only' }) },
    });
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '10' } });

    // Assert: the one available rate is visible and selected.
    const onlyRate = screen.getByRole('radio', { name: /domestic ac\s+0,42 €\/kwh/i });
    expect(onlyRate).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('radio', { name: /roaming ac/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /domestic dc/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /roaming dc/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /save session/i }));

    await waitFor(() => {
      expect(mockOnSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            charging_type: 'AC',
            pricing_context: 'standard',
            applied_price_per_kwh: 42,
          }),
          mode: 'new',
        })
      );
    });
  });
});
