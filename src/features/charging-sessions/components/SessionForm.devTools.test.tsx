import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionForm } from './SessionForm';
import { useChargingPlans, useProviders } from '../../charging-plans';
import { useAuth } from '../../auth';
import { type ChargingPlan, type ChargingSession, type Provider } from '../../../infra/db';
import { type SaveSessionRequest } from '../services/sessionService';

vi.mock('../../charging-plans', async () => ({
  ...await vi.importActual<typeof import('../../charging-plans')>('../../charging-plans'),
  useChargingPlans: vi.fn(),
  useProviders: vi.fn(),
}));
vi.mock('../../auth', () => ({ useAuth: vi.fn() }));

const day = new Date('2026-06-01T00:00:00.000Z');
const provider: Provider = { id: 'p1', user_id: 'user-1', name: 'ChargePoint', created_at: day, updated_at: day };
const plan: ChargingPlan = {
  id: 't1',
  user_id: 'user-1',
  provider_id: 'p1',
  name: 'Home',
  valid_from: new Date('2024-01-01T00:00:00.000Z'),
  valid_to: null,
  ac_price_per_kwh: 40,
  dc_price_per_kwh: 60,
  monthly_base_fee: 0,
  session_fee: 0,
  created_at: day,
  updated_at: day,
};
const savedSession = {
  id: 'session-1',
  user_id: 'user-1',
  session_timestamp: day,
  provider_id: 'p1',
  provider_name_snapshot: 'ChargePoint',
  charging_plan_name_snapshot: 'Home',
  session_mode: 'plan',
  tariff_plan_id: 't1',
  plan_selection_id: 'selection-1',
  charging_type: 'AC',
  pricing_context: 'standard',
  kwh_billed: 25,
  total_cost: 1000,
  price_snapshot: { label: 'ChargePoint Home', kWhPrice: 40, sessionFee: 0 },
  applied_price_per_kwh: 40,
  applied_session_fee: 0,
  created_at: day,
  updated_at: day,
} as unknown as ChargingSession;

/** Sets the three switches that must all allow the inspector. A null opt-in leaves it unset. */
function stubEnvironment({ dev = true, mocks = 'true', inspector = 'true' as string | null } = {}): void {
  vi.stubEnv('DEV', dev);
  vi.stubEnv('VITE_ENABLE_MOCKS', mocks);
  vi.stubEnv('VITE_ENABLE_FORM_DEVTOOLS', inspector ?? undefined);
}

/**
 * Test suite for the opt-in React Hook Form inspector of the session form.
 *
 * Covers the development, mock-mode and opt-in gate, and that the inspector
 * reports the form's state without changing how the form behaves.
 */
