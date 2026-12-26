import { useRef, useState } from 'react';
import { ModalDialog, Slab } from '../../../shared/ui';

interface DeleteLogicalTariffDialogProps {
  logicalTariffLabel: string;
  /** Names the element that gets focus after closing. With `null`, the dialog does not move focus. */
  returnFocus: () => HTMLElement | null;
  isDeleting: boolean;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}

/**
 * Confirmation dialog for deleting all versions of a logical tariff together.
 */
export function DeleteLogicalTariffDialog({
  logicalTariffLabel,
  returnFocus,
  isDeleting,
  onConfirm,
  onCancel,
}: DeleteLogicalTariffDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleConfirm = async () => {
    setErrorMessage(null);

    try {
      await onConfirm();
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Unable to delete the tariff. Please try again.',
      );
    }
  };

  return (
    <ModalDialog
      headingId="delete-logical-tariff-heading"
      descriptionId="delete-logical-tariff-description"
      initialFocusRef={cancelRef}
      onDismiss={isDeleting ? undefined : onCancel}
      returnFocus={returnFocus}
      panelClassName="max-w-xl"
    >
      <Slab className="w-full space-y-5 p-6">
        <div className="space-y-2">
          <h2 id="delete-logical-tariff-heading" className="text-2xl font-bold text-primary">
            Delete tariff
          </h2>
          <p className="text-sm text-secondary">{logicalTariffLabel}</p>
        </div>
        <p id="delete-logical-tariff-description" className="text-sm text-primary">
          This removes the complete logical tariff, including all scheduled changes and promotions.
        </p>
        <p className="text-sm text-primary">
          Historical charging sessions will keep their saved prices and tariff snapshots.
        </p>
        {errorMessage && (
          <p role="alert" className="text-sm font-medium text-red-500">
            {errorMessage}
          </p>
        )}
        <div className="flex flex-col gap-3 sm:flex-row">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={isDeleting}
            className="flex min-h-[44px] flex-1 items-center justify-center rounded-xl bg-secondary/10 px-4 py-3 font-bold text-primary transition-colors hover:bg-secondary/20"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isDeleting}
            onClick={handleConfirm}
            className="flex min-h-[44px] flex-1 items-center justify-center rounded-xl bg-red-600 px-4 py-3 font-bold text-white transition-opacity hover:bg-red-700 disabled:opacity-50"
          >
            Delete complete tariff
          </button>
        </div>
      </Slab>
    </ModalDialog>
  );
}
