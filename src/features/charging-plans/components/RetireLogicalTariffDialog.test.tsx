import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RetireLogicalTariffDialog } from './RetireLogicalTariffDialog';

const finalActiveDate = new Date('2026-08-16T00:00:00.000Z');

const renderDialog = (
  overrides: Partial<React.ComponentProps<typeof RetireLogicalTariffDialog>> = {},
) => render(
  <RetireLogicalTariffDialog
    logicalTariffLabel="Ionity Lidl"
    finalActiveDate={finalActiveDate}
    firstUpcomingStart={null}
    isPending={false}
    returnFocus={() => null}
    onCancel={vi.fn()}
    onConfirm={vi.fn()}
    {...overrides}
  />,
);

/**
 * Test suite for the tariff retirement confirmation dialog.
 *
 * Verifies the last day, dropped upcoming prices, cancellation,
 * protection while the retirement runs, and failure. The keyboard and focus
 * rules of all dialogs are covered by the ModalDialog suite.
 */
describe('RetireLogicalTariffDialog', () => {
  it('states the last day, what stays possible and what cannot be done afterwards', () => {
    // Arrange: Render a tariff without upcoming prices.
    renderDialog();

    // Act: Read the confirmation surface before taking action.
    const dialog = screen.getByRole('dialog', { name: 'Retire tariff?' });

    // Assert: Nothing is said about prices that do not exist.
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription(
      'Ionity Lidl: the last day is 16 Aug 2026. '
      + 'Recorded charging sessions keep their prices, and you can still enter or edit sessions up to the last day. '
      + "After that day, the tariff can't be edited. To use it again, create a new tariff from it under Retired tariffs.",
    );
  });

  it('states that upcoming prices are dropped for good', () => {
    // Arrange and Act: Render a tariff with upcoming prices.
    renderDialog({ firstUpcomingStart: new Date('2026-09-01T00:00:00.000Z') });

    // Assert: The loss is part of the announced description.
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      /16 Aug 2026\. Upcoming prices from 01 Sept 2026 will be dropped\. You can't undo this\. Recorded/,
    );
  });

  it('opens on Keep tariff, and cancels with Escape and that action', async () => {
    // Arrange: Render an idle dialog with a cancel callback.
    const onCancel = vi.fn();
    const user = userEvent.setup();
    renderDialog({ onCancel });

    // Assert: Enter would not confirm anything.
    expect(screen.getByRole('button', { name: 'Keep tariff' })).toHaveFocus();

    // Act: Use both supported non-destructive dismissal paths.
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Keep tariff' }));

    // Assert: Both interactions request cancellation.
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('blocks a second confirmation, Keep tariff and Escape while the retirement runs', async () => {
    // Arrange: Render the pending state after a confirmation request has started.
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const user = userEvent.setup();
    renderDialog({ isPending: true, onConfirm, onCancel });
    const confirm = screen.getByRole('button', { name: /retiring tariff/i });

    // Act: Try to confirm again and to cancel.
    await user.click(confirm);
    await user.click(screen.getByRole('button', { name: 'Keep tariff' }));
    await user.keyboard('{Escape}');

    // Assert: Nothing is written twice, and the result cannot be hidden.
    expect(confirm).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('keeps the dialog open and announces a service failure', () => {
    // Arrange: Render a retirement request rejected by the domain service.
    renderDialog({ error: 'The tariff changed after confirmation. Please review it again.' });

    // Act: Locate the accessible failure message.
    const alert = screen.getByRole('alert');

    // Assert: The user can recover without losing the confirmation context.
    expect(alert).toHaveTextContent('The tariff changed after confirmation. Please review it again.');
    expect(screen.getByRole('dialog', { name: 'Retire tariff?' })).toBeInTheDocument();
  });
});
