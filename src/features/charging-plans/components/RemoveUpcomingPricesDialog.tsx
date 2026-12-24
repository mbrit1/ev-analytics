import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { formatCurrency } from '../../../shared/lib';
import { Slab } from '../../../shared/ui';
import { isolateDialogBackground } from '../../../shared/ui/isolateDialogBackground';
import { formatLongDisplayDate, listComparedPrices } from '../model/logicalTariffs';
import { quoteTariffName } from '../model/tariffChangeRefusal';
import { describeUpcomingRemoval, type UpcomingRemoval } from '../model/upcomingRemoval';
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
  const dialogRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [portalElement] = useState(() => document.createElement('div'));
  const { removed, continued, feeConflict } = removal;

  useEffect(() => {
    document.body.appendChild(portalElement);
    const restoreBackground = isolateDialogBackground(portalElement);
    keepRef.current?.focus();

    return () => {
      restoreBackground();
      portalElement.remove();
    };
  }, [portalElement]);

  useEffect(() => {
    // Disabled buttons lose focus, which must not leave the dialog.
    if (isPending) dialogRef.current?.focus();
  }, [isPending]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isPending) {
        onKeep();
      } else if (event.key === 'Tab') {
        // The background is inert, so focus only moves between the actions.
        event.preventDefault();
        if (isPending) return;
        (document.activeElement === keepRef.current ? removeRef.current ?? keepRef.current : keepRef.current)?.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isPending, onKeep]);

  const handleConfirm = async () => {
    setErrorMessage(null);

    try {
      await onConfirm();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Unable to remove the prices. Please try again.');
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="presentation">
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="remove-upcoming-heading"
        aria-describedby="remove-upcoming-description"
        className="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto wrap-anywhere focus:outline-none"
      >
        <Slab className="w-full space-y-5 p-6">
          <div className="space-y-2">
            <h2 id="remove-upcoming-heading" className="text-xl font-semibold text-primary">
              {feeConflict ? 'These prices can’t be removed' : 'Remove upcoming prices?'}
            </h2>
            <div id="remove-upcoming-description" className="space-y-2 text-sm text-primary">
              {feeConflict ? (
                <p>
                  The earlier prices would continue, and their monthly fee would overlap with that
                  of {quoteTariffName(feeConflict.name, 'another tariff')}, which starts
                  on {formatLongDisplayDate(feeConflict.valid_from)}. Edit these upcoming prices, or change that tariff first.
                </p>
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
                ref={removeRef}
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
      </div>
    </div>,
    portalElement,
  );
}
