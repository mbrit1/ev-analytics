import { useRef } from 'react';
import { ModalDialog, Slab } from '../../../shared/ui';
import { SIGN_OUT_STOPPED_NOTE } from './signOutStoppedText';
import { addUtcDays, formatLongDisplayDate } from '../model/logicalTariffs';

interface PaidTariffSwitchDialogProps {
  providerName: string;
  incumbentName: string;
  candidateName: string;
  /** Whether the old tariff also has prices after the ones that the switch ends. */
  incumbentHasLaterPrices: boolean;
  candidateStart: Date;
  /** Names the element that gets focus after closing. With `null`, the dialog does not move focus. */
  returnFocus: () => HTMLElement | null;
  isPending: boolean;
  error?: string | null;
  /** Whether this dialog replaced a sign-out that was waiting for the save. */
  stoppedSignOut?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Confirms replacing one earlier paid tariff with a new effective version. */
export function PaidTariffSwitchDialog({
  providerName,
  incumbentName,
  candidateName,
  incumbentHasLaterPrices,
  candidateStart,
  returnFocus,
  isPending,
  error,
  stoppedSignOut = false,
  onCancel,
  onConfirm,
}: PaidTariffSwitchDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const oldName = incumbentName.trim();
  const newName = candidateName.trim();

  return (
    <ModalDialog
      headingId="paid-tariff-switch-heading"
      descriptionId="paid-tariff-switch-description"
      initialFocusRef={cancelRef}
      onDismiss={isPending ? undefined : onCancel}
      returnFocus={returnFocus}
      panelClassName="max-w-lg wrap-anywhere"
    >
      <Slab className="w-full space-y-4 p-[min(1.5rem,6vw)]">
        <div className="space-y-2">
          <h2 id="paid-tariff-switch-heading" className="text-xl font-semibold text-primary">
            Switch tariff?
          </h2>
          <div id="paid-tariff-switch-description" className="space-y-2 text-sm text-slab-secondary">
            <p>
              {providerName}: only one tariff can have a monthly base fee at a time.{' '}
              {incumbentHasLaterPrices ? 'These prices for ' : 'The last day of '}
              {oldName ? <strong>{oldName}</strong> : 'the old tariff'}
              {incumbentHasLaterPrices ? ' end on ' : ' is '}
              <strong>{formatLongDisplayDate(addUtcDays(candidateStart, -1))}</strong>, and{' '}
              {newName ? <strong>{newName}</strong> : 'the new tariff'} starts on{' '}
              <strong>{formatLongDisplayDate(candidateStart)}</strong>.
            </p>{' '}
            <p>
              {incumbentHasLaterPrices
                ? `Later prices for ${oldName || 'the old tariff'} stay unchanged.`
                : `${oldName || 'The old tariff'} then moves to Retired tariffs.`}
            </p>{' '}
            <p>Recorded charging sessions keep their prices.</p>{' '}
            {stoppedSignOut && <p>{SIGN_OUT_STOPPED_NOTE}</p>}
          </div>
        </div>
        {error && <p role="alert" className="text-sm font-medium text-(--feedback-error-foreground)">{error}</p>}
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
            {isPending ? 'Switching…' : 'Switch tariff'}
          </button>
        </div>
      </Slab>
    </ModalDialog>
  );
}
