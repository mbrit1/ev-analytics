import { useRef } from 'react';
import { ModalDialog, Slab } from '../../../shared/ui';
import { formatUtcDate } from '../model/logicalTariffs';

interface PaidTariffSwitchDialogProps {
  providerName: string;
  incumbentName: string;
  candidateStart: Date;
  /** Names the element that gets focus after closing. With `null`, the dialog does not move focus. */
  returnFocus: () => HTMLElement | null;
  isPending: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Confirms replacing one earlier paid tariff with a new effective version. */
export function PaidTariffSwitchDialog({
  providerName,
  incumbentName,
  candidateStart,
  returnFocus,
  isPending,
  error,
  onCancel,
  onConfirm,
}: PaidTariffSwitchDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <ModalDialog
      headingId="paid-tariff-switch-heading"
      descriptionId="paid-tariff-switch-description"
      initialFocusRef={cancelRef}
      onDismiss={isPending ? undefined : onCancel}
      returnFocus={returnFocus}
      panelClassName="max-w-lg"
    >
      <Slab className="w-full space-y-4 p-6">
        <div className="space-y-2">
          <h2 id="paid-tariff-switch-heading" className="text-xl font-semibold text-primary">
            Replace active paid tariff?
          </h2>
          <p id="paid-tariff-switch-description" className="text-sm text-secondary">
            {providerName}: replace current tariff <strong>{incumbentName}</strong> with the new tariff effective on{' '}
            <strong>{formatUtcDate(candidateStart)}</strong>?
          </p>
        </div>
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={isPending}
            className="min-h-[44px] rounded-xl bg-secondary/10 px-4 py-2 font-bold text-primary"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isPending}
            className="min-h-[44px] rounded-xl bg-accent px-4 py-2 font-bold text-white"
          >
            {isPending ? 'Switching…' : 'Confirm switch'}
          </button>
        </div>
      </Slab>
    </ModalDialog>
  );
}
