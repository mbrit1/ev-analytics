import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Info } from 'lucide-react';
import { formatCurrency } from '../../../shared/lib';
import { EntitySlab, PageActionSlab, Slab } from '../../../shared/ui';
import { useAuth } from '../../auth';
import type { HydrationTableState } from '../../offline-sync';
import type { ChargingPlan, Provider } from '../../../infra/db';
import { useChargingPlans } from '../hooks/useChargingPlans';
import { useUtcToday } from '../hooks/useUtcToday';
import { useProviders } from '../hooks/useProviders';
import {
  formatLongDisplayDate,
  getLogicalTariffKey,
  parseUtcDateInput,
  type LogicalTariff,
  type TariffPriceComparisonRow,
} from '../model/logicalTariffs';
import { PaidTariffOverlapError } from '../model/chargingPlanInvariants';
import { AddPaidTariffOverlapError, hasPricePeriod } from '../model/paidTariffSwitch';
import type { OpenedTariff, TariffChange } from '../model/tariffChanges';
import { resolveOpenedPrices, type TariffEditTarget } from '../model/tariffEditTarget';
import { DeleteLogicalTariffDialog } from './DeleteLogicalTariffDialog';
import { TariffForm, type TariffFormSubmit } from './TariffForm';
import { TariffVersionActionMenu } from './TariffVersionActionMenu';
import { TariffVersionEditor, type TariffPricesChange } from './TariffVersionEditor';
import { TemporaryPromotionForm } from './TemporaryPromotionForm';
import { PaidTariffSwitchDialog } from './PaidTariffSwitchDialog';
import { RetireLogicalTariffDialog } from './RetireLogicalTariffDialog';
import { SignOutStoppedNote } from './SignOutStoppedNote';
import { snapshotTariffVersions, type TariffVersionSnapshot } from '../model/tariffTimelineRules';
import { quoteTariffName, TariffChangeRefusedError } from '../model/tariffChangeRefusal';

/** Form displayed in place of the tariff list. */
export type TariffFormState =
  | { mode: 'closed' }
  | { mode: 'create' }
  | { mode: 'edit'; logicalTariffKey: string; target: TariffEditTarget };

/** List position and optional focus destination after returning from a form. */
export type TariffRestoreRequest = {
  scrollY: number;
  focusTariffKey?: string | null;
  /** Scrolls the focused tariff into view, because saving can move its card. */
  revealFocus?: boolean;
  focusAction?: 'add-tariff';
};

/** Keeps sign-out waiting while one tariff save runs. */
export interface SignOutHold {
  /**
   * Drops a waiting sign-out and closes its dialog, because the driver must act on the save first.
   * Returns whether there was one.
   */
  stopSignOut: () => boolean;
  /** Lets sign-out go on, because the save has ended. */
  release: () => void;
}

type TariffSurface =
  | { kind: 'none' }
  | { kind: 'promotion'; key: string; openedVersions: readonly TariffVersionSnapshot[] }
  | { kind: 'delete'; key: string; openedVersions: readonly TariffVersionSnapshot[] }
  | { kind: 'retire'; key: string };

interface PendingPaidTariffSwitch {
  candidate: ChargingPlan;
  incumbent: ChargingPlan;
  openedVersions: readonly TariffVersionSnapshot[];
  providerName: string;
  stoppedSignOut: boolean;
}

interface RetiredTariffCloneDraft {
  initialValues: Partial<ChargingPlan>;
  restoreFocusKey: string;
}

interface PendingTariffRetirement {
  providerId: string;
  name: string;
  logicalTariffKey: string;
  logicalTariffLabel: string;
  retirementDate: Date;
  firstUpcomingStart: Date | null;
  openedVersions: readonly TariffVersionSnapshot[];
}

/**
 * Tariffs screen backed by the charging-plan domain.
 */
interface TariffListProps {
  tariffFormState: TariffFormState;
  restorationRequest?: TariffRestoreRequest;
  onCreateTariff: () => void;
  getTariffEditHref: (logicalTariffKey: string, target?: TariffEditTarget) => string;
  onEditTariff: (logicalTariffKey: string, event: React.MouseEvent<HTMLAnchorElement>) => void;
  /** Shows other prices of the tariff that is being edited. */
  onSwitchTariffPrices: (logicalTariffKey: string, target: TariffEditTarget) => void;
  tariffLocationHydration: {
    providers: HydrationTableState;
    chargingPlans: HydrationTableState;
    onRetry: () => void;
  };
  onCloseForm: (intent?: 'create-cancel') => void;
  /** Receives the saved tariff, or null when it was deleted and has no card to return to. */
  onSaveComplete: (logicalTariffKey: string | null) => void;
  onRestorationComplete: () => void;
  recoveryExclusion?: boolean;
  onModalStateChange?: (state: { isOpen: boolean; isPending: boolean }) => void;
  /** Called when a save starts. Until it ends, its change is not in the queue that sign-out checks. */
  holdSignOut?: () => SignOutHold;
}

interface CurrentPricingRowsProps {
  plan: ChargingPlan | null;
}

function shouldRenderAmount(amount: number | undefined): amount is number {
  return amount != null;
}

function shouldRenderFeeAmount(amount: number | undefined): amount is number {
  return amount != null && amount > 0;
}

function TariffPriceRow({ label, cents }: { label: string; cents: number }) {
  return (
    <div className="flex w-full flex-wrap items-baseline gap-x-3 gap-y-1">
      <span className="max-w-full [overflow-wrap:anywhere]">{label}</span>
      <span className="ml-auto min-w-[min(6ch,100%)] max-w-full text-right tabular-nums font-medium [overflow-wrap:anywhere]">
        {formatCurrency(cents)}
      </span>
    </div>
  );
}

interface PriceComparisonTableProps {
  currentLabel: string;
  upcomingLabel: string;
  rows: TariffPriceComparisonRow[];
}