describe('SessionForm inspector', () => {
  const onSubmit = vi.fn<(request: SaveSessionRequest) => Promise<void>>();
  const renderForm = (initialValues?: ChargingSession) => render(
    <SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={initialValues} />,
  );

  async function openInspector(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
    await user.click(await screen.findByRole('button', { name: 'Show dev panel' }));
    return screen.getByRole('complementary', { name: 'React Hook Form DevTools' });
  }

  function inspectedField(panel: HTMLElement, name: string) {
    const field = within(panel).getByTitle(name).closest('details')!;
    return {
      element: field,
      value: () => field.querySelector('code')!.textContent,
      isDirty: () => within(field).getByText('dirty').hasAttribute('data-on'),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.mocked(useAuth).mockReturnValue({
      user: { id: 'user-1' },
      loading: false,
      session: null,
      signIn: vi.fn(),
      signOut: vi.fn(),
    } as unknown as ReturnType<typeof useAuth>);
    vi.mocked(useProviders).mockReturnValue({
      providers: [provider],
      isLoading: false,
    } as unknown as ReturnType<typeof useProviders>);
    vi.mocked(useChargingPlans).mockReturnValue({
      planVersions: [plan],
      isLoading: false,
    } as unknown as ReturnType<typeof useChargingPlans>);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
  });

  it.each([
    ['a new session', undefined],
    ['a saved session', savedSession],
  ])('offers the inspector for %s in mock development with the opt-in', async (_, initialValues) => {
    // Arrange
    stubEnvironment();

    // Act
    renderForm(initialValues);

    // Assert
    const toggle = await screen.findByRole('button', { name: 'Show dev panel' });
    expect(toggle.closest('form')).toBeNull();
  });

  it.each([
    ['the opt-in is unset', { inspector: null }],
    ['the opt-in is not exactly true', { inspector: 'TRUE' }],
    ['the opt-in is 1', { inspector: '1' }],
    ['mocks are disabled', { mocks: 'false' }],
    ['the build is not a development build', { dev: false }],
  ])('has no inspector when %s', async (_, environment) => {
    // Arrange
    stubEnvironment(environment);

    // Act
    renderForm();
    await act(async () => { await vi.dynamicImportSettled(); });

    // Assert
    expect(screen.queryByRole('button', { name: 'Show dev panel' })).not.toBeInTheDocument();
  });

  it('reports values, dirty fields and validation errors across pricing modes', async () => {
    // Arrange
    stubEnvironment();
    const user = userEvent.setup();
    renderForm();
    const panel = await openInspector(user);

    // Act
    await user.selectOptions(screen.getByLabelText(/^Provider/), 'p1');
    await user.click(screen.getByRole('radio', { name: /DC/ }));

    // Assert
    expect(inspectedField(panel, 'provider_id').value()).toBe('"p1"');
    expect(inspectedField(panel, 'provider_id').isDirty()).toBe(true);
    expect(inspectedField(panel, 'charging_type').value()).toBe('"DC"');
    expect(inspectedField(panel, 'charging_type').isDirty()).toBe(true);
    expect(inspectedField(panel, 'logical_tariff_key').isDirty()).toBe(true);

    // Act
    await user.click(screen.getByRole('radio', { name: 'Ad-Hoc' }));
    await user.click(screen.getByRole('button', { name: 'Save Session' }));

    // Assert
    expect(inspectedField(panel, 'session_mode').value()).toBe('"ad_hoc"');
    await waitFor(() => {
      expect(inspectedField(panel, 'kwh_billed').element).toHaveTextContent('Invalid kWh format');
    });
    expect(inspectedField(panel, 'billing_provider_name').element).toHaveTextContent('Billing provider is required');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not submit the session when Enter is pressed in the field filter', async () => {
    // Arrange
    stubEnvironment();
    const user = userEvent.setup();
    renderForm(savedSession);
    const panel = await openInspector(user);

    // Act
    await user.type(within(panel).getByRole('searchbox', { name: 'Filter fields' }), 'kwh{Enter}');

    // Assert
    expect(within(panel).getByTitle('kwh_billed')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(['true', null])('saves a new and an edited session with the opt-in %s', async (inspector) => {
    // Arrange
    stubEnvironment({ inspector });
    const user = userEvent.setup();

    // Act
    renderForm();
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.queryAllByRole('button', { name: 'Show dev panel' })).toHaveLength(inspector ? 1 : 0);
    await user.selectOptions(screen.getByLabelText(/^Provider/), 'p1');
    await user.type(screen.getByLabelText(/^kWh Billed/), '10');
    await user.click(screen.getByRole('button', { name: 'Save Session' }));

    // Assert
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ mode: 'new', session: { kwh_billed: 10, total_cost: 400 } });

    // Act
    cleanup();
    renderForm(savedSession);
    await act(async () => { await vi.dynamicImportSettled(); });
    await user.clear(screen.getByLabelText(/^kWh Billed/));
    await user.type(screen.getByLabelText(/^kWh Billed/), '30');
    await user.click(screen.getByRole('button', { name: 'Save Session' }));

    // Assert
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1][0]).toMatchObject({ mode: 'edit', session: { id: 'session-1', kwh_billed: 30 } });
  });

  it('restores the original values when the form is reopened', async () => {
    // Arrange
    stubEnvironment();
    const user = userEvent.setup();
    const first = renderForm(savedSession);
    await screen.findByRole('button', { name: 'Show dev panel' });
    await user.clear(screen.getByLabelText(/^kWh Billed/));
    await user.type(screen.getByLabelText(/^kWh Billed/), '99');
    first.unmount();

    // Act
    renderForm(savedSession);
    const panel = await openInspector(user);

    // Assert
    expect(screen.getByLabelText(/^kWh Billed/)).toHaveValue('25');
    expect(inspectedField(panel, 'kwh_billed').value()).toBe('"25"');
    expect(inspectedField(panel, 'kwh_billed').isDirty()).toBe(false);
  });
});
