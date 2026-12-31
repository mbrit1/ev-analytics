import { useRef } from 'react';
import { ModalDialog, Slab } from '../../../shared/ui';
import { formatLongDisplayDate } from '../model/logicalTariffs';

interface RetireLogicalTariffDialogProps {
  logicalTariffLabel: string;
  finalActiveDate: Date;
  /** The start of the first upcoming prices, which retiring drops; null without any. */
  firstUpcomingStart: Date | null;
  /** Names the element that gets focus after closing. With `null`, the dialog does not move focus. */
  returnFocus: () => HTMLElement | null;
  isPending: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Confirms retirement of the current tariff timeline while preserving its history. */
export function RetireLogicalTariffDialog({
  logicalTariffLabel,
  finalActiveDate,
  firstUpcomingStart,
  returnFocus,
  isPending,
  error,
  onCancel,
  onConfirm,
}: RetireLogicalTariffDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const finalActiveDateLabel = formatLongDisplayDate(finalActiveDate);

  return (
    <ModalDialog
      headingId="retire-logical-tariff-heading"
      descriptionId="retire-logical-tariff-description"
      initialFocusRef={cancelRef}
      onDismiss={isPending ? undefined : onCancel}
      returnFocus={returnFocus}
      panelClassName="max-w-lg"
    >
      <Slab className="w-full space-y-4 p-6">
        <div className="space-y-2">
          <h2 id="retire-logical-tariff-heading" className="text-xl font-semibold text-primary">
            Retire tariff?
          </h2>
          <div id="retire-logical-tariff-description" className="space-y-2 text-sm text-secondary">
            <p>
              <strong>{logicalTariffLabel}</strong>: the last day is <strong>{finalActiveDateLabel}</strong>.
            </p>{' '}
            {firstUpcomingStart && (
              <>
                <p>
                  Upcoming prices from {formatLongDisplayDate(firstUpcomingStart)} will be dropped. You can't undo this.
                </p>{' '}
              </>
            )}
            <p>
              Recorded charging sessions keep their prices, and you can still enter or edit sessions up to the last day.
              After that day, the tariff can't be edited. To use it again, create a new tariff from it under Retired tariffs.
            </p>
          </div>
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
            Keep tariff
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isPending}
            className="min-h-[44px] rounded-xl bg-red-600 px-4 py-2 font-bold text-white hover:bg-red-700"
          >
            {isPending ? 'Retiring tariff…' : 'Retire tariff'}
          </button>
        </div>
      </Slab>
    </ModalDialog>
  );
}
