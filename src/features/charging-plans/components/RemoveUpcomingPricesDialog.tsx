import { useRef, useState } from 'react';
import { formatCurrency } from '../../../shared/lib';
import { ModalDialog, Slab } from '../../../shared/ui';
import { formatLongDisplayDate, listComparedPrices } from '../model/logicalTariffs';
import { describeFeeConflict, describeUpcomingRemoval, type UpcomingRemoval } from '../model/upcomingRemoval';
import { LabeledValues } from './LabeledValues';

/** Props for {@link RemoveUpcomingPricesDialog}. */
export interface RemoveUpcomingPricesDialogProps {
  removal: UpcomingRemoval;
  /** The current UTC day. */
  today: Date;
  isPending: boolean;
  /** Removes the prices. A rejection is shown in the dialog. */
  onConfirm: () => Promise<void>;
  onKeep: () => void;
}

const BUTTON_CLASS = 'min-h-[44px] rounded-xl px-4 py-2 font-bold disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/**
 * States what removing upcoming prices leads to before it happens. A monthly fee
 * conflict is explained instead. The consumer places focus after closing.
 */
export function RemoveUpcomingPricesDialog({
  removal,
  today,
  isPending,
  onConfirm,
  onKeep,
}: RemoveUpcomingPricesDialogProps): React.ReactElement {
  const keepRef = useRef<HTMLButtonElement>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const { removed, continued, feeConflict } = removal;

  const handleConfirm = async () => {
    setErrorMessage(null);

    try {
      await onConfirm();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Unable to remove the prices. Please try again.');
    }
  };

  return (
    <ModalDialog
      headingId="remove-upcoming-heading"
      descriptionId="remove-upcoming-description"
      initialFocusRef={keepRef}
      onDismiss={isPending ? undefined : onKeep}
      // The editor places focus itself, so that another dialog taking over keeps it.
      returnFocus={() => null}
      panelClassName="max-w-md wrap-anywhere focus:outline-none"
    >
      <Slab className="w-full space-y-5 p-6">
        <div className="space-y-2">
          <h2 id="remove-upcoming-heading" className="text-xl font-semibold text-primary">
            {feeConflict ? 'These prices can’t be removed' : 'Remove upcoming prices?'}
          </h2>
          <div id="remove-upcoming-description" className="space-y-2 text-sm text-primary">
            {feeConflict ? (
              <p>{describeFeeConflict(feeConflict)}</p>
            ) : (
              <>
                <p>The prices from {formatLongDisplayDate(removed.valid_from)} will be removed.</p>{' '}
                <p className="font-semibold">{describeUpcomingRemoval(removal, today)}</p>
              </>
            )}
          </div>
        </div>
        {continued && !feeConflict && (
          <LabeledValues
            rows={listComparedPrices(continued, removed).map(({ label, currentCents }) => (
              [label, currentCents == null ? 'Unavailable' : formatCurrency(currentCents)]
            ))}
          />
        )}
        {errorMessage && (
          <p role="alert" className="text-sm font-medium text-(--feedback-error-foreground)">{errorMessage}</p>
        )}
        <div className="flex flex-col gap-3">
          <button
            ref={keepRef}
            type="button"
            onClick={onKeep}
            disabled={isPending}
            className={`${BUTTON_CLASS} bg-secondary/10 text-primary`}
          >
            {feeConflict ? 'Keep editing' : 'Keep prices'}
          </button>
          {!feeConflict && (
            <button
              type="button"
              onClick={handleConfirm}
              disabled={isPending}
              className={`${BUTTON_CLASS} border border-slab-border text-(--feedback-error-foreground)`}
            >
              {isPending ? 'Removing prices…' : 'Remove prices'}
            </button>
          )}
        </div>
      </Slab>
    </ModalDialog>
  );
}
