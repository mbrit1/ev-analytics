import React from 'react';
import { useSessions } from '../hooks/useSessions';
import { groupSessionsByMonth } from '../model/types';
import { formatCurrency, formatCentsToDecimal, formatKwh } from '../../../shared/lib';
import { Calendar, Zap, Info, CircleAlert } from 'lucide-react';
import { Slab } from '../../../shared/ui';
import { type ChargingSession } from '../../../infra/db';
import { type HydrationTableState } from '../../offline-sync';

const sessionDateFormatter = new Intl.DateTimeFormat('de-DE', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const sessionTimeFormatter = new Intl.DateTimeFormat('de-DE', {
  hour: '2-digit',
  minute: '2-digit',
});

interface SessionCardRestorationRequest {
  /** Unique key for one restoration attempt; defaults to the target session id. */
  requestKey?: string | number;
  /** Session card to reveal after the live query re-renders. */
  sessionId: string;
  type: 'session';
}

interface ScrollPositionRestorationRequest {
  /** Unique key for one restoration attempt; defaults to the saved scroll position. */
  requestKey?: string | number;
  /** Window scroll offset captured before the form opened. */
  scrollY: number;
  /** Optional session card to focus after restoring the previous position. */
  focusSessionId?: string | null;
  type: 'position';
}

type ChargingHistoryRestorationRequest =
  | SessionCardRestorationRequest
  | ScrollPositionRestorationRequest;

interface ChargingHistoryProps {
  /** Opens the selected persisted session for editing. */
  onSelectSession?: (session: ChargingSession) => void;
  /** One-shot request to restore history context after form close/save. */
  restorationRequest?: ChargingHistoryRestorationRequest;
  /** Clears the parent request once the requested restoration has completed. */
  onRestorationComplete?: () => void;
  /** Current remote hydration status for the session cache. */
  hydrationState?: HydrationTableState;
  /** Starts a new remote hydration attempt after a session-loading failure. */
  onRetryHydration?: () => void;
}

function buildSessionEditLabel(
  session: ChargingSession,
  sessionDate: string,
  sessionTime: string | undefined,
  sessionCost: string,
): string {
  const providerName = session.provider_name_snapshot || 'Unknown provider';
  const chargingContext = session.session_mode === 'ad_hoc'
    ? 'Ad-Hoc'
    : (session.price_snapshot?.label ?? session.charging_plan_name_snapshot ?? 'Charging Plan');
  const energy = formatKwh(session.kwh_billed);

  const dateDescription = sessionTime == null
    ? `on ${sessionDate}`
    : `on ${sessionDate} at ${sessionTime}`;

  return `Edit session ${providerName} ${dateDescription}, ${chargingContext} ${session.charging_type}, cost ${sessionCost}, energy ${energy} kWh`;
}

/**
 * Displays locally saved charging sessions with their calculated cost and sync state.
 *
 * The history view reads from IndexedDB through {@link useSessions}, so newly
 * saved sessions appear immediately while the pending badge reflects whether an
 * outbox entry still needs remote sync.
 */
export const ChargingHistory: React.FC<ChargingHistoryProps> = ({
  onSelectSession,
  restorationRequest,
  onRestorationComplete,
  hydrationState = { status: 'ready' },
  onRetryHydration,
}) => {
  const { sessions, isLoading, error, retry } = useSessions();
  const sessionCardRefs = React.useRef(new Map<string, HTMLElement>());
  const resultHeadingRef = React.useRef<HTMLHeadingElement>(null);
  const retryButtonRef = React.useRef<HTMLButtonElement>(null);
  const loadingStatusRef = React.useRef<HTMLDivElement>(null);
  const followRetryFocus = React.useRef(false);
  const activeImplicitRestorationKeyRef = React.useRef<string | null>(null);
  const completedExplicitRestorationKeysRef = React.useRef(new Set<string>());
  const monthGroups = groupSessionsByMonth(sessions);

  const implicitRestorationKey = restorationRequest == null
    ? null
    : String(
      restorationRequest.type === 'session'
        ? restorationRequest.sessionId
        : `position:${restorationRequest.scrollY}:${restorationRequest.focusSessionId ?? ''}`
    );
  const explicitRestorationKey = restorationRequest?.requestKey == null
    ? null
    : String(restorationRequest.requestKey);

  const hasPendingRestoration = React.useCallback(() => (
    explicitRestorationKey != null
      ? !completedExplicitRestorationKeysRef.current.has(explicitRestorationKey)
      : implicitRestorationKey != null && activeImplicitRestorationKeyRef.current !== implicitRestorationKey
  ), [explicitRestorationKey, implicitRestorationKey]);

  const completeRestoration = React.useCallback(() => {
    if (explicitRestorationKey != null) {
      completedExplicitRestorationKeysRef.current.add(explicitRestorationKey);
    } else {
      activeImplicitRestorationKeyRef.current = implicitRestorationKey;
    }
    onRestorationComplete?.();
  }, [explicitRestorationKey, implicitRestorationKey, onRestorationComplete]);

  React.useLayoutEffect(() => {
    if (!followRetryFocus.current) return;
    const status = loadingStatusRef.current;
    if (status != null) {
      if (document.activeElement !== status) {
        status.focus({ preventScroll: true });
        status.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
      return;
    }

    followRetryFocus.current = false;
    // Let the form restore its own card without first focusing the newest one.
    const requestedId = restorationRequest?.type === 'session'
      ? restorationRequest.sessionId
      : restorationRequest?.focusSessionId;
    if (requestedId != null && hasPendingRestoration() && sessionCardRefs.current.has(requestedId)) return;

    const firstSessionId = monthGroups[0]?.sessions[0]?.id;
    const target = retryButtonRef.current ?? resultHeadingRef.current
      ?? (firstSessionId != null ? sessionCardRefs.current.get(firstSessionId) : null);
    if (target == null) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center', behavior: 'auto' });
  });

  React.useEffect(() => {
    if (restorationRequest == null) {
      activeImplicitRestorationKeyRef.current = null;
      return;
    }

    if (isLoading || !hasPendingRestoration()) {
      return;
    }

    if (restorationRequest.type === 'position') {
      const focusTarget = restorationRequest.focusSessionId == null
        ? null
        : sessionCardRefs.current.get(restorationRequest.focusSessionId);

      if (restorationRequest.focusSessionId != null && focusTarget == null) {
        return;
      }

      window.scrollTo({ top: restorationRequest.scrollY, behavior: 'auto' });

      if (focusTarget != null && typeof focusTarget.focus === 'function') {
        focusTarget.focus({ preventScroll: true });
      }

      completeRestoration();
      return;
    }

    if (sessions.length === 0) {
      return;
    }

    const sessionCard = sessionCardRefs.current.get(restorationRequest.sessionId);
    if (sessionCard == null) {
      return;
    }

    sessionCard.scrollIntoView({
      behavior: 'auto',
      block: 'center',
    });

    if (typeof sessionCard.focus === 'function') {
      sessionCard.focus({ preventScroll: true });
    }

    completeRestoration();
  }, [completeRestoration, hasPendingRestoration, isLoading, restorationRequest, sessions]);

  const needsRecovery = hydrationState.status === 'failed'
    && hydrationState.failureKind === 'missing_local_session';
  const recoveryTitle = 'A session needs recovery';
  const recoveryMessage = 'The receipt is missing from this device. Its pending changes are still in the sync queue.';

  if (error != null && !needsRecovery) {
    return (
      <Slab role="alert" padding="none" className="wrap-anywhere px-[min(1.5rem,8%)] py-4 text-center">
        <h2 className="text-base font-bold text-(--feedback-error-foreground)">
          Charging history couldn’t be loaded.
        </h2>
        <button
          ref={retryButtonRef}
          type="button"
          onClick={(event) => {
            followRetryFocus.current = document.activeElement === event.currentTarget;
            retry();
          }}
          onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest' })}
          className="mt-3 min-h-[44px] max-w-full rounded-xl border border-slab-border px-4 py-2 text-sm font-semibold text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent max-md:scroll-mb-[var(--mobile-content-clearance-dock-only)]"
        >
          Try again
        </button>
      </Slab>
    );
  }

  if (isLoading || (sessions.length === 0 && (hydrationState.status === 'idle' || hydrationState.status === 'loading'))) {
    return (
      <div
        ref={loadingStatusRef}
        tabIndex={-1}
        onBlur={(event) => {
          // A new focus choice supersedes the pending form's focus and scroll.
          if (!followRetryFocus.current || event.relatedTarget == null) return;
          followRetryFocus.current = false;
          if (hasPendingRestoration()) completeRestoration();
        }}
        role="status"
        aria-live="polite"
        className="flex items-center justify-center px-[min(3rem,14%)] py-12 focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span className="sr-only">Loading charging sessions</span>
        <div className="animate-pulse motion-reduce:animate-none flex w-full max-w-32 flex-col items-center gap-4">
          <div aria-hidden="true" className="w-12 h-12 bg-slate-200 rounded-full"></div>
          <div aria-hidden="true" className="h-4 w-full bg-slate-200 rounded"></div>
        </div>
      </div>
    );
  }

  if (sessions.length === 0 && hydrationState.status === 'failed') {
    return (
      <Slab role="alert" padding="none" className="break-words px-[min(3rem,14%)] py-12 text-center">
        <CircleAlert className="mx-auto mb-4 h-12 w-12 text-red-500" />
        <h2 ref={resultHeadingRef} tabIndex={-1} className="mb-2 text-xl font-bold text-primary">
          {needsRecovery ? recoveryTitle : 'Sessions couldn’t be loaded'}
        </h2>
        <p className="mx-auto max-w-xl text-slab-secondary">
          {needsRecovery ? recoveryMessage
            : 'Your charging history is currently unavailable. Your saved data has not been changed. Try again, or check back later if the problem continues.'}
        </p>
        {onRetryHydration != null && (
          <button
            type="button"
            onClick={onRetryHydration}
            className="mt-6 min-h-[44px] rounded-xl bg-accent px-5 py-2.5 font-semibold text-white transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
          >
            Try again
          </button>
        )}
      </Slab>
    );
  }

  if (sessions.length === 0 && hydrationState.status === 'ready') {
    return (
      <Slab padding="none" className="break-words px-[min(3rem,14%)] py-12 text-center">
        <Info className="w-12 h-12 text-secondary/30 mx-auto mb-4" />
        <h2 ref={resultHeadingRef} tabIndex={-1} className="text-xl font-bold text-primary mb-2">No Sessions Yet</h2>
        <p className="text-slab-secondary">Your charging history will appear here once you log your first session.</p>
      </Slab>
    );
  }

  return (
    <div className="space-y-6">
      {hydrationState.status === 'failed' && (
        <Slab padding="none" className="break-words px-[min(1.5rem,8%)] py-6">
          <div className="flex items-start gap-3">
            <CircleAlert className="mt-0.5 h-5 w-5 shrink-0 text-red-500" />
            <div className="min-w-0 flex-1">
              <div role="status" aria-live="polite">
                <h2 className="text-base font-bold text-primary">
                  {needsRecovery ? recoveryTitle : 'Sessions couldn’t be refreshed'}
                </h2>
                <p className="mt-1 text-sm text-slab-secondary">
                  {needsRecovery ? recoveryMessage
                    : 'Showing sessions saved on this device. Recent changes from another device may not be available.'}
                </p>
              </div>
              {onRetryHydration != null && (
                <button
                  type="button"
                  onClick={onRetryHydration}
                  className="mt-3 min-h-[44px] rounded-xl border border-slab-border px-4 py-2 text-sm font-semibold text-primary transition-colors hover:bg-secondary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  Try again
                </button>
              )}
            </div>
          </div>
        </Slab>
      )}
      {monthGroups.map((group) => (
        <section key={group.monthKey} className="space-y-4">
          <header className="border-t border-slab-border/70 px-2 pt-4 first:border-t-0 first:pt-0">
            <div className="flex flex-col gap-0.2">
              <h2 className="text-sm font-semibold text-primary">
                {group.label}
              </h2>
              <p className="break-words text-sm text-slab-secondary tabular-nums">
                {formatKwh(group.totalKwh)} kWh · {formatCurrency(group.totalCostCents)}
              </p>
            </div>
          </header>

          <div className="space-y-4">
            {group.sessions.map((session) => {
              const sessionTimestamp = new Date(session.session_timestamp);
              const hasValidTimestamp = !Number.isNaN(sessionTimestamp.getTime());
              const sessionDate = hasValidTimestamp
                ? sessionDateFormatter.format(sessionTimestamp)
                : 'Date unavailable';
              const sessionTime = hasValidTimestamp
                ? sessionTimeFormatter.format(sessionTimestamp)
                : undefined;
              const sessionCost = formatCurrency(session.total_cost);
              const sessionEditLabel = onSelectSession == null
                ? undefined
                : buildSessionEditLabel(
                  session,
                  sessionDate,
                  sessionTime,
                  sessionCost,
                );
              // Let oversized prices break at thousands separators or before the currency.
              const priceParts = sessionCost.split(/(?<=\.|\u00a0)/u);
              const cardContent = (
                <div className="flex flex-wrap items-center gap-4">
                  <div className="min-w-0 flex-[1_1_7rem] space-y-1.5 break-words">
                    <div className="flex items-center text-[10px] font-bold uppercase tracking-widest text-slab-secondary tabular-nums">
                      <Calendar className="w-3 h-3 mr-1.5 shrink-0" />
                      {sessionDate}
                    </div>
                    <p className="break-words text-lg font-bold leading-tight text-primary">
                      {session.provider_name_snapshot || 'Unknown Provider'}
                    </p>
                    <div className="flex flex-wrap items-center gap-3">
                      <p className="min-w-0 text-sm text-slab-secondary font-medium">
                        {(session.session_mode === 'ad_hoc'
                          ? 'Ad-Hoc'
                          : (session.price_snapshot?.label
                            ?? session.charging_plan_name_snapshot
                            ?? 'Charging Plan'))} • {session.charging_type}
                      </p>
                      {session.session_mode === 'ad_hoc' && (() => {
                        const cpoName = session.ad_hoc_pricing?.cpoName?.trim();
                        const providerName = (session.provider_name_snapshot || '').trim().toLowerCase();
                        const shouldShowCpoName = cpoName != null && cpoName.toLowerCase() !== providerName;
                        if (!shouldShowCpoName) {
                          return null;
                        }

                        return (
                          <p className="min-w-0 text-xs text-slab-secondary font-medium">
                            Operated by {cpoName}
                          </p>
                        );
                      })()}
                      {(session.start_soc_percentage != null || session.end_soc_percentage != null) && (
                        <p className="min-w-0 text-xs text-slab-secondary font-medium tabular-nums">
                          SoC {session.start_soc_percentage != null ? `${session.start_soc_percentage}%` : '—'} → {session.end_soc_percentage != null ? `${session.end_soc_percentage}%` : '—'}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="ml-auto min-w-0 max-w-full break-words text-right">
                    <p className="text-4xl font-semibold text-primary tabular-nums tracking-tight">
                      {priceParts.map((part, index) => (
                        <React.Fragment key={index}>
                          {index > 0 && <wbr />}
                          {part}
                        </React.Fragment>
                      ))}
                    </p>
                    <div className="flex flex-wrap items-center justify-end text-lg font-medium text-slab-secondary tabular-nums mt-1">
                      <Zap className="w-4 h-4 mr-1 shrink-0 text-accent" />
                      <span className="min-w-0">
                        {formatCentsToDecimal(Math.round(session.kwh_billed * 100)).replace(',00', '')}
                      </span>{' '}
                      <span className="text-sm ml-1">kWh</span>
                    </div>
                  </div>
                </div>
              );

              return (
                <Slab
                  key={session.id}
                  padding="none"
                >
                  {onSelectSession ? (
                    <button
                      type="button"
                      onClick={() => onSelectSession(session)}
                      aria-label={sessionEditLabel}
                      id={`charging-session-${session.id}`}
                      data-session-id={session.id}
                      ref={(element) => {
                        if (element == null) {
                          sessionCardRefs.current.delete(session.id);
                          return;
                        }

                        sessionCardRefs.current.set(session.id, element);
                      }}
                      className="group w-full min-h-[44px] cursor-pointer rounded-[inherit] px-[min(1.5rem,8%)] py-6 text-left transition-colors motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:hover:bg-secondary/5 active:bg-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
                    >
                      {cardContent}
                    </button>
                  ) : (
                    <div
                      id={`charging-session-${session.id}`}
                      data-session-id={session.id}
                      ref={(element) => {
                        if (element == null) {
                          sessionCardRefs.current.delete(session.id);
                          return;
                        }

                        sessionCardRefs.current.set(session.id, element);
                      }}
                      className="px-[min(1.5rem,8%)] py-6"
                      tabIndex={-1}
                    >
                      {cardContent}
                    </div>
                  )}
                </Slab>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
};
