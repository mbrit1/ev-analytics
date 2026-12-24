import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChargingPlan } from '../../../infra/db';
import { buildLogicalTariffs, type LogicalTariff } from '../model/logicalTariffs';
import { resolveOpenedPrices, type TariffEditTarget } from '../model/tariffEditTarget';
import { TariffVersionEditor, type TariffVersionEditorProps } from './TariffVersionEditor';

const utc = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const TODAY = utc('2026-12-20');

const plan = (id: string, from: string, to: string | null, overrides: Partial<ChargingPlan> = {}): ChargingPlan => ({
  id, user_id: 'user-1', provider_id: 'p1', name: 'eCharge',
  valid_from: utc(from), valid_to: to ? utc(to) : null,
  ac_price_per_kwh: 39, monthly_base_fee: 0, session_fee: 0,
  created_at: utc('2026-01-01'), updated_at: utc('2026-01-01'), ...overrides,
});

const CURRENT = plan('current', '2026-01-01', '2027-01-10', { affiliation: 'Lidl Plus', notes: 'App only' });
const PROMOTION = plan('promotion', '2027-01-10', '2027-02-01', { ac_price_per_kwh: 29 });
const REGULAR = plan('regular', '2027-02-01', null, { ac_price_per_kwh: 44 });

const toTariff = (versions: ChargingPlan[], today = TODAY): LogicalTariff => buildLogicalTariffs(versions, today)[0];

type HarnessProps = Partial<Pick<TariffVersionEditorProps, 'onSwitch' | 'onSubmit' | 'onDialogOpenChange' | 'isDialogBlocked' | 'today'>> & {
  versions: ChargingPlan[];
  initialTarget?: TariffEditTarget;
};

function Harness({
  versions, initialTarget = { kind: 'default' }, today = TODAY, onSwitch, onSubmit, onDialogOpenChange, isDialogBlocked = false,
}: HarnessProps) {
  const [target, setTarget] = useState(initialTarget);
  const [noop] = useState(() => vi.fn());
  const tariff = toTariff(versions, today);
  const opened = resolveOpenedPrices(tariff, target, today);
  if (!opened) return <p>unavailable</p>;

  return (
    <TariffVersionEditor
      tariff={tariff}
      tariffLabel="Lidl · eCharge"
      target={target}
      opened={opened}
      today={today}
      getHref={({ kind }) => `#${kind}`}
      onSwitch={(next) => { onSwitch?.(next); setTarget(next); }}
      onSubmit={onSubmit ?? noop}
      onCancel={noop}
      isDialogBlocked={isDialogBlocked}
      onDialogOpenChange={onDialogOpenChange ?? noop}
    />
  );
}

const rows = () => within(screen.getByRole('navigation', { name: 'Prices' })).getAllByRole('link');
const readText = (element: HTMLElement) => element.textContent!.replaceAll('\u00a0', ' ').replace('·', '');
const change = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

const pickStart = (day: string) => {
  fireEvent.click(screen.getByRole('button', { name: /valid from/i }));
  for (let step = 0; step < 24 && screen.getByTestId('date-picker-month').getAttribute('data-month')! < day.slice(0, 7); step += 1) {
    fireEvent.click(screen.getByRole('button', { name: /next month/i }));
  }
  fireEvent.click(screen.getByRole('button', { name: `Choose ${day.split('-').reverse().join('.')}` }));
  fireEvent.click(screen.queryByRole('button', { name: /apply/i }) ?? screen.getByRole('button', { name: /set date/i }));
};

/**
 * Test suite for the editor of one tariff's current and upcoming prices.
 *
 * Verifies the version list, which fields each version offers, the changes that
 * saving sends, and that unsaved input is only dropped after asking.
 */
