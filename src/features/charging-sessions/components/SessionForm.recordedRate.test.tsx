import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionForm } from './SessionForm';
import { prepareSession, saveSession } from '../services/sessionService';
import { db, type ChargingPlan, type ChargingSession, type Provider } from '../../../infra/db';
import { useAuth } from '../../auth';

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
  ac_price_per_kwh: 45,
  dc_price_per_kwh: 60,
  roaming_dc_price_per_kwh: 88,
  monthly_base_fee: 0,
  session_fee: 35,
  created_at: utc('2026-01-01'),
  updated_at: utc('2026-01-01'),
};

/**
 * Test suite for the recorded rate while a receipt is edited.
 *
 * Runs the form against the real local database and save function, because the
 * shown rate, the stored receipt and its queued upload have to agree.
 */
describe('SessionForm recorded rate', () => {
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

  /** Stores a 10 kWh receipt from 15 June, priced by the tariff as it is at this point. */
  async function recordReceipt(
    chargingType: 'AC' | 'DC',
    context: 'standard' | 'roaming',
  ): Promise<ChargingSession> {
    const plan = (await db.charging_plans.get('tariff'))!;
    const session = prepareSession({
      user_id: 'user-1',
      session_mode: 'plan',
      session_timestamp: utc('2026-06-15'),
      provider_id: 'provider',
      tariff_plan_id: 'tariff',
      charging_type: chargingType,
      pricing_context: context,
      kwh_billed: 10,
    }, plan, provider);
    await saveSession({ session, mode: 'new' });
    return (await db.sessions.get(session.id))!;
  }

  /** Opens the edit form and waits until it can be saved. */
  async function openEditor(receipt: ChargingSession) {
    const onSubmit = vi.fn(saveSession);
    render(<SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={receipt} />);
    const saveButton = screen.getByRole('button', { name: /save session/i });
    await waitFor(() => expect(saveButton).toBeEnabled());
    return {
      async save(): Promise<ChargingSession> {
        fireEvent.click(saveButton);
        await waitFor(() => expect(onSubmit).toHaveResolvedTimes(1));
        await waitFor(() => expect(saveButton).toBeEnabled());
        return (await db.sessions.get(receipt.id))!;
      },
    };
  }

  /** Chooses a day in the month that the picker opens with, or in the next or previous one. */
  function pickDate(day: string, month?: 'next' | 'previous') {
    fireEvent.click(screen.getByRole('button', { name: /^date/i }));
    if (month) fireEvent.click(screen.getByRole('button', { name: new RegExp(`${month} month`, 'i') }));
    fireEvent.click(screen.getByRole('button', { name: `Choose ${day}` }));
    fireEvent.click(screen.getByRole('button', { name: /set date/i }));
  }

  const announcement = () => screen.getByRole('status', { name: 'Pricing selection' });
  const rate = (name: string) => screen.getByRole('radio', { name });

  it('shows and uses the recorded price after the tariff price was corrected', async () => {
    // Arrange
    const receipt = await recordReceipt('AC', 'standard');
    await db.charging_plans.update('tariff', { ac_price_per_kwh: 99 });

    // Act
    const editor = await openEditor(receipt);

    // Assert
    expect(rate('Domestic AC 0,45 €/kWh recorded')).toBeChecked();
    expect(rate('Domestic DC 0,60 €/kWh')).not.toBeChecked();

    // Act: correct only the billed energy.
    fireEvent.change(screen.getByLabelText(/kwh billed/i), { target: { value: '20' } });
    const saved = await editor.save();

    // Assert
    expect(saved).toMatchObject({ applied_price_per_kwh: 45, applied_session_fee: 35, total_cost: 935 });
  });

  it('keeps the receipt on a note-only edit after its rate was removed from the tariff', async () => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { roaming_dc_price_per_kwh: undefined });

    // Act
    const editor = await openEditor(receipt);

    // Assert
    expect(rate('Roaming DC 0,88 €/kWh recorded')).toBeChecked();

    // Act
    fireEvent.change(screen.getByLabelText(/^notes$/i), { target: { value: 'Row 3' } });
    const saved = await editor.save();

    // Assert
    expect(saved).toMatchObject({
      notes: 'Row 3',
      charging_type: 'DC',
      pricing_context: 'roaming',
      applied_price_per_kwh: 88,
      total_cost: 915,
    });
    const uploads = await db.sync_outbox.where('table_name').equals('sessions').sortBy('id');
    expect(uploads.at(-1)).toMatchObject({ action: 'UPDATE', payload: saved });
  });

  it('keeps the recorded price when another rate is tried and dropped again', async () => {
    // Arrange
    const receipt = await recordReceipt('AC', 'standard');
    await db.charging_plans.update('tariff', { ac_price_per_kwh: 99 });
    const editor = await openEditor(receipt);

    // Act
    fireEvent.click(rate('Domestic DC 0,60 €/kWh'));
    expect(rate('Domestic DC 0,60 €/kWh')).toBeChecked();
    fireEvent.click(rate('Domestic AC 0,45 €/kWh recorded'));
    const saved = await editor.save();

    // Assert
    expect(saved).toMatchObject({ charging_type: 'AC', applied_price_per_kwh: 45, total_cost: 485 });
  });

  it('reprices the receipt when another rate is chosen', async () => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { dc_price_per_kwh: 70, roaming_dc_price_per_kwh: undefined });
    const editor = await openEditor(receipt);

    // Act
    fireEvent.click(rate('Domestic DC 0,70 €/kWh'));
    const saved = await editor.save();

    // Assert
    expect(saved).toMatchObject({
      charging_type: 'DC',
      pricing_context: 'standard',
      applied_price_per_kwh: 70,
      total_cost: 735,
    });
  });

  it('announces a rate that a new date forces and restores the receipt on the original date', async () => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { roaming_dc_price_per_kwh: undefined });
    const editor = await openEditor(receipt);
    expect(announcement()).toBeEmptyDOMElement();

    // Act
    pickDate('16.06.2026');

    // Assert: the same tariff version has no price for the recorded rate.
    expect(rate('Domestic AC 0,45 €/kWh')).toBeChecked();
    expect(screen.queryByRole('radio', { name: /roaming dc/i })).not.toBeInTheDocument();
    expect(announcement()).toHaveTextContent('Pricing for this date: Ionity, Power, Domestic AC, 0,45 €/kWh.');

    // Act
    pickDate('15.06.2026');

    // Assert
    expect(rate('Roaming DC 0,88 €/kWh recorded')).toBeChecked();
    expect(announcement()).toHaveTextContent('Pricing for this date: Ionity, Power, Roaming DC, 0,88 €/kWh recorded.');
    expect(await editor.save()).toMatchObject({ applied_price_per_kwh: 88, total_cost: 915 });
  });

  it('announces a changed price when a new date keeps the same rate', async () => {
    // Arrange
    const receipt = await recordReceipt('AC', 'standard');
    await db.charging_plans.update('tariff', { ac_price_per_kwh: 99 });
    const editor = await openEditor(receipt);

    // Act
    pickDate('16.06.2026');

    // Assert
    expect(rate('Domestic AC 0,99 €/kWh')).toBeChecked();
    expect(announcement()).toHaveTextContent('Pricing for this date: Ionity, Power, Domestic AC, 0,99 €/kWh.');
    expect(await editor.save()).toMatchObject({ applied_price_per_kwh: 99, total_cost: 1025 });
  });

  it('returns to a rate the driver chose instead of the recorded rate', async () => {
    // Arrange: the later version only has an AC price.
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { valid_to: utc('2026-07-01') });
    await db.charging_plans.add({
      ...tariff,
      id: 'later',
      valid_from: utc('2026-07-01'),
      ac_price_per_kwh: 50,
      dc_price_per_kwh: undefined,
      roaming_dc_price_per_kwh: undefined,
    });
    await openEditor(receipt);
    fireEvent.click(rate('Domestic DC 0,60 €/kWh'));

    // Act
    pickDate('01.07.2026', 'next');
    expect(rate('Domestic AC 0,50 €/kWh')).toBeChecked();
    pickDate('15.06.2026', 'previous');

    // Assert
    expect(rate('Domestic DC 0,60 €/kWh')).toBeChecked();
  });

  it('announces a rate that another tariff forces and restores the receipt with its tariff', async () => {
    // Arrange
    await db.charging_plans.add({
      ...tariff,
      id: 'other',
      name: 'Basic',
      ac_price_per_kwh: 52,
      dc_price_per_kwh: undefined,
      roaming_dc_price_per_kwh: undefined,
    });
    const receipt = await recordReceipt('DC', 'roaming');
    await openEditor(receipt);
    const plan = screen.getByLabelText<HTMLSelectElement>(/^plan/i);
    const original = plan.value;

    // Act
    fireEvent.change(plan, { target: { value: screen.getByRole<HTMLOptionElement>('option', { name: 'Basic' }).value } });

    // Assert
    expect(rate('Domestic AC 0,52 €/kWh')).toBeChecked();
    expect(announcement()).toHaveTextContent('Charging rate changed: Ionity, Basic, Domestic AC, 0,52 €/kWh.');

    // Act
    fireEvent.change(plan, { target: { value: original } });

    // Assert: no marker, because the tariff still has the recorded price.
    expect(rate('Roaming DC 0,88 €/kWh')).toBeChecked();
    expect(announcement()).toHaveTextContent('Charging rate changed: Ionity, Power, Roaming DC, 0,88 €/kWh.');
  });

  it('shows only the recorded rate after the tariff was deleted', async () => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { deleted_at: utc('2026-06-20') });
    const editor = await openEditor(receipt);

    // Assert
    expect(screen.getAllByRole('radio')).toEqual([rate('Roaming DC 0,88 €/kWh recorded')]);
    expect(rate('Roaming DC 0,88 €/kWh recorded')).toBeChecked();

    // Act: leave the original date and return.
    pickDate('16.06.2026');
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(announcement()).toHaveTextContent('Ionity has no tariff for this date. Choose a provider.');
    pickDate('15.06.2026');

    // Assert
    expect(rate('Roaming DC 0,88 €/kWh recorded')).toBeChecked();
    expect(announcement()).toHaveTextContent('Pricing for this date: Ionity, Power, Roaming DC, 0,88 €/kWh recorded.');
    expect(await editor.save()).toMatchObject({ applied_price_per_kwh: 88, total_cost: 915 });
  });

  it('can return to a deleted tariff after trying another provider', async () => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { deleted_at: utc('2026-06-20') });
    await db.providers.add({ ...provider, id: 'second', name: 'Maingau' });
    await db.charging_plans.add({ ...tariff, id: 'second-tariff', provider_id: 'second', name: 'Flex' });
    const editor = await openEditor(receipt);
    const providerField = screen.getByLabelText(/^provider/i);

    // Act
    fireEvent.change(providerField, { target: { value: 'second' } });
    await waitFor(() => expect(screen.getByLabelText(/^plan/i)).toHaveDisplayValue('Flex'));
    fireEvent.change(providerField, { target: { value: 'provider' } });

    // Assert
    expect(rate('Roaming DC 0,88 €/kWh recorded')).toBeChecked();
    expect(await editor.save()).toMatchObject({ tariff_plan_id: 'tariff', total_cost: 915 });
  });

  it('restores an explicitly selected recorded rate after a provider forces another rate', async () => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { deleted_at: utc('2026-06-20') });
    await db.providers.add({ ...provider, id: 'second', name: 'Maingau' });
    await db.charging_plans.add({
      ...tariff, id: 'second-tariff', provider_id: 'second', name: 'Flex', roaming_dc_price_per_kwh: undefined,
    });
    const editor = await openEditor(receipt);
    const providerField = screen.getByLabelText(/^provider/i);

    // Act
    fireEvent.click(rate('Roaming DC 0,88 €/kWh recorded'));
    fireEvent.change(providerField, { target: { value: 'second' } });
    await waitFor(() => expect(rate('Domestic AC 0,45 €/kWh')).toBeChecked());
    fireEvent.change(providerField, { target: { value: 'provider' } });

    // Assert
    expect(rate('Roaming DC 0,88 €/kWh recorded')).toBeChecked();
    expect(await editor.save()).toMatchObject({ tariff_plan_id: 'tariff', total_cost: 915 });
  });

  it('keeps the recorded rate reachable when the tariff is deleted after another rate was chosen', async () => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    const editor = await openEditor(receipt);
    fireEvent.click(rate('Domestic AC 0,45 €/kWh'));

    // Act
    await db.charging_plans.update('tariff', { deleted_at: utc('2026-06-20') });

    // Assert: the chosen rate is gone, and nothing else is selected unnoticed.
    const recorded = await screen.findByRole('radio', { name: 'Roaming DC 0,88 €/kWh recorded' });
    expect(recorded).not.toBeChecked();
    expect(recorded).toHaveAttribute('tabindex', '0');

    // Act
    fireEvent.click(recorded);

    // Assert
    expect(recorded).toBeChecked();
    expect(await editor.save()).toMatchObject({ applied_price_per_kwh: 88, total_cost: 915 });
  });

  const basicTariff: ChargingPlan = {
    ...tariff,
    id: 'basic',
    name: 'Basic',
    ac_price_per_kwh: 52,
    dc_price_per_kwh: undefined,
    roaming_ac_price_per_kwh: 58,
    roaming_dc_price_per_kwh: 99,
  };

  it.each([
    { remaining: 'another tariff', plan: basicTariff },
    { remaining: 'another version of the tariff', plan: { ...basicTariff, name: 'Power', valid_from: utc('2026-07-01') } },
  ])('keeps the receipt when its version is deleted while the form is open and $remaining remains', async ({ plan }) => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.add(plan);
    const editor = await openEditor(receipt);

    // Act: another tab or a sync deletes the version, then the remaining one covers the date.
    await db.charging_plans.update('tariff', { deleted_at: utc('2026-06-20') });
    await db.charging_plans.update('basic', { valid_from: utc('2026-01-01') });

    // Assert
    await waitFor(() => expect(screen.getByLabelText(/^plan/i)).toHaveValue('historical::tariff'));
    expect(screen.getAllByRole('radio')).toEqual([rate('Roaming DC 0,88 €/kWh recorded')]);
    expect(await editor.save()).toMatchObject({ tariff_plan_id: 'tariff', applied_price_per_kwh: 88, total_cost: 915 });
  });

  it('returns to a deleted tariff instead of the only other tariff after trying another provider', async () => {
    // Arrange
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { deleted_at: utc('2026-06-20') });
    await db.charging_plans.add(basicTariff);
    await db.providers.add({ ...provider, id: 'second', name: 'Maingau' });
    await db.charging_plans.add({ ...tariff, id: 'second-tariff', provider_id: 'second', name: 'Flex' });
    const editor = await openEditor(receipt);
    const providerField = screen.getByLabelText(/^provider/i);

    // Act
    fireEvent.change(providerField, { target: { value: 'second' } });
    fireEvent.change(providerField, { target: { value: 'provider' } });

    // Assert
    expect(rate('Roaming DC 0,88 €/kWh recorded')).toBeChecked();
    expect(await editor.save()).toMatchObject({ tariff_plan_id: 'tariff', total_cost: 915 });
  });

  it('keeps a version that applies on a new date when the version on the receipt is deleted', async () => {
    // Arrange: the receipt moves to a date that a later version of its tariff covers.
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { valid_to: utc('2026-07-01') });
    await db.charging_plans.add({ ...tariff, id: 'later', valid_from: utc('2026-07-01'), roaming_dc_price_per_kwh: 91 });
    const editor = await openEditor(receipt);
    pickDate('01.07.2026', 'next');
    expect(rate('Roaming DC 0,91 €/kWh')).toBeChecked();

    // Act
    await db.charging_plans.update('tariff', { deleted_at: utc('2026-06-20') });
    await screen.findByRole('option', { name: 'Power' });
    await waitFor(() => expect(screen.getAllByRole('option', { name: 'Power' })).toHaveLength(2));

    // Assert: the later version stays selected, and the receipt's date brings the receipt back.
    expect(rate('Roaming DC 0,91 €/kWh')).toBeChecked();
    pickDate('15.06.2026', 'previous');
    expect(screen.getAllByRole('radio')).toEqual([rate('Roaming DC 0,88 €/kWh recorded')]);
    pickDate('01.07.2026', 'next');
    fireEvent.change(screen.getByLabelText(/^plan/i), { target: { value: 'provider::power' } });
    expect(await editor.save()).toMatchObject({ tariff_plan_id: 'later', applied_price_per_kwh: 91, total_cost: 945 });
  });

  it('asks for a plan again when the tariff the driver chose is deleted during the save', async () => {
    // Arrange: the tariff on the receipt is gone, and the driver chose the other one.
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { deleted_at: utc('2026-06-20') });
    await db.charging_plans.add(basicTariff);
    const onSubmit = vi.fn(async (request: Parameters<typeof saveSession>[0]) => {
      await db.charging_plans.update('basic', { deleted_at: utc('2026-06-20') });
      await saveSession(request);
    });
    render(<SessionForm onSubmit={onSubmit} onCancel={vi.fn()} initialValues={receipt} />);
    const save = screen.getByRole('button', { name: /save session/i });
    await waitFor(() => expect(save).toBeEnabled());
    const plan = screen.getByLabelText(/^plan/i);
    fireEvent.change(plan, { target: { value: screen.getByRole<HTMLOptionElement>('option', { name: 'Basic' }).value } });

    // Act
    fireEvent.click(save);
    await screen.findByText('No tariff version applies on the selected date');
    await waitFor(() => expect(plan).toHaveValue(''));
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);

    // Assert
    expect(await screen.findByText('Plan is required')).toBeInTheDocument();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(await db.sessions.get(receipt.id)).toEqual(receipt);
  });

  it('returns to the recorded rate when the rate chosen on another tariff has no price', async () => {
    // Arrange
    await db.charging_plans.add(basicTariff);
    const receipt = await recordReceipt('DC', 'roaming');
    await openEditor(receipt);
    const plan = screen.getByLabelText<HTMLSelectElement>(/^plan/i);
    const original = plan.value;
    fireEvent.change(plan, { target: { value: screen.getByRole<HTMLOptionElement>('option', { name: 'Basic' }).value } });
    fireEvent.click(rate('Roaming AC 0,58 €/kWh'));

    // Act
    fireEvent.change(plan, { target: { value: original } });

    // Assert
    expect(rate('Roaming DC 0,88 €/kWh')).toBeChecked();
  });

  it('reports a missing tariff version only when the recorded rate is not selected', async () => {
    // Arrange: the tariff was moved away from the date of the receipt.
    const receipt = await recordReceipt('DC', 'roaming');
    await db.charging_plans.update('tariff', { valid_from: utc('2026-06-20') });
    await openEditor(receipt);
    const message = 'No tariff version applies on the selected date';

    // Assert
    expect(rate('Roaming DC 0,88 €/kWh recorded')).toBeChecked();
    expect(screen.queryByText(message)).not.toBeInTheDocument();

    // Act
    pickDate('16.06.2026');

    // Assert
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it('keeps a recorded price of zero', async () => {
    // Arrange
    await db.charging_plans.update('tariff', { ac_price_per_kwh: 0, session_fee: 0 });
    const receipt = await recordReceipt('AC', 'standard');
    await db.charging_plans.update('tariff', { ac_price_per_kwh: 45, session_fee: 35 });

    // Act
    const editor = await openEditor(receipt);

    // Assert
    expect(rate('Domestic AC 0,00 €/kWh recorded')).toBeChecked();
    expect(await editor.save()).toMatchObject({ applied_price_per_kwh: 0, total_cost: 0 });
  });
});