/**
 * Compares the prices on show with those that follow. In a narrow list or with
 * enlarged text, each label moves above its two amounts.
 */
function PriceComparisonTable({ currentLabel, upcomingLabel, rows }: PriceComparisonTableProps) {
  const rowClass = '@max-[20rem]/tariffs:grid @max-[20rem]/tariffs:grid-cols-[1fr_1fr] @max-[20rem]/tariffs:gap-x-3 @max-[20rem]/tariffs:py-1.5';
  const cellClass = 'w-24 [overflow-wrap:break-word] py-1 pl-3 text-right align-baseline @max-[20rem]/tariffs:w-auto @max-[20rem]/tariffs:pl-0 @max-[20rem]/tariffs:text-left';

  return (
    <table className="w-full border-collapse text-sm @max-[20rem]/tariffs:block">
      <thead className="@max-[20rem]/tariffs:block">
        <tr className={rowClass}>
          <th scope="col" className="p-0 @max-[20rem]/tariffs:absolute"><span className="sr-only">Price</span></th>
          <th scope="col" className={`${cellClass} font-semibold`}>{currentLabel}</th>
          <th scope="col" className={`${cellClass} font-normal text-slab-secondary`}>{upcomingLabel}</th>
        </tr>
      </thead>
      <tbody className="@max-[20rem]/tariffs:block">
        {rows.map(({ label, currentCents, upcomingCents }) => (
          <tr key={label} className={rowClass}>
            <th scope="row" className="py-1 text-left align-baseline font-normal @max-[20rem]/tariffs:col-span-2 @max-[20rem]/tariffs:pb-0">{label}</th>
            {[currentCents, upcomingCents].map((cents, index) => {
              const isQuiet = cents == null || (index === 1 && cents === currentCents);

              return (
                <td key={index} className={`${cellClass} tabular-nums ${isQuiet ? 'text-slab-secondary' : 'font-medium'}`}>
                  {cents == null ? 'Unavailable' : formatCurrency(cents)}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CurrentPricingRows({ plan }: CurrentPricingRowsProps) {
  return (
    <div className="grid w-full grid-cols-1 gap-y-2 text-sm">
      {shouldRenderAmount(plan?.ac_price_per_kwh) && (
        <TariffPriceRow label="Domestic AC" cents={plan.ac_price_per_kwh} />
      )}
      {shouldRenderAmount(plan?.dc_price_per_kwh) && (
        <TariffPriceRow label="Domestic DC" cents={plan.dc_price_per_kwh} />
      )}
      {shouldRenderAmount(plan?.roaming_ac_price_per_kwh) && (
        <TariffPriceRow label="Roaming AC" cents={plan.roaming_ac_price_per_kwh} />
      )}
      {shouldRenderAmount(plan?.roaming_dc_price_per_kwh) && (
        <TariffPriceRow label="Roaming DC" cents={plan.roaming_dc_price_per_kwh} />
      )}
      {shouldRenderFeeAmount(plan?.monthly_base_fee) && (
        <TariffPriceRow label="Monthly Base Fee" cents={plan.monthly_base_fee} />
      )}
      {shouldRenderFeeAmount(plan?.session_fee) && (
        <TariffPriceRow label="Session Fee" cents={plan.session_fee} />
      )}
    </div>
  );
}

function getLogicalTariffLabel(providerName: string, tariffName: string): string {
  const provider = providerName.trim();
  const tariff = tariffName.trim();
  if (!tariff || tariff === provider) return provider;
  return `${provider} ${tariff}`;
}

function getDisplayIdentity(providerName: string, tariffName: string): { provider: string; tariff: string } {
  const provider = providerName.trim();
  const tariff = tariffName.trim();
  return { provider, tariff: tariff === provider ? '' : tariff };
}

/** Names the tariff on one line below the editor title. */
function getEditorLabel(providerName: string, tariffName: string): string {
  const { provider, tariff } = getDisplayIdentity(providerName, tariffName);
  return tariff ? `${provider} · ${tariff}` : provider;
}

/** What to say when an address no longer leads to prices that can be edited. */
const UNAVAILABLE_COPY: Record<TariffEditTarget['kind'], { title: string; description: string }> = {
  default: {
    title: 'Tariff is no longer available',
    description: 'The tariff you started editing could not be found. Return to the list and choose an available tariff.',
  },
  upcoming: {
    title: 'Upcoming prices are no longer available',
    description: 'They may have started or been removed. Return to the list to edit the current prices.',
  },
  new: {
    title: 'Upcoming prices can’t be added',
    description: 'No day is left for them before this tariff ends. Return to the list to edit its other prices.',
  },
};

function describeSwitchFailure(error: unknown): string {
  // A conflict in the resulting prices already names the tariff and dates to correct.
  if (error instanceof PaidTariffOverlapError) return error.message;
  if (error instanceof TariffChangeRefusedError) {
    switch (error.reason) {
      case 'changed':
        return 'The prices have changed. Cancel and review the switch before trying again.';
      case 'retired':
        return 'The old tariff has ended. Cancel and review the dates.';
      case 'paid-overlap':
        return 'The monthly base fees no longer allow this switch. Cancel and review the dates.';
    }
  }
  return error instanceof Error ? error.message : 'Could not switch paid tariff.';
}

function buildRetiredTariffCloneDefaults(logicalTariff: LogicalTariff): Partial<ChargingPlan> | null {
  const finalVersion = logicalTariff.lifecycle.finalEffectiveVersion;
  if (!finalVersion) return null;

  const initialValues: Partial<ChargingPlan> = {
    provider_id: logicalTariff.providerId,
    name: logicalTariff.name,
    monthly_base_fee: finalVersion.monthly_base_fee,
    session_fee: finalVersion.session_fee,
  };

  if (finalVersion.affiliation != null) initialValues.affiliation = finalVersion.affiliation;
  if (finalVersion.notes != null) initialValues.notes = finalVersion.notes;
  if (finalVersion.ac_price_per_kwh != null) initialValues.ac_price_per_kwh = finalVersion.ac_price_per_kwh;
  if (finalVersion.dc_price_per_kwh != null) initialValues.dc_price_per_kwh = finalVersion.dc_price_per_kwh;
  if (finalVersion.roaming_ac_price_per_kwh != null) {
    initialValues.roaming_ac_price_per_kwh = finalVersion.roaming_ac_price_per_kwh;
  }
  if (finalVersion.roaming_dc_price_per_kwh != null) {
    initialValues.roaming_dc_price_per_kwh = finalVersion.roaming_dc_price_per_kwh;
  }

  return initialValues;
}

/**
 * Tariffs screen backed by the charging-plan domain.
 */
export function TariffList({
  tariffFormState,
  restorationRequest,
  onCreateTariff,
  onEditTariff,
  onSwitchTariffPrices,
  getTariffEditHref,
  tariffLocationHydration,
  onCloseForm,
  onSaveComplete,
  onRestorationComplete,
  recoveryExclusion = false,
  onModalStateChange,
  holdSignOut,
}: TariffListProps) {
  const {
    logicalTariffs,
    isLoading,
    changeTariff: changeWithoutHold,
  } = useChargingPlans();
  const { providers } = useProviders();
  const { user } = useAuth();
  const utcToday = useUtcToday();
  const [surface, setSurface] = useState<TariffSurface>({ kind: 'none' });
  const [isDeletePending, setIsDeletePending] = useState(false);
  const [isRetirementPending, setIsRetirementPending] = useState(false);
  const [retirementError, setRetirementError] = useState<string | null>(null);
  const [pendingTariffRetirement, setPendingTariffRetirement] = useState<PendingTariffRetirement | null>(null);
  const [tariffActionOverlayKeys, setTariffActionOverlayKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [isRetiredTariffsOpen, setIsRetiredTariffsOpen] = useState(false);
  const [retiredTariffCloneDraft, setRetiredTariffCloneDraft] = useState<RetiredTariffCloneDraft | null>(null);
  const [retiredCloneRestoreFocusKey, setRetiredCloneRestoreFocusKey] = useState<string | null>(null);
  const [pendingPaidTariffSwitch, setPendingPaidTariffSwitch] = useState<PendingPaidTariffSwitch | null>(null);
  const [paidTariffSwitchPending, setPaidTariffSwitchPending] = useState(false);
  const [paidTariffSwitchError, setPaidTariffSwitchError] = useState<string | null>(null);
  const [editorDialog, setEditorDialog] = useState({ isOpen: false, isPending: false });
  const editButtonElementsRef = useRef<Record<string, HTMLAnchorElement | null>>({});
  const tariffActionTriggerElementsRef = useRef<Record<string, HTMLButtonElement | null>>({});
  const retiredHeadingElementsRef = useRef<Record<string, HTMLHeadingElement | null>>({});
  const removedVersionIdRef = useRef<string | null>(null);
  const deletedTariffKeyRef = useRef<string | null>(null);
  const retiredCreateButtonElementsRef = useRef<Record<string, HTMLButtonElement | null>>({});
  const createTariffFormRef = useRef<HTMLDivElement>(null);
  const addTariffActionRef = useRef<HTMLButtonElement>(null);
  const tariffListFallbackRef = useRef<HTMLDivElement>(null);

  const providerNameById = useMemo(
    () => new Map(providers.map((provider) => [provider.id, provider.name])),
    [providers],
  );
  const logicalTariffsByKey = useMemo(
    () => new Map((logicalTariffs ?? []).map((logicalTariff) => [logicalTariff.key, logicalTariff])),
    [logicalTariffs],
  );
  const resolvedSurface: TariffSurface = surface.kind !== 'none'
    && surface.kind !== 'retire'
    && !logicalTariffsByKey.has(surface.key)
    ? { kind: 'none' }
    : surface;
  const activeSurfaceLogicalTariff = resolvedSurface.kind === 'none'
    ? null
    : logicalTariffsByKey.get(resolvedSurface.key) ?? null;
  const isShellOwnedFormVisible = tariffFormState.mode !== 'closed';
  const isCreateOpen = tariffFormState.mode === 'create';
  const activeEditLogicalTariff = tariffFormState.mode === 'edit'
    ? logicalTariffsByKey.get(tariffFormState.logicalTariffKey) ?? null
    : null;
  const isRetiredEditTarget = activeEditLogicalTariff?.lifecycle.kind === 'retired';
  const editTarget = tariffFormState.mode === 'edit' ? tariffFormState.target : null;
  const openedPrices = activeEditLogicalTariff && editTarget && !isRetiredEditTarget
    ? resolveOpenedPrices(activeEditLogicalTariff, editTarget, utcToday)
    : null;
  const hasLogicalTariffs = (logicalTariffs ?? []).length > 0;
  const mainLogicalTariffs = (logicalTariffs ?? []).filter((logicalTariff) => logicalTariff.lifecycle.kind !== 'retired');
  const retiredLogicalTariffs = (logicalTariffs ?? []).filter((logicalTariff) => logicalTariff.lifecycle.kind === 'retired');
  const isAbsentEditTarget = tariffFormState.mode === 'edit' && !isRetiredEditTarget && openedPrices == null;
  const hasFailedTariffHydration = tariffLocationHydration.providers.status === 'failed'
    || tariffLocationHydration.chargingPlans.status === 'failed';
  const isTariffHydrationReady = tariffLocationHydration.providers.status === 'ready'
    && tariffLocationHydration.chargingPlans.status === 'ready';
  const isTariffConfirmationOpen = (!isShellOwnedFormVisible && resolvedSurface.kind === 'retire' && pendingTariffRetirement != null)
    || (!isShellOwnedFormVisible && resolvedSurface.kind === 'delete' && activeSurfaceLogicalTariff != null)
    || pendingPaidTariffSwitch != null
    || editorDialog.isOpen;
  const isTariffModalPending = isRetirementPending || isDeletePending || paidTariffSwitchPending || editorDialog.isPending;
  const isTariffActionOverlayOpen = tariffActionOverlayKeys.size > 0;

  // The form that the driver opened last and has not left. Every opening creates a new object, so
  // a form that was closed and opened again is not mistaken for the one that started a save.
  const openedForm = isShellOwnedFormVisible ? tariffFormState : surface.kind === 'promotion' ? surface : null;
  const openedFormRef = useRef<typeof openedForm>(null);
  useLayoutEffect(() => {
    openedFormRef.current = openedForm;
    return () => {
      openedFormRef.current = null;
    };
  }, [openedForm]);
  // The note about a stopped sign-out must not outlive the form whose save stopped it.
  const [stoppedSignOutForm, setStoppedSignOutForm] = useState<typeof openedForm>(null);
  if (stoppedSignOutForm !== null && stoppedSignOutForm !== openedForm) setStoppedSignOutForm(null);
  const stoppedSignOut = stoppedSignOutForm !== null;
  // Live data can remove the tariff, and its form with it, while the driver is still there.
  const isOpenedFormGone = tariffFormState.mode === 'edit'
    ? openedPrices == null
    : !isShellOwnedFormVisible && surface.kind === 'promotion' && resolvedSurface.kind === 'none';

  // Dispose of excluded surfaces before rendering the recovery handover.
  if (recoveryExclusion && !isTariffModalPending) {
    if (surface.kind !== 'none') {
      setSurface({ kind: 'none' });
      setPendingTariffRetirement(null);
      setRetirementError(null);
    }
    if (pendingPaidTariffSwitch) {
      setPendingPaidTariffSwitch(null);
      setPaidTariffSwitchError(null);
    }
  }

  const handleEditorDialogChange = useCallback((isOpen: boolean, isPending: boolean) => {
    setEditorDialog({ isOpen, isPending });
  }, []);
  const handleTariffActionOverlayChange = useCallback((logicalTariffKey: string, isOpen: boolean) => {
    setTariffActionOverlayKeys((current) => {
      if (isOpen && current.has(logicalTariffKey)) return current;
      if (!isOpen && !current.has(logicalTariffKey)) return current;

      const next = new Set(current);
      if (isOpen) {
        next.add(logicalTariffKey);
      } else {
        next.delete(logicalTariffKey);
      }
      return next;
    });
  }, []);
  // A confirmation can leave in the update that first excludes it. Read the
  // committed value when the outgoing dialog runs its focus cleanup.
  const recoveryExclusionRef = useRef(recoveryExclusion);
  useLayoutEffect(() => {
    recoveryExclusionRef.current = recoveryExclusion;
  }, [recoveryExclusion]);

  // Closes Delete and Retire. Conflict recovery opens its own dialog, which must keep focus. Otherwise
  // the trigger is looked up on closing, because its menu blurs it before the confirmation opens.
  // The list can drop the tariff before or after that, by deletion or live data. This runs with the
  // order from while the confirmation was open. It focuses a card itself, because the dialog would
  // scroll to it.
  const returnFocusFromConfirmation = (logicalTariffKey: string): HTMLElement | null => {
    if (recoveryExclusionRef.current) return null;
    const trigger = tariffActionTriggerElementsRef.current[logicalTariffKey];
    if (trigger && deletedTariffKeyRef.current !== logicalTariffKey) return trigger;

    const index = mainLogicalTariffs.findIndex(({ key }) => key === logicalTariffKey);
    const neighbors = [...mainLogicalTariffs.slice(index + 1), ...mainLogicalTariffs.slice(0, index).reverse()];
    const card = neighbors.map(({ key }) => editButtonElementsRef.current[key]).find((element) => element != null);
    (card ?? addTariffActionRef.current)?.focus({ preventScroll: true });
    return null;
  };
  // The form may have replaced its submit button since. After a switch it is gone, and the list places focus.
  const returnFocusToCreateForm = (): HTMLElement | null => (
    recoveryExclusionRef.current ? null : createTariffFormRef.current?.querySelector<HTMLElement>('button[type="submit"]') ?? null
  );

  const toOpenedTariff = (
    { providerId, name }: Pick<LogicalTariff, 'providerId' | 'name'>,
    openedVersions: readonly TariffVersionSnapshot[],
  ): OpenedTariff => ({ userId: user?.id ?? '', providerId, name, openedVersions });

  /** Runs one save while sign-out waits for it. A failure stops sign-out, unless the driver left the form. */
  const whileSignOutWaits = async (run: (stopSignOut: () => boolean) => Promise<void>) => {
    const hold = holdSignOut?.();
    const stopSignOut = () => hold?.stopSignOut() ?? false;
    const savedForm = openedFormRef.current;
    setStoppedSignOutForm(null);
    try {
      await run(stopSignOut);
    } catch (error) {
      // After leaving the form, the driver would not learn of the failure or why sign-out stopped.
      if (savedForm !== null && openedFormRef.current === savedForm && stopSignOut()) setStoppedSignOutForm(savedForm);
      throw error;
    } finally {
      hold?.release();
    }
  };
  const changeTariff = (change: TariffChange) => whileSignOutWaits(() => changeWithoutHold(change));

  const closeRetirementDialog = () => {
    if (isRetirementPending) return;
    setSurface({ kind: 'none' });
    setRetirementError(null);
    setPendingTariffRetirement(null);
  };

  const confirmRetirement = async () => {
    if (!pendingTariffRetirement || isRetirementPending) return;

    setIsRetirementPending(true);
    setRetirementError(null);
    try {
      await changeTariff({
        kind: 'retire',
        tariff: toOpenedTariff(pendingTariffRetirement, pendingTariffRetirement.openedVersions),
        lastDay: pendingTariffRetirement.retirementDate,
      });
      setSurface({ kind: 'none' });
      setPendingTariffRetirement(null);
    } catch (error) {
      setRetirementError(error instanceof Error ? error.message : 'Could not retire tariff.');
    } finally {
      setIsRetirementPending(false);
    }
  };

  useEffect(() => {
    onModalStateChange?.({
      isOpen: isTariffActionOverlayOpen || isTariffConfirmationOpen,
      isPending: isTariffModalPending,
    });
  }, [isTariffActionOverlayOpen, isTariffConfirmationOpen, isTariffModalPending, onModalStateChange]);

  useEffect(() => () => {
    onModalStateChange?.({ isOpen: false, isPending: false });
  }, [onModalStateChange]);

  useEffect(() => {
    if (isShellOwnedFormVisible || !retiredCloneRestoreFocusKey) return;

    const restoreFocusElement = retiredCreateButtonElementsRef.current[retiredCloneRestoreFocusKey];
    if (!restoreFocusElement) return;
    restoreFocusElement.focus();
    setRetiredCloneRestoreFocusKey(null);
  }, [isShellOwnedFormVisible, retiredCloneRestoreFocusKey]);

  useEffect(() => {
    if (!restorationRequest || isLoading) return;

    // Until the list has reloaded, the tariff can still have the card that removing its prices replaces.
    const removedVersionId = removedVersionIdRef.current;
    if (logicalTariffs.some(({ versions }) => versions.some(({ id }) => id === removedVersionId))) return;

    window.scrollTo({ top: restorationRequest.scrollY, behavior: 'auto' });
    const focusKey = restorationRequest.focusTariffKey;
    if (restorationRequest.focusAction === 'add-tariff') {
      const restoreTask = window.setTimeout(() => {
        const liveAction = addTariffActionRef.current;
        if (liveAction?.isConnected && !liveAction.disabled) {
          liveAction.focus({ preventScroll: true });
        } else {
          tariffListFallbackRef.current?.focus({ preventScroll: true });
        }
        onRestorationComplete();
      }, 0);
      return () => window.clearTimeout(restoreTask);
    }
    if (!focusKey) {
      onRestorationComplete();
      return;
    }
    // Only a removal retires a tariff here. One that was added again still looks retired until the list reloads.
    if (removedVersionId != null && logicalTariffsByKey.get(focusKey)?.lifecycle.kind === 'retired') {
      const heading = retiredHeadingElementsRef.current[focusKey];
      if (!heading) {
        setIsRetiredTariffsOpen(true);
        return;
      }
      heading.focus({ preventScroll: true });
      heading.scrollIntoView?.({ block: 'center' });
      removedVersionIdRef.current = null;
      onRestorationComplete();
      return;
    }
    const editButton = editButtonElementsRef.current[focusKey];
    if (!editButton) return;
    removedVersionIdRef.current = null;
    const restoreTask = window.setTimeout(() => {
      editButtonElementsRef.current[focusKey]?.focus({ preventScroll: !restorationRequest.revealFocus });
      onRestorationComplete();
    }, 0);
    return () => window.clearTimeout(restoreTask);
  }, [isLoading, isRetiredTariffsOpen, logicalTariffs, logicalTariffsByKey, onRestorationComplete, restorationRequest]);

  const handleCreateSubmit = (submission: TariffFormSubmit) => whileSignOutWaits(async (stopSignOut) => {
    const authenticatedUserId = user?.id;
    if (!authenticatedUserId) {
      throw new Error('You must be signed in to save a tariff.');
    }
    const candidate = { ...submission.plan, user_id: authenticatedUserId };
    try {
      const { stagedProvider } = submission;
      const now = new Date();
      const newProvider: Provider | undefined = stagedProvider && {
        id: stagedProvider.id,
        name: stagedProvider.name,
        user_id: authenticatedUserId,
        created_at: now,
        updated_at: now,
      };
      await changeWithoutHold({ kind: 'add', plan: candidate, newProvider });
      setRetiredTariffCloneDraft(null);
      onSaveComplete(getLogicalTariffKey({ provider_id: candidate.provider_id, name: candidate.name }));
    } catch (error) {
      if (!(error instanceof AddPaidTariffOverlapError)) throw error;
      const { decision } = error;
      if (decision.kind === 'retired') {
        throw new TariffChangeRefusedError(
          'paid-overlap',
          `These dates overlap ${quoteTariffName(decision.name, 'the tariff without a name')}, `
          + 'a retired tariff with a monthly base fee. Set “Valid from” after '
          + `${formatLongDisplayDate(parseUtcDateInput(decision.finalActiveDate))}, `
          + 'or add the new tariff without a monthly base fee.',
        );
      }
      if (decision.kind !== 'eligible') throw error;
      // If the driver left Tariffs, the confirmation cannot open and nothing would explain a stop.
      const stoppedSignOut = tariffListFallbackRef.current !== null && stopSignOut();
      setPaidTariffSwitchError(null);
      // In the same update as the stop, so that the two dialogs are never open together.
      setPendingPaidTariffSwitch((replaced) => ({
        candidate: error.candidate,
        incumbent: decision.incumbent,
        openedVersions: snapshotTariffVersions(decision.versions),
        providerName: providerNameById.get(candidate.provider_id) ?? candidate.provider_id,
        // A save from a canceled form can have opened a confirmation that already explains the stop.
        stoppedSignOut: stoppedSignOut || replaced?.stoppedSignOut === true,
      }));
    }
  });

  const confirmPaidTariffSwitch = async () => {
    if (!pendingPaidTariffSwitch) return;
    setPaidTariffSwitchPending(true);
    setPaidTariffSwitchError(null);
    try {
      const { candidate, incumbent, openedVersions } = pendingPaidTariffSwitch;
      await changeTariff({
        kind: 'switch-paid',
        incumbentVersionId: incumbent.id,
        tariff: toOpenedTariff({ providerId: incumbent.provider_id, name: incumbent.name }, openedVersions),
        plan: candidate,
      });
      setRetiredTariffCloneDraft(null);
      onSaveComplete(getLogicalTariffKey({
        provider_id: pendingPaidTariffSwitch.candidate.provider_id,
        name: pendingPaidTariffSwitch.candidate.name,
      }));
      setPendingPaidTariffSwitch(null);
    } catch (error) {
      setPaidTariffSwitchError(describeSwitchFailure(error));
    } finally {
      setPaidTariffSwitchPending(false);
    }
  };

  const handlePricesSubmit = async (
    logicalTariff: LogicalTariff,
    change: TariffPricesChange,
    openedVersions: readonly TariffVersionSnapshot[],
  ) => {
    await changeTariff({ ...change, tariff: toOpenedTariff(logicalTariff, openedVersions) });

    if (change.kind === 'delete') {
      onSaveComplete(null);
      return;
    }

    removedVersionIdRef.current = change.kind === 'remove-upcoming' ? change.versionId : null;

    onSaveComplete(getLogicalTariffKey({
      provider_id: logicalTariff.providerId,
      name: 'name' in change ? change.name : logicalTariff.name,
    }));
  };

  const unavailableCopy = UNAVAILABLE_COPY[activeEditLogicalTariff && !isRetiredEditTarget ? editTarget?.kind ?? 'default' : 'default'];

  if (isLoading) {
    return <div>Loading tariffs...</div>;
  }

  return (
    <div
      ref={tariffListFallbackRef}
      role={isShellOwnedFormVisible ? undefined : 'region'}
      aria-label={isShellOwnedFormVisible ? undefined : 'Tariffs list'}
      tabIndex={isShellOwnedFormVisible ? undefined : -1}
      className="@container/tariffs space-y-4"
    >
      {!isShellOwnedFormVisible && (
        <PageActionSlab
          heading="Tariffs"
          description="Manage charging prices"
          className="@max-[10rem]/tariffs:flex-wrap"
          actionLabel="Add tariff"
          actionRef={addTariffActionRef}
          onAction={() => {
            setRetiredTariffCloneDraft(null);
            setRetiredCloneRestoreFocusKey(null);
            onCreateTariff();
          }}
        />
      )}

      {stoppedSignOut && isOpenedFormGone && (
        <Slab className="space-y-2 p-6">
          {/* For an editor, the view below explains what happened to its prices. */}
          {!isShellOwnedFormVisible && (
            <h2 className="text-xl font-semibold text-primary">{UNAVAILABLE_COPY.default.title}</h2>
          )}
          <SignOutStoppedNote />
        </Slab>
      )}

      {isCreateOpen && (
        <div ref={createTariffFormRef}>
          <TariffForm
            onSubmit={handleCreateSubmit}
            onCancel={() => {
              if (retiredTariffCloneDraft) {
                setRetiredCloneRestoreFocusKey(retiredTariffCloneDraft.restoreFocusKey);
                setRetiredTariffCloneDraft(null);
                onCloseForm();
              } else {
                onCloseForm('create-cancel');
              }
            }}
            initialValues={retiredTariffCloneDraft?.initialValues}
            stoppedSignOut={stoppedSignOut}
          />
        </div>
      )}

      {pendingPaidTariffSwitch && (
        <PaidTariffSwitchDialog
          providerName={pendingPaidTariffSwitch.providerName}
          incumbentName={pendingPaidTariffSwitch.incumbent.name}
          candidateName={pendingPaidTariffSwitch.candidate.name}
          incumbentHasLaterPrices={pendingPaidTariffSwitch.openedVersions.some(
            (version) => hasPricePeriod(version) && version.valid_from.getTime() > pendingPaidTariffSwitch.incumbent.valid_from.getTime(),
          )}
          candidateStart={pendingPaidTariffSwitch.candidate.valid_from}
          returnFocus={returnFocusToCreateForm}
          isPending={paidTariffSwitchPending}
          error={paidTariffSwitchError}
          stoppedSignOut={pendingPaidTariffSwitch.stoppedSignOut}
          onCancel={() => {
            if (!paidTariffSwitchPending) {
              setPendingPaidTariffSwitch(null);
              setPaidTariffSwitchError(null);
            }
          }}
          onConfirm={confirmPaidTariffSwitch}
        />
      )}

      {!isShellOwnedFormVisible && resolvedSurface.kind === 'retire' && pendingTariffRetirement && (
        <RetireLogicalTariffDialog
          logicalTariffLabel={pendingTariffRetirement.logicalTariffLabel}
          finalActiveDate={pendingTariffRetirement.retirementDate}
          firstUpcomingStart={pendingTariffRetirement.firstUpcomingStart}
          returnFocus={() => returnFocusFromConfirmation(pendingTariffRetirement.logicalTariffKey)}
          isPending={isRetirementPending}
          error={retirementError}
          onCancel={closeRetirementDialog}
          onConfirm={confirmRetirement}
        />
      )}

      {tariffFormState.mode === 'edit' && activeEditLogicalTariff && openedPrices && (
        <TariffVersionEditor
          key={activeEditLogicalTariff.key}
          tariff={activeEditLogicalTariff}
          tariffLabel={getEditorLabel(
            providerNameById.get(activeEditLogicalTariff.providerId) ?? activeEditLogicalTariff.providerId,
            activeEditLogicalTariff.name,
          )}
          target={tariffFormState.target}
          opened={openedPrices}
          today={utcToday}
          providerVersions={logicalTariffs
            .filter(({ providerId }) => providerId === activeEditLogicalTariff.providerId)
            .flatMap(({ versions }) => versions)}
          getHref={(target) => getTariffEditHref(activeEditLogicalTariff.key, target)}
          onSwitch={(target) => onSwitchTariffPrices(activeEditLogicalTariff.key, target)}
          onSubmit={(change, openedVersions) => handlePricesSubmit(activeEditLogicalTariff, change, openedVersions)}
          onCancel={onCloseForm}
          isDialogBlocked={recoveryExclusion}
          onDialogOpenChange={handleEditorDialogChange}
          stoppedSignOut={stoppedSignOut}
        />
      )}

      {isAbsentEditTarget && !isTariffHydrationReady && !hasFailedTariffHydration && (
        <Slab className="space-y-2 p-6">
          <h2 className="text-xl font-semibold text-primary">Checking tariff availability</h2>
        </Slab>
      )}
      {isAbsentEditTarget && hasFailedTariffHydration && (
        <Slab className="space-y-4 p-6">
          <h2 className="text-xl font-semibold text-primary">Tariff availability is temporarily unavailable</h2>
          <button
            type="button"
            onClick={tariffLocationHydration.onRetry}
            className="inline-flex min-h-[44px] items-center rounded-xl bg-secondary/10 px-4 py-2 font-bold text-primary transition-all hover:bg-secondary/20"
          >
            Retry tariff availability
          </button>
        </Slab>
      )}
      {(isRetiredEditTarget || (isAbsentEditTarget && isTariffHydrationReady)) && (
        <Slab className="space-y-4 p-6">
          <div className="space-y-2">
            <h2 className="text-xl font-semibold text-primary">
              {unavailableCopy.title}
            </h2>
            <p className="text-sm text-slab-secondary">
              {unavailableCopy.description}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onCloseForm()}
            className="inline-flex min-h-[44px] items-center rounded-xl bg-secondary/10 px-4 py-2 font-bold text-primary transition-all hover:bg-secondary/20"
          >
            Back to tariffs
          </button>
        </Slab>
      )}

      {!isShellOwnedFormVisible && resolvedSurface.kind === 'promotion' && activeSurfaceLogicalTariff && (
        <TemporaryPromotionForm
          versions={activeSurfaceLogicalTariff.versions}
          onSubmit={async (values) => {
            await changeTariff({
              kind: 'add-promotion',
              tariff: toOpenedTariff(activeSurfaceLogicalTariff, resolvedSurface.openedVersions),
              firstDay: values.promoStart,
              lastDay: values.promoEndInclusive,
              prices: values.prices,
            });
            setSurface({ kind: 'none' });
          }}
          onCancel={() => setSurface({ kind: 'none' })}
          stoppedSignOut={stoppedSignOut}
        />
      )}

      {!isShellOwnedFormVisible && !hasLogicalTariffs && (
        <Slab className="p-12 text-center">
          <Info className="mx-auto mb-4 h-12 w-12 text-secondary/30" />
          <h2 className="mb-2 text-xl font-bold text-primary">No Tariffs Yet</h2>
          <p className="text-secondary">Your saved tariffs will appear here once you add your first tariff.</p>
        </Slab>
      )}

      {!isShellOwnedFormVisible && mainLogicalTariffs.map((logicalTariff) => {
        const providerName = providerNameById.get(logicalTariff.providerId) ?? logicalTariff.providerId;
        const identity = getDisplayIdentity(providerName, logicalTariff.name);
        const logicalTariffLabel = getLogicalTariffLabel(providerName, logicalTariff.name);
        const canRetire = logicalTariff.currentVersion != null
          && logicalTariff.lifecycle.kind === 'current';
        const preview = logicalTariff.upcomingVisibility.kind === 'preview'
          ? logicalTariff.upcomingVisibility
          : null;
        // Keys can contain spaces, which would split an ID reference.
        const detailsId = `tariff-details-${encodeURIComponent(logicalTariff.key)}`;

        return (
          <EntitySlab
            key={logicalTariff.key}
            mainInteraction
            className="@max-[14rem]/tariffs:px-[24px]"
            contentClassName="@min-[14rem]/tariffs:[&>*:last-child]:absolute @min-[14rem]/tariffs:[&>*:last-child]:-top-2 @min-[14rem]/tariffs:[&>*:last-child]:-right-3 @max-[14rem]/tariffs:flex-col @max-[14rem]/tariffs:items-stretch @max-[14rem]/tariffs:gap-2 @max-[14rem]/tariffs:[&>*:last-child]:self-end"
            main={(
              <a
                href={getTariffEditHref(logicalTariff.key)}
                ref={(element) => {
                  editButtonElementsRef.current[logicalTariff.key] = element;
                }}
                onClick={(event) => onEditTariff(logicalTariff.key, event)}
                aria-label={`Open tariff ${logicalTariffLabel}`}
                aria-describedby={detailsId}
                className="block min-w-0 rounded-xl [overflow-wrap:anywhere] focus-visible:outline-none"
              >
                <div className="space-y-5">
                  <div className="space-y-1 @min-[14rem]/tariffs:pr-11">
                    <h2 className="text-xl font-semibold text-primary">{identity.provider}</h2>
                    {identity.tariff && (
                      <p className="text-sm text-secondary">{identity.tariff}</p>
                    )}
                  </div>
                  <div id={detailsId} className="space-y-2">
                    {logicalTariff.dateLabels.length > 0 && (
                      <p className={`text-sm ${logicalTariff.endsToday && !preview ? 'font-semibold text-primary' : 'text-slab-secondary'}`}>
                        {logicalTariff.dateLabels.join(' · ')}
                      </p>
                    )}
                    {preview
                      ? (
                        <PriceComparisonTable
                          currentLabel={preview.currentLabel}
                          upcomingLabel={preview.upcomingLabel}
                          rows={preview.rows}
                        />
                      )
                      : logicalTariff.shownVersion && <CurrentPricingRows plan={logicalTariff.shownVersion} />}
                  </div>
                </div>
              </a>
            )}
            trailing={(
                <TariffVersionActionMenu
                  label={logicalTariffLabel}
                  displayIdentity={identity.provider}
                  disabled={recoveryExclusion}
                  onOpenChange={(isOpen) => handleTariffActionOverlayChange(logicalTariff.key, isOpen)}
                  onTriggerRefChange={(element) => {
                    tariffActionTriggerElementsRef.current[logicalTariff.key] = element;
                  }}
                  onRetire={canRetire ? () => {
                    deletedTariffKeyRef.current = null;
                    setRetirementError(null);
                    setPendingTariffRetirement({
                      providerId: logicalTariff.providerId,
                      name: logicalTariff.name,
                      logicalTariffKey: logicalTariff.key,
                      logicalTariffLabel,
                      retirementDate: new Date(utcToday.getTime()),
                      firstUpcomingStart: logicalTariff.nextVersion?.valid_from ?? null,
                      openedVersions: snapshotTariffVersions(logicalTariff.versions),
                    });
                    setSurface({ kind: 'retire', key: logicalTariff.key });
                  } : undefined}
                    onPromotion={() => setSurface({
                      kind: 'promotion',
                      key: logicalTariff.key,
                      openedVersions: snapshotTariffVersions(logicalTariff.versions),
                    })}
                    onDelete={() => {
                      deletedTariffKeyRef.current = null;
                      setSurface({
                        kind: 'delete',
                        key: logicalTariff.key,
                        openedVersions: snapshotTariffVersions(logicalTariff.versions),
                      });
                    }}
                />
            )}
          />
        );
      })}

      {!isShellOwnedFormVisible && retiredLogicalTariffs.length > 0 && (
        <div className="space-y-4">
          <button
            type="button"
            aria-label={`Retired tariffs (${retiredLogicalTariffs.length})`}
            aria-expanded={isRetiredTariffsOpen}
            aria-controls="retired-tariffs"
            onClick={() => setIsRetiredTariffsOpen((isOpen) => !isOpen)}
            className="flex min-h-[44px] w-full items-center justify-between rounded-slab border border-slab-border bg-surface px-4 py-2 text-left text-sm font-semibold text-primary shadow-slab transition-[background-color,color,box-shadow,transform] motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:hover:bg-secondary/5 [@media(hover:hover)_and_(pointer:fine)]:hover:text-primary active:scale-[0.99] active:bg-secondary/10 active:text-primary motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
          >
            <span>Retired tariffs · {retiredLogicalTariffs.length}</span>
            <ChevronRight
              aria-hidden="true"
              className={`h-5 w-5 shrink-0 text-secondary transition-transform duration-150 motion-reduce:transition-none ${isRetiredTariffsOpen ? 'rotate-90' : ''}`}
            />
          </button>
          {isRetiredTariffsOpen && (
            <section id="retired-tariffs" aria-label="Retired tariffs" className="space-y-4">
              {retiredLogicalTariffs.map((logicalTariff) => {
                const providerName = providerNameById.get(logicalTariff.providerId) ?? logicalTariff.providerId;
                const finalVersion = logicalTariff.lifecycle.finalEffectiveVersion;

                return (
                  <Slab key={logicalTariff.key} className="space-y-4 p-6 @max-[14rem]/tariffs:px-[24px]">
                    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between @max-[14rem]/tariffs:flex-col @max-[14rem]/tariffs:items-stretch">
                      <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                        <h2
                          ref={(element) => {
                            retiredHeadingElementsRef.current[logicalTariff.key] = element;
                          }}
                          tabIndex={-1}
                          className="rounded text-xl font-semibold text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-4 focus-visible:ring-offset-surface"
                        >
                          {providerName}
                        </h2>
                        {logicalTariff.name && (
                          <p className="text-sm text-secondary">{logicalTariff.name}</p>
                        )}
                        {logicalTariff.lifecycle.finalActiveDate && (
                          <p className="text-sm text-secondary">
                            Last day: {formatLongDisplayDate(parseUtcDateInput(logicalTariff.lifecycle.finalActiveDate))}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        ref={(element) => {
                          retiredCreateButtonElementsRef.current[logicalTariff.key] = element;
                        }}
                        onClick={() => {
                          const initialValues = buildRetiredTariffCloneDefaults(logicalTariff);
                          if (!initialValues) return;
                          setRetiredTariffCloneDraft({
                            initialValues,
                            restoreFocusKey: logicalTariff.key,
                          });
                          setRetiredCloneRestoreFocusKey(null);
                          onCreateTariff();
                        }}
                        className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-secondary/10 px-4 py-2 font-bold text-primary transition-all hover:bg-secondary/20 sm:w-auto"
                      >
                        Create new from retired
                      </button>
                    </div>
                    <CurrentPricingRows plan={finalVersion} />
                  </Slab>
                );
              })}
            </section>
          )}
        </div>
      )}

      {!isShellOwnedFormVisible && resolvedSurface.kind === 'delete' && activeSurfaceLogicalTariff && (
        <DeleteLogicalTariffDialog
          logicalTariffLabel={getLogicalTariffLabel(
            providerNameById.get(activeSurfaceLogicalTariff.providerId) ?? activeSurfaceLogicalTariff.providerId,
            activeSurfaceLogicalTariff.name,
          )}
          isDeleting={isDeletePending}
          returnFocus={() => returnFocusFromConfirmation(activeSurfaceLogicalTariff.key)}
          onCancel={() => {
            if (isDeletePending) return;
            setSurface({ kind: 'none' });
          }}
          onConfirm={async () => {
            setIsDeletePending(true);

            try {
              await changeTariff({
                kind: 'delete',
                tariff: toOpenedTariff(activeSurfaceLogicalTariff, resolvedSurface.openedVersions),
              });
              deletedTariffKeyRef.current = activeSurfaceLogicalTariff.key;
              setSurface({ kind: 'none' });
            } finally {
              setIsDeletePending(false);
            }
          }}
        />
      )}
    </div>
  );
}