describe('TariffVersionEditor', () => {
  beforeEach(() => {
    // An empty date picker opens on the real month, so keep it on the fixtures' day.
    vi.useFakeTimers({ toFake: ['Date'], now: utc('2026-12-20') });
    // Browsers return a promise, which must not become an effect's cleanup.
    vi.stubGlobal('scrollTo', vi.fn().mockResolvedValue(undefined));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists every version with its dates and marks the open one', () => {
    // Arrange and Act: Open a tariff with current prices, a promotion and later prices.
    render(<Harness versions={[CURRENT, PROMOTION, REGULAR]} />);

    // Assert: Dates always include the year, and only the current prices are marked.
    expect(rows().map(readText)).toEqual([
      'Current until 09 Jan 2027',
      'Upcoming 10 Jan – 31 Jan 2027',
      'Upcoming from 01 Feb 2027',
      'Add upcoming prices',
    ]);
    expect(rows().map((row) => row.getAttribute('aria-current'))).toEqual(['page', null, null, null]);
    expect(screen.getByRole('heading', { name: 'Current prices' })).toBeInTheDocument();
  });

  it('shows only the row for adding prices while there is one version', () => {
    // Arrange and Act: Open a tariff without upcoming prices.
    render(<Harness versions={[{ ...CURRENT, valid_to: null }]} />);

    // Assert: The heading already names the only prices.
    expect(rows().map(readText)).toEqual(['Add upcoming prices']);
  });

  it('explains why nothing can be added when the tariff ends today', () => {
    // Arrange and Act: Leave no day for later prices.
    render(<Harness versions={[{ ...CURRENT, valid_to: utc('2026-12-21') }]} />);

    // Assert: A reason replaces the link.
    expect(screen.queryByRole('link', { name: /add upcoming/i })).not.toBeInTheDocument();
    expect(screen.getByText(/no day is left for upcoming prices/i)).toBeInTheDocument();
  });

  it('fixes both dates of current prices that others follow directly', async () => {
    // Arrange: Open current prices that end when a promotion starts.
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<Harness versions={[CURRENT, PROMOTION]} onSubmit={onSubmit} />);

    // Act: Save with a new name and price.
    expect(screen.queryByRole('button', { name: /valid (from|to)/i })).not.toBeInTheDocument();
    expect(screen.getByText('09 Jan 2027')).toBeInTheDocument();
    expect(screen.getByText('Upcoming prices start the day after.')).toBeInTheDocument();
    change(/tariff name/i, 'Plus');
    change('AC Price', '0,41');
    fireEvent.click(screen.getByRole('button', { name: 'Save current prices' }));

    // Assert: The exclusive end survives, and the opened versions guard the save.
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'edit-current', versionId: 'current', name: 'Plus', validTo: utc('2027-01-10'),
        affiliation: 'Lidl Plus', notes: 'App only', prices: expect.objectContaining({ ac_price_per_kwh: 41 }),
      }),
      [expect.objectContaining({ id: 'current' }), expect.objectContaining({ id: 'promotion' })],
    );
  });

  it('keeps the end date editable when a gap follows', () => {
    // Arrange and Act: Leave one day between the current and the upcoming prices.
    render(<Harness versions={[{ ...CURRENT, valid_to: utc('2027-01-09') }, PROMOTION]} />);

    // Assert: The end can still be corrected.
    expect(screen.getByRole('button', { name: /valid to/i })).toHaveTextContent('08.01.2027');
  });

  it.each([
    ['later prices of a running tariff', [CURRENT, PROMOTION], 'promotion', false],
    ['the first prices of a tariff that has not started', [PROMOTION, REGULAR], 'promotion', true],
    ['later prices of a tariff that has not started', [PROMOTION, REGULAR], 'regular', false],
  ])('offers the name for %s: %#', (_case, versions, versionId, canRename) => {
    // Arrange and Act: Open one upcoming version.
    render(<Harness versions={versions} initialTarget={{ kind: 'upcoming', versionId }} />);

    // Assert: Its dates are fixed, and the name is a field only where it applies to all versions.
    expect(screen.getByRole('heading', { name: 'Upcoming prices' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /valid (from|to)/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/tariff name/i) !== null).toBe(canRename);
    expect(screen.getByText('Lidl · eCharge')).toBeInTheDocument();
  });

  it('switches without asking while nothing changed and focuses the opened prices', async () => {
    // Arrange: Open the current prices.
    const onSwitch = vi.fn();
    const user = userEvent.setup();
    render(<Harness versions={[CURRENT, PROMOTION]} onSwitch={onSwitch} />);
    expect(screen.getByRole('heading', { name: 'Current prices' })).not.toHaveFocus();

    // Act: Open the promotion's prices.
    await user.click(rows()[1]);

    // Assert: The form shows the other version and announces it; only opening the editor scrolled to its start.
    expect(window.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: 'auto' });
    expect(onSwitch).toHaveBeenCalledExactlyOnceWith({ kind: 'upcoming', versionId: 'promotion' });
    expect(screen.getByRole('heading', { name: 'Upcoming prices' })).toHaveFocus();
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,29');
  });

  it('asks before dropping changes and keeps them when editing continues', async () => {
    // Arrange: Change a price.
    const onSwitch = vi.fn();
    const onDialogOpenChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness versions={[CURRENT, PROMOTION]} onSwitch={onSwitch} onDialogOpenChange={onDialogOpenChange} />);
    change('AC Price', '0,55');

    // Act: Try to switch, then decline with the button and with Escape.
    await user.click(rows()[1]);
    const dialog = screen.getByRole('dialog', { name: 'Discard changes?' });
    expect(dialog).toHaveTextContent('Your changes to the current prices haven’t been saved.');
    expect(within(dialog).getByRole('button', { name: 'Keep editing' })).toHaveFocus();
    expect(onDialogOpenChange).toHaveBeenLastCalledWith(true);
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(rows()[1]).toHaveFocus();
    await user.click(rows()[1]);
    await user.keyboard('{Escape}');

    // Assert: Nothing was switched or lost.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onDialogOpenChange).toHaveBeenLastCalledWith(false);
    expect(onSwitch).not.toHaveBeenCalled();
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,55');

    // Act: Switch again and confirm.
    await user.click(rows()[1]);
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));

    // Assert: The other prices are open and focused.
    expect(onSwitch).toHaveBeenCalledOnce();
    expect(screen.getByRole('heading', { name: 'Upcoming prices' })).toHaveFocus();
  });

  it('closes the question without losing input when another dialog needs the screen', async () => {
    // Arrange: Open the question.
    const user = userEvent.setup();
    const { rerender } = render(<Harness versions={[CURRENT, PROMOTION]} />);
    change('AC Price', '0,55');
    await user.click(rows()[1]);

    // Act: Block the editor's dialog.
    rerender(<Harness versions={[CURRENT, PROMOTION]} isDialogBlocked />);

    // Assert: Only the question is gone, and focus is left to the other dialog.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(rows()[1]).not.toHaveFocus();
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,55');
  });

  it('copies the last prices into the form for new ones and requires a start date', async () => {
    // Arrange: Add prices after a promotion that ends.
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<Harness versions={[CURRENT, PROMOTION]} initialTarget={{ kind: 'new' }} onSubmit={onSubmit} />);
    expect(screen.getByRole('heading', { name: 'New upcoming prices' })).toBeInTheDocument();
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,29');
    expect(screen.getByText('Copied from the prices that start on 10 Jan 2027.')).toBeInTheDocument();
    expect(screen.getByText(/choose a date after 10 Jan 2027, when the last prices start, and no later than/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/tariff name/i)).not.toBeInTheDocument();

    // Act: Save without a start, then choose one.
    fireEvent.click(screen.getByRole('button', { name: 'Save upcoming prices' }));
    expect(await screen.findByText('Choose a start date.')).toBeInTheDocument();
    pickStart('2027-01-20');
    expect(screen.getByText('The prices before these will end on 19 Jan 2027.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save upcoming prices' }));

    // Assert: The end of the tariff is kept.
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      kind: 'add-version', validFrom: utc('2027-01-20'), validTo: utc('2027-02-01'),
    });
  });

  it('refuses a start that became today while the form was open', async () => {
    // Arrange: Choose tomorrow just before UTC midnight.
    const onSubmit = vi.fn();
    const versions = [{ ...CURRENT, valid_to: null }];
    const { rerender } = render(<Harness versions={versions} initialTarget={{ kind: 'new' }} onSubmit={onSubmit} />);
    pickStart('2026-12-21');
    change('AC Price', '0,55');

    // Act: Let the day pass, then save.
    rerender(<Harness versions={versions} today={utc('2026-12-21')} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save upcoming prices' }));

    // Assert: The input stays and the start must be corrected.
    expect(await screen.findByText('These prices must start after 21 Dec 2026.')).toBeInTheDocument();
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,55');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps the input and the opened prices when they end while the form is open', async () => {
    // Arrange: Type into the current prices on their last day.
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    const { rerender } = render(<Harness versions={[CURRENT, PROMOTION]} today={utc('2027-01-09')} onSubmit={onSubmit} />);
    change('AC Price', '0,55');

    // Act: Let the promotion start, then save.
    rerender(<Harness versions={[CURRENT, PROMOTION]} today={utc('2027-01-10')} onSubmit={onSubmit} />);
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,55');
    fireEvent.click(screen.getByRole('button', { name: 'Save current prices' }));

    // Assert: The change still names the prices that were opened, so the service can refuse it.
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ kind: 'edit-current', versionId: 'current' });

    // Act: Open the prices that are current now, which have the same address.
    await user.click(rows()[0]);
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));

    // Assert: The promotion's own prices are shown.
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,29');
    expect(screen.getByRole('heading', { name: 'Current prices' })).toHaveFocus();
  });

  it('shows why a save was refused and keeps the input', async () => {
    // Arrange: Let saving fail.
    const onSubmit = vi.fn().mockRejectedValue(new Error('This tariff changed since you opened it.'));
    render(<Harness versions={[CURRENT, PROMOTION]} onSubmit={onSubmit} />);
    change('AC Price', '0,55');

    // Act: Save.
    fireEvent.click(screen.getByRole('button', { name: 'Save current prices' }));

    // Assert: The reason is announced and nothing typed is lost.
    expect(await screen.findByRole('alert')).toHaveTextContent('This tariff changed since you opened it.');
    expect(screen.getByLabelText('AC Price')).toHaveValue('0,55');
  });
});
