import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { DeleteLogicalTariffDialog } from './DeleteLogicalTariffDialog';

/**
 * Test suite for the tariff deletion confirmation dialog.
 *
 * Verifies required warning copy, explicit confirmation, cancellation, protection
 * while the deletion runs, and rejection handling. The keyboard and focus rules of
 * all dialogs are covered by the ModalDialog suite.
 */
describe('DeleteLogicalTariffDialog', () => {
  it('renders the required warning copy and confirms only through the destructive action', async () => {
    // Arrange: Render the confirmation dialog with working handlers.
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(
      <DeleteLogicalTariffDialog
        logicalTariffLabel="Ionity Lidl"
        isDeleting={false}
        returnFocus={() => null}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    // Act: Inspect the warning and confirm deletion.
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByText("This deletes the tariff and all its prices. You can't undo this.")).toBeInTheDocument();
    expect(screen.getByText('Recorded charging sessions keep their prices.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete tariff' }));

    // Assert: The destructive action calls the confirm handler.
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('keeps the dialog open and shows a root alert when deletion rejects', async () => {
    // Arrange: Render the dialog with a rejecting delete callback.
    const user = userEvent.setup();
    render(
      <DeleteLogicalTariffDialog
        logicalTariffLabel="Ionity Lidl"
        isDeleting={false}
        returnFocus={() => null}
        onConfirm={vi.fn().mockRejectedValue(new Error('Deletion failed'))}
        onCancel={vi.fn()}
      />,
    );

    // Act: Attempt the deletion and wait for the rejection path.
    await user.click(screen.getByRole('button', { name: 'Delete tariff' }));

    // Assert: The dialog remains mounted and surfaces the root alert.
    expect(await screen.findByRole('alert')).toHaveTextContent('Deletion failed');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('describes what is removed, opens on Keep tariff, and cancels with Escape and that action', async () => {
    // Arrange: Open the idle dialog.
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(
      <DeleteLogicalTariffDialog
        logicalTariffLabel="Ionity Lidl"
        isDeleting={false}
        returnFocus={() => null}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
        onCancel={onCancel}
      />,
    );

    // Assert: The consequence is announced on opening, and Enter would not delete anything.
    expect(screen.getByRole('dialog', { name: 'Delete tariff?' }))
      .toHaveAccessibleDescription("This deletes the tariff and all its prices. You can't undo this. Recorded charging sessions keep their prices.");
    expect(screen.getByRole('button', { name: 'Keep tariff' })).toHaveFocus();

    // Act: Use both ways to cancel.
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Keep tariff' }));

    // Assert: Each one cancels.
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('blocks a second deletion, Keep tariff and Escape while the first deletion runs', async () => {
    // Arrange: Let the parent switch the dialog to its controlled pending state after one request.
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <DeleteLogicalTariffDialog
        logicalTariffLabel="Ionity Lidl"
        isDeleting={false}
        returnFocus={() => null}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    // Act: Start one deletion, then try to repeat and to cancel it after the owner reports pending state.
    await user.click(screen.getByRole('button', { name: 'Delete tariff' }));
    view.rerender(
      <DeleteLogicalTariffDialog
        logicalTariffLabel="Ionity Lidl"
        isDeleting
        returnFocus={() => null}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Delete tariff' }));
    await user.click(screen.getByRole('button', { name: 'Keep tariff' }));
    await user.keyboard('{Escape}');

    // Assert: The deletion runs once and its result cannot be hidden.
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });
});
