import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { Slab } from '../../../shared/ui';
import { isolateDialogBackground } from '../../../shared/ui/isolateDialogBackground';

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
  const discardRef = useRef<HTMLButtonElement>(null);
  const [portalElement] = useState(() => document.createElement('div'));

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
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onKeepEditing();
      } else if (event.key === 'Tab') {
        // The background is inert, so focus only moves between the two actions.
        event.preventDefault();
        (document.activeElement === keepRef.current ? discardRef : keepRef).current?.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onKeepEditing]);

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="discard-changes-heading"
        aria-describedby="discard-changes-description"
        className="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto"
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
              ref={discardRef}
              type="button"
              onClick={onDiscard}
              className="min-h-[44px] rounded-xl border border-slab-border px-4 py-2 font-bold text-[var(--feedback-error-foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              Discard changes
            </button>
          </div>
        </Slab>
      </div>
    </div>,
    portalElement,
  );
}
