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
 * Verifies inclusive-date disclosure, historical immutability, cancellation,
 * protection while the retirement runs, and failure. The keyboard and focus
 * rules of all dialogs are covered by the ModalDialog suite.
 */
describe('RetireLogicalTariffDialog', () => {
  it('explains the inclusive final date, same-day coverage, future cancellation, and immutability', () => {
    // Arrange: Render a current tariff with future scheduled changes.
    renderDialog();

    // Act: Read the confirmation surface before taking action.
    const dialog = screen.getByRole('dialog', { name: /retire tariff/i });

    // Assert: The user receives the complete irreversible-retirement disclosure.
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription(/final active date is 2026-08-16/i);
    expect(screen.getByText(/sessions on 2026-08-16 remain covered/i)).toBeInTheDocument();
    expect(screen.getByText(/future scheduled versions and promotions will be cancelled/i)).toBeInTheDocument();
    expect(screen.getByText(/cannot be reversed by editing the historical tariff/i)).toBeInTheDocument();
  });

  it('opens on Cancel, and cancels with Escape and the Cancel action', async () => {
    // Arrange: Render an idle dialog with a cancel callback.
    const onCancel = vi.fn();
    const user = userEvent.setup();
    renderDialog({ onCancel });

    // Assert: Enter would not confirm anything.
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    // Act: Use both supported non-destructive dismissal paths.
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    // Assert: Both interactions request cancellation.
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('blocks a second confirmation, Cancel and Escape while the retirement runs', async () => {
    // Arrange: Render the pending state after a confirmation request has started.
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const user = userEvent.setup();
    renderDialog({ isPending: true, onConfirm, onCancel });
    const confirm = screen.getByRole('button', { name: /retiring tariff/i });

    // Act: Try to confirm again and to cancel.
    await user.click(confirm);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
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
    expect(screen.getByRole('dialog', { name: /retire tariff/i })).toBeInTheDocument();
  });
});
