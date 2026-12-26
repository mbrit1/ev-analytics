import { useLayoutEffect, useRef } from 'react';
import { ModalDialog, Slab, type ModalDialogProps } from '../../../shared/ui';
import type {
  ProviderConflictBlockReason,
  ProviderConflictRecoverySummary,
} from '../model/providerConflictRecovery';

type ProviderConflictRecoveryDialogSummary = Pick<
  ProviderConflictRecoverySummary,
  'chargingPlanCount' | 'selectionCount' | 'sessionCount' | 'outboxCount'
>;

type ProviderConflictRecoveryDialogState =
  | { kind: 'loading' }
  | {
    kind: 'ready';
    stagedProviderName: ProviderConflictRecoverySummary['stagedProviderName'];
    canonicalProviderName: ProviderConflictRecoverySummary['canonicalProviderName'];
    summary: ProviderConflictRecoveryDialogSummary;
  }
  | {
    kind: 'blocked';
    reason: ProviderConflictBlockReason;
    message: string;
  }
  | { kind: 'retryable-error'; message: string }
  | { kind: 'stale-review'; message: string }
  | { kind: 'success' };

interface ProviderConflictRecoveryDialogProps {
  state: ProviderConflictRecoveryDialogState;
  isPending: boolean;
  /** Names the element that gets focus after closing the review. */
  returnFocus: NonNullable<ModalDialogProps['returnFocus']>;
  onCancel: () => void;
  onConfirm: () => void;
  onAcknowledge: () => void;
}

/** Presents the reviewed provider-conflict recovery before any local mutation is requested. */
export function ProviderConflictRecoveryDialog({
  state,
  isPending,
  returnFocus,
  onCancel,
  onConfirm,
  onAcknowledge,
}: ProviderConflictRecoveryDialogProps) {
  // "Cancel", or "Done" after success. Only one of them is rendered at a time.
  const safeActionRef = useRef<HTMLButtonElement>(null);
  const hasShownInitialAction = useRef(false);

  useLayoutEffect(() => {
    if (hasShownInitialAction.current || isPending || state.kind === 'loading') return;
    hasShownInitialAction.current = true;
    const action = safeActionRef.current;
    // The opening read leaves focus on the panel. Later action failures keep that
    // panel focus so Shift+Tab can reach the retry action.
    if (action && action.closest('[role="dialog"]') === document.activeElement) action.focus();
  }, [isPending, state.kind]);

  const actionClassName = 'min-h-[44px] rounded-xl px-4 py-2 font-bold';
  const cancelAction = (
    <button
      ref={safeActionRef}
      type="button"
      onClick={onCancel}
      disabled={isPending}
      className={`${actionClassName} bg-secondary/10 text-primary`}
    >
      Cancel
    </button>
  );
  const retryAction = (label: 'Retry review' | 'Review again') => (
    <button
      type="button"
      onClick={onConfirm}
      disabled={isPending}
      className={`${actionClassName} bg-accent text-white`}
    >
      {label}
    </button>
  );

  let content: React.ReactNode;
  let actions: React.ReactNode;

  switch (state.kind) {
    case 'loading':
      content = (
        <>
          <p className="text-sm font-semibold text-primary">Reviewing provider conflict</p>
          <p className="text-sm text-secondary">No changes have been made while this safe review is in progress.</p>
        </>
      );
      actions = cancelAction;
      break;
    case 'ready':
      content = (
        <>
          <p className="text-sm text-secondary">
            Replace staged provider <strong>{state.stagedProviderName}</strong> with existing provider{' '}
            <strong>{state.canonicalProviderName}</strong>.
          </p>
          <ul className="space-y-1 text-sm text-secondary" aria-label="Affected data">
            <li>{state.summary.chargingPlanCount} charging plans</li>
            <li>{state.summary.selectionCount} {state.summary.selectionCount === 1 ? 'selection' : 'selections'}</li>
            <li>{state.summary.sessionCount} sessions</li>
            <li>{state.summary.outboxCount} pending mutations</li>
          </ul>
          <p className="text-sm text-secondary">Tariffs, sessions, and historical prices will be retained.</p>
        </>
      );
      actions = (
        <>
          {cancelAction}
          <button
            type="button"
            onClick={onConfirm}
            disabled={isPending}
            className={`${actionClassName} bg-accent text-white`}
          >
            {isPending ? 'Using existing provider' : 'Use existing provider'}
          </button>
        </>
      );
      break;
    case 'retryable-error':
      content = (
        <>
          <p role="alert" className="text-sm text-red-500">{state.message}</p>
          <p className="text-sm text-secondary">No changes have been made. Retry the review when your connection is available.</p>
        </>
      );
      actions = <>{cancelAction}{retryAction('Retry review')}</>;
      break;
    case 'blocked':
      content = (
        <>
          <p role="alert" className="text-sm text-red-500">{state.message}</p>
          <p className="text-sm text-secondary">
            {state.reason === 'tariff-ambiguity'
              ? 'Open Tariffs to repair dates or tariff identity before retrying.'
              : 'No changes have been made. ' + state.message}
          </p>
        </>
      );
      actions = cancelAction;
      break;
    case 'stale-review':
      content = <p role="alert" className="text-sm text-red-500">{state.message}</p>;
      actions = <>{cancelAction}{retryAction('Review again')}</>;
      break;
    case 'success':
      content = <p role="status" className="text-sm text-secondary">Provider conflict resolved</p>;
      actions = (
        <button
          ref={safeActionRef}
          type="button"
          onClick={onAcknowledge}
          disabled={isPending}
          className={`${actionClassName} bg-accent text-white`}
        >
          Done
        </button>
      );
      break;
  }

  return (
    <ModalDialog
      headingId="provider-conflict-recovery-heading"
      descriptionId="provider-conflict-recovery-description"
      initialFocusRef={safeActionRef}
      // Success stays until it is acknowledged, so that the result is not missed.
      onDismiss={isPending || state.kind === 'success' ? undefined : onCancel}
      returnFocus={returnFocus}
      panelClassName="max-w-lg"
    >
      <Slab className="w-full space-y-4 p-6">
        <h2 id="provider-conflict-recovery-heading" className="text-xl font-semibold text-primary">
          Resolve provider conflict
        </h2>
        <div id="provider-conflict-recovery-description" className="space-y-3">
          {content}
        </div>
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          {actions}
        </div>
      </Slab>
    </ModalDialog>
  );
}
