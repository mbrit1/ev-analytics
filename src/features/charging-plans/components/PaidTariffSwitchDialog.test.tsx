import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PaidTariffSwitchDialog } from './PaidTariffSwitchDialog';

const renderDialog = (overrides: Partial<React.ComponentProps<typeof PaidTariffSwitchDialog>> = {}) => render(
  <PaidTariffSwitchDialog
    providerName="Ionity"
    incumbentName="Old Plan"
    candidateName="New Plan"
    incumbentHasLaterPrices={false}
    candidateStart={new Date('2026-08-15T00:00:00.000Z')}
    isPending={false}
    returnFocus={() => null}
    onCancel={vi.fn()}
    onConfirm={vi.fn()}
    {...overrides}
  />,
);

/**
 * Test suite for the paid-tariff replacement dialog.
 *
 * Verifies its explanation, actions, protection while the switch runs, and
 * failure. The keyboard and focus rules of all dialogs are covered by the
 * ModalDialog suite.
 */
describe('PaidTariffSwitchDialog', () => {
  it('names both tariffs and the start date, and confirms only through its action', async () => {
    // Arrange: Open the idle dialog.
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const user = userEvent.setup();
    renderDialog({ onConfirm, onCancel });

    // Assert: The consequence is announced on opening.
    expect(screen.getByRole('dialog', { name: 'Switch tariff?' }))
      .toHaveAccessibleDescription(
        'Ionity: only one tariff can have a monthly base fee at a time. The last day of Old Plan is 14 Aug 2026, and New Plan starts on 15 Aug 2026. '
        + 'Old Plan then moves to Retired tariffs. Recorded charging sessions keep their prices.',
      );

    // Act: Confirm the switch.
    await user.click(screen.getByRole('button', { name: 'Switch tariff' }));

    // Assert: Only the confirmation is reported.
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('does not say that a tariff with later prices moves to Retired tariffs', () => {
    // Arrange and Act: The old tariff has prices after the ones that end.
    renderDialog({ incumbentHasLaterPrices: true });

    // Assert: The rest of the explanation stays.
    expect(screen.queryByText(/Retired tariffs/)).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      'Ionity: only one tariff can have a monthly base fee at a time. These prices for Old Plan end on 14 Aug 2026, '
      + 'and New Plan starts on 15 Aug 2026. Later prices for Old Plan stay unchanged. Recorded charging sessions keep their prices.',
    );
  });

  it('describes tariffs without a name instead of leaving a blank', () => {
    // Arrange and Act: Neither tariff has a name.
    renderDialog({ incumbentName: ' ', candidateName: '' });

    // Assert: Each one is still identified, also at the start of a sentence.
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      /The last day of the old tariff is 14 Aug 2026, and the new tariff starts on 15 Aug 2026\. The old tariff then moves/,
    );
  });

  it('opens on Cancel, and cancels with Escape and the Cancel action', async () => {
    // Arrange: Open the idle dialog.
    const onCancel = vi.fn();
    const user = userEvent.setup();
    renderDialog({ onCancel });

    // Assert: Enter would not confirm anything.
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    // Act: Use both ways to cancel.
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Assert: Each one cancels.
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('blocks a second confirmation, Cancel and Escape while the switch runs', async () => {
    // Arrange: The switch has started.
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const user = userEvent.setup();
    renderDialog({ isPending: true, onConfirm, onCancel });

    // Act: Try to confirm again and to cancel.
    await user.click(screen.getByRole('button', { name: 'Switching…' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.keyboard('{Escape}');

    // Assert: Nothing is written twice, and the result cannot be hidden.
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('keeps the dialog open and announces a failure', () => {
    // Arrange and Act: The switch was refused.
    renderDialog({ error: 'The tariff changed. Please review it again.' });

    // Assert: The driver can read the error and decide again.
    expect(screen.getByRole('alert')).toHaveTextContent('The tariff changed. Please review it again.');
    expect(screen.getByRole('button', { name: 'Switch tariff' })).toBeEnabled();
  });
});
