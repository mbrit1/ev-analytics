import { useRef } from 'react';
import { ModalDialog, Slab } from '../../../shared/ui';

/** Props for {@link DiscardChangesDialog}. */
export interface DiscardChangesDialogProps {
  /** The prices with unsaved changes, such as `current prices`. */
  pricesLabel: string;
  onKeepEditing: () => void;
  onDiscard: () => void;
}

/** Asks before switching to other prices drops what the user entered. The consumer places focus after closing. */
export function DiscardChangesDialog({
  pricesLabel,
  onKeepEditing,
  onDiscard,
}: DiscardChangesDialogProps): React.ReactElement {
  const keepRef = useRef<HTMLButtonElement>(null);

  return (
    <ModalDialog
      headingId="discard-changes-heading"
      descriptionId="discard-changes-description"
      initialFocusRef={keepRef}
      onDismiss={onKeepEditing}
      // The editor places focus itself, so that another dialog taking over keeps it.
      returnFocus={() => null}
      panelClassName="max-w-md"
    >
      <Slab className="w-full space-y-5 p-6">
        <div className="space-y-2">
          <h2 id="discard-changes-heading" className="text-xl font-semibold text-primary">Discard changes?</h2>
          <p id="discard-changes-description" className="text-sm text-primary">
            Your changes to the {pricesLabel} haven’t been saved.
          </p>
        </div>
        <div className="flex flex-col gap-3">
          <button
            ref={keepRef}
            type="button"
            onClick={onKeepEditing}
            className="min-h-[44px] rounded-xl bg-secondary/10 px-4 py-2 font-bold text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Keep editing
          </button>
          <button
            type="button"
            onClick={onDiscard}
            className="min-h-[44px] rounded-xl border border-slab-border px-4 py-2 font-bold text-[var(--feedback-error-foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Discard changes
          </button>
        </div>
      </Slab>
    </ModalDialog>
  );
}
