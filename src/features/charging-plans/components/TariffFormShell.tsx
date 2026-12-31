import { useEffect, useRef, type FormEventHandler, type ReactNode } from 'react';
import { Save, X } from 'lucide-react';
import { Slab } from '../../../shared/ui';
import { SIGN_OUT_STOPPED_NOTE } from './signOutStoppedNote';

/** Shared visual and interaction shell for tariff mutation forms. */
export interface TariffFormShellProps {
  title: string;
  description: ReactNode;
  onCancel: () => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
  isSubmitting: boolean;
  submitLabel: string;
  submitDisabled?: boolean;
  submitError?: string;
  /** Whether the failed save also stopped a sign-out that was waiting for it. */
  stoppedSignOut?: boolean;
  /** Links to other forms of the same tariff, placed between the title and the form. */
  navigation?: ReactNode;
  /** An exceptional action, kept apart from the form and its buttons. */
  footer?: ReactNode;
  children: ReactNode;
}

/** Renders consistent tariff form framing, errors, and submit actions. */
export function TariffFormShell({
  title,
  description,
  onCancel,
  onSubmit,
  isSubmitting,
  submitLabel,
  submitDisabled = false,
  submitError,
  stoppedSignOut = false,
  navigation,
  footer,
  children,
}: TariffFormShellProps): React.ReactElement {
  const noteRef = useRef<HTMLParagraphElement>(null);

  // The driver is usually at the save button, far below the messages. Without
  // scrolling, the sign-out dialog would seem to close for no reason.
  useEffect(() => {
    if (stoppedSignOut) noteRef.current?.scrollIntoView?.({ block: 'center' });
  }, [stoppedSignOut]);

  return (
    // The padding follows the text size only while the narrow screen has room for it.
    <Slab padding="none" className="p-[min(2rem,8.5vw)]">
      <div className="flex items-center justify-between mb-8">
        <div className="flex min-w-0 flex-col wrap-break-word">
          <h2 className="text-2xl font-bold text-primary">{title}</h2>
          <p className="text-sm text-slab-secondary mt-1">{description}</p>
        </div>
        <button type="button" onClick={onCancel} aria-label="Cancel" className="shrink-0 p-2 text-slab-secondary hover:text-primary rounded-full hover:bg-secondary/10 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center">
          <X className="w-6 h-6" />
        </button>
      </div>
      {navigation}
      <form onSubmit={onSubmit} className="space-y-8" noValidate>
        {submitError && (
          <p role="alert" className="text-sm text-red-500 font-medium">{submitError}</p>
        )}
        {stoppedSignOut && (
          <p ref={noteRef} role="alert" className="text-sm font-medium text-primary">{SIGN_OUT_STOPPED_NOTE}</p>
        )}
        {children}
        <div className="pt-6 flex flex-col sm:flex-row gap-4">
          <button
            type="submit"
            disabled={submitDisabled || isSubmitting}
            className="flex-1 flex items-center justify-center py-4 px-6 bg-accent text-white font-bold rounded-xl hover:opacity-90 transition-all disabled:opacity-50 min-h-[56px] shadow-lg shadow-accent/20"
          >
            <Save className="w-5 h-5 mr-2" />
            {submitLabel}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 py-4 px-6 bg-secondary/10 text-primary font-bold rounded-xl hover:bg-secondary/20 transition-all min-h-[56px]"
          >
            Cancel
          </button>
        </div>
      </form>
      {footer && <div className="mt-8 border-t border-slab-border pt-8">{footer}</div>}
    </Slab>
  );
}
