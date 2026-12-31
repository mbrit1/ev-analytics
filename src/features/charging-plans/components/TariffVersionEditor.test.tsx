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

type HarnessProps = Partial<Pick<TariffVersionEditorProps, 'onSwitch' | 'onSubmit' | 'onDialogOpenChange' | 'isDialogBlocked' | 'today' | 'providerVersions'>> & {
  versions: ChargingPlan[];
  initialTarget?: TariffEditTarget;
};

function Harness({
  versions, initialTarget = { kind: 'default' }, today = TODAY, onSwitch, onSubmit, onDialogOpenChange, isDialogBlocked = false,
  providerVersions = versions,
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
      providerVersions={providerVersions}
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
    expect(onDialogOpenChange).toHaveBeenLastCalledWith(true, false);
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(rows()[1]).toHaveFocus();
    await user.click(rows()[1]);
    await user.keyboard('{Escape}');

    // Assert: Nothing was switched or lost.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onDialogOpenChange).toHaveBeenLastCalledWith(false, false);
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

  describe('removing upcoming prices', () => {
    const openRemoval = (versionId: string, props: HarnessProps) => {
      render(<Harness {...props} initialTarget={{ kind: 'upcoming', versionId }} />);
      fireEvent.click(screen.getByRole('button', { name: 'Remove upcoming prices' }));
      return screen.getByRole('dialog', { name: 'Remove upcoming prices?' });
    };
    const listed = (dialog: HTMLElement) => within(dialog).queryAllByRole('term')
      .map((term) => `${term.textContent}: ${term.nextElementSibling?.textContent}`.replaceAll('\u00a0', ' '));

    it.each<[string, TariffEditTarget, ChargingPlan[]]>([
      ['current prices', { kind: 'default' }, [CURRENT, PROMOTION]],
      ['new prices', { kind: 'new' }, [CURRENT, PROMOTION]],
      ['the only prices of a tariff that has started', { kind: 'default' }, [{ ...CURRENT, valid_to: null }]],
    ])('is not offered for %s', (_case, initialTarget, versions) => {
      // Arrange and Act: Open prices that are not upcoming ones.
      render(<Harness versions={versions} initialTarget={initialTarget} />);

      // Assert: Neither way of removing them is there.
      expect(screen.queryByRole('button', { name: /remove|delete/i })).not.toBeInTheDocument();
    });

    const ENDED = { ...CURRENT, valid_to: utc('2026-12-01') };
    const EARLY_END = { ...CURRENT, valid_to: utc('2027-01-01') };

    it.each<[string, string, ChargingPlan[], string]>([
      ['the current prices replace the last ones', 'promotion', [CURRENT, { ...PROMOTION, valid_to: null }], 'The current prices will continue with no end date.'],
      ['the current prices replace a middle version', 'promotion', [CURRENT, PROMOTION, REGULAR], 'The current prices will continue until 31 Jan 2027.'],
      ['a promotion becomes permanent', 'regular', [CURRENT, PROMOTION, REGULAR], 'The prices from 10 Jan 2027 will continue with no end date.'],
      ['a gap gets longer', 'promotion', [EARLY_END, PROMOTION, REGULAR], 'There will be no prices from 01 Jan 2027 to 31 Jan 2027.'],
      ['a gap that has begun gets longer', 'promotion', [ENDED, PROMOTION, REGULAR], 'There will be no prices until 31 Jan 2027.'],
      ['nothing follows a gap', 'promotion', [EARLY_END, PROMOTION], 'This tariff will end on 31 Dec 2026.'],
      ['the tariff starts later', 'promotion', [PROMOTION, REGULAR], 'This tariff will start on 01 Feb 2027.'],
      ['the tariff becomes retired', 'promotion', [ENDED, PROMOTION], 'The earlier prices ended on 30 Nov 2026. This tariff will move to Retired tariffs and can no longer be edited.'],
    ])('states the result when %s', (_case, versionId, versions, result) => {
      // Arrange and Act: Ask to remove one version.
      const dialog = openRemoval(versionId, { versions });

      // Assert: The dialog names the removed prices and what follows from it.
      const start = versionId === 'regular' ? '01 Feb 2027' : '10 Jan 2027';
      expect(dialog).toHaveAccessibleDescription(`The prices from ${start} will be removed. ${result}`);
    });

    it('lists the continuing prices, including those they lack', () => {
      // Arrange: The removed prices have a DC price and a fee, which the current ones lack.
      const upcoming = { ...PROMOTION, valid_to: null, dc_price_per_kwh: 59, session_fee: 100 };

      // Act: Ask to remove them.
      const dialog = openRemoval('promotion', { versions: [CURRENT, upcoming] });

      // Assert: A missing price is unavailable, not free.
      expect(listed(dialog)).toEqual(['Domestic AC: 0,39 €', 'Domestic DC: Unavailable', 'Session Fee: 0,00 €']);
    });

    it('explains a monthly fee conflict instead of offering to remove', async () => {
      // Arrange: The current prices have a monthly fee, and another tariff charges one from March.
      const user = userEvent.setup();
      const onSubmit = vi.fn();
      const versions = [{ ...CURRENT, monthly_base_fee: 499 }, { ...PROMOTION, valid_to: null }];
      // The other tariff exists already, and only its fee starts then.
      const others = [
        plan('other', '2026-01-01', '2027-03-01', { name: 'Plus' }),
        plan('other-fee', '2027-03-01', null, { name: 'Plus', monthly_base_fee: 999 }),
      ];
      render(<Harness versions={versions} providerVersions={[...versions, ...others]} onSubmit={onSubmit} initialTarget={{ kind: 'upcoming', versionId: 'promotion' }} />);
      change('AC Price', '0,31');

      // Act: Ask to remove the prices, then go back.
      await user.click(screen.getByRole('button', { name: 'Remove upcoming prices' }));
      const dialog = screen.getByRole('dialog', { name: 'These prices can’t be removed' });
      expect(dialog).toHaveTextContent('“Plus” already has a monthly base fee from 01 Mar 2027.');
      expect(dialog).toHaveTextContent('Edit these upcoming prices, or change that tariff first.');
      expect(within(dialog).getAllByRole('button').map((button) => button.textContent)).toEqual(['Keep editing']);
      await user.click(within(dialog).getByRole('button'));

      // Assert: Nothing was sent, and the input is still there.
      expect(onSubmit).not.toHaveBeenCalled();
      expect(screen.getByLabelText('AC Price')).toHaveValue('0,31');
      expect(screen.getByRole('button', { name: 'Remove upcoming prices' })).toHaveFocus();
    });

    it('keeps focus in the dialog when synced data takes the focused button away', async () => {
      // Arrange: The removal is allowed, and focus is on the button that does it.
      const user = userEvent.setup();
      const versions = [{ ...CURRENT, monthly_base_fee: 499 }, { ...PROMOTION, valid_to: null }];
      const others = [
        plan('other', '2026-01-01', '2027-03-01', { name: 'Plus' }),
        plan('other-fee', '2027-03-01', null, { name: 'Plus', monthly_base_fee: 999 }),
      ];
      const initialTarget: TariffEditTarget = { kind: 'upcoming', versionId: 'promotion' };
      const { rerender } = render(<Harness versions={versions} initialTarget={initialTarget} />);
      await user.click(screen.getByRole('button', { name: 'Remove upcoming prices' }));
      await user.tab();
      expect(screen.getByRole('button', { name: 'Remove prices' })).toHaveFocus();

      // Act: Another tariff with a monthly fee arrives.
      rerender(<Harness versions={versions} providerVersions={[...versions, ...others]} initialTarget={initialTarget} />);

      // Assert
      const dialog = screen.getByRole('dialog', { name: 'These prices can’t be removed' });
      await waitFor(() => expect(dialog).toHaveFocus());
    });

    it('keeps the prices and the input on Keep prices or Escape', async () => {
      // Arrange: Change a price, which the dialog does not ask about.
      const user = userEvent.setup();
      const onSubmit = vi.fn();
      render(<Harness versions={[CURRENT, PROMOTION]} onSubmit={onSubmit} initialTarget={{ kind: 'upcoming', versionId: 'promotion' }} />);
      change('AC Price', '0,31');
      const trigger = screen.getByRole('button', { name: 'Remove upcoming prices' });

      // Act and Assert: Both ways lead back to the button.
      for (const close of [() => user.click(screen.getByRole('button', { name: 'Keep prices' })), () => user.keyboard('{Escape}')]) {
        await user.click(trigger);
        expect(screen.getByRole('button', { name: 'Keep prices' })).toHaveFocus();
        await close();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
      }
      expect(screen.getByLabelText('AC Price')).toHaveValue('0,31');
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('sends the removal once, stays open while saving and shows why it was refused', async () => {
      // Arrange: Saving takes a moment and is then refused.
      const user = userEvent.setup();
      let refuse!: (error: Error) => void;
      const onSubmit = vi.fn(() => new Promise<void>((_resolve, reject) => { refuse = reject; }));
      const onDialogOpenChange = vi.fn();
      openRemoval('promotion', { versions: [CURRENT, PROMOTION], onSubmit, onDialogOpenChange });

      // Act: Confirm, then try to leave while it is being saved.
      await user.click(screen.getByRole('button', { name: 'Remove prices' }));
      await user.keyboard('{Escape}');

      // Assert: The dialog blocks both actions and reports that it must not be interrupted.
      expect(screen.getByRole('button', { name: 'Removing prices…' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Keep prices' })).toBeDisabled();
      expect(onDialogOpenChange).toHaveBeenLastCalledWith(true, true);
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'remove-upcoming', versionId: 'promotion' },
        [expect.objectContaining({ id: 'current' }), expect.objectContaining({ id: 'promotion' })],
      );

      // Act: Refuse it.
      refuse(new Error('This tariff changed since you opened it.'));

      // Assert: The reason is shown, and the user can leave again.
      expect(await screen.findByRole('alert')).toHaveTextContent('This tariff changed since you opened it.');
      await waitFor(() => expect(onDialogOpenChange).toHaveBeenLastCalledWith(true, false));
      expect(screen.getByRole('button', { name: 'Keep prices' })).toBeEnabled();
    });

    it('does not blame the tariff itself for a monthly fee that arrived while it was open', () => {
      // Arrange: Sync has replaced the upcoming prices, which the open editor does not show yet.
      const versions = [{ ...CURRENT, monthly_base_fee: 499 }, { ...PROMOTION, valid_to: null }];
      const arrived = plan('arrived', '2027-01-10', null, { monthly_base_fee: 999 });

      // Act: Ask to remove the opened prices.
      const dialog = openRemoval('promotion', { versions, providerVersions: [versions[0], arrived] });

      // Assert: Saving refuses this as a changed tariff, not as a conflict.
      expect(within(dialog).getByRole('button', { name: 'Remove prices' })).toBeInTheDocument();
    });

    it.each([
      ['removal', [CURRENT, PROMOTION], 'Remove upcoming prices'],
      ['deletion', [PROMOTION], 'Delete tariff'],
    ])('closes the %s without taking focus when another dialog needs the screen', async (_case, versions, name) => {
      // Arrange: Open the confirmation.
      const user = userEvent.setup();
      const initialTarget: TariffEditTarget = { kind: 'upcoming', versionId: 'promotion' };
      const { rerender } = render(<Harness versions={versions} initialTarget={initialTarget} />);
      const trigger = screen.getByRole('button', { name });
      await user.click(trigger);
      const focus = vi.spyOn(trigger, 'focus');

      // Act: Block the editor's dialog.
      rerender(<Harness versions={versions} initialTarget={initialTarget} isDialogBlocked />);

      // Assert: Focus is left to the other dialog.
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(focus).not.toHaveBeenCalled();
    });

    it('returns to the button when deleting is cancelled', async () => {
      // Arrange: Open the confirmation.
      const user = userEvent.setup();
      render(<Harness versions={[PROMOTION]} />);
      await user.click(screen.getByRole('button', { name: 'Delete tariff' }));

      // Act: Cancel it.
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Keep tariff' }));

      // Assert: The user continues where they were.
      expect(screen.getByRole('button', { name: 'Delete tariff' })).toHaveFocus();
    });

    it('offers to delete the tariff when it has no other version', async () => {
      // Arrange: Open the only prices of a tariff that has not started.
      const user = userEvent.setup();
      const onSubmit = vi.fn().mockResolvedValue(undefined);
      render(<Harness versions={[PROMOTION]} onSubmit={onSubmit} />);
      expect(screen.queryByRole('button', { name: 'Remove upcoming prices' })).not.toBeInTheDocument();

      // Act: Delete it.
      await user.click(screen.getByRole('button', { name: 'Delete tariff' }));
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete tariff' }));

      // Assert: The whole tariff is deleted, guarded by the opened version.
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ kind: 'delete' }, [expect.objectContaining({ id: 'promotion' })]);
    });
  });

  it('keeps a structured affiliation read-only and saves it unchanged', async () => {
    // Arrange: The stored affiliation is an object rather than typed text.
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const affiliation = { membership: 'mobility+' };
    render(<Harness versions={[{ ...CURRENT, valid_to: null, affiliation }]} onSubmit={onSubmit} />);

    // Act: Change a price and save.
    expect(screen.getByLabelText('Affiliation')).toBeDisabled();
    expect(screen.getByText(/cannot be edited here/i)).toBeInTheDocument();
    change('AC Price', '0,41');
    fireEvent.click(screen.getByRole('button', { name: 'Save current prices' }));

    // Assert: The edit is not blocked and the object survives it.
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0][0].affiliation).toEqual(affiliation);
  });
});
