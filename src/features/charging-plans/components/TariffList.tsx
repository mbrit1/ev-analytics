import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  type LogicalTariff,
  type TariffPriceComparisonRow,
} from '../model/logicalTariffs';
import { PaidTariffOverlapError } from '../model/chargingPlanInvariants';
import { toPriceFields, type OpenedTariff } from '../model/tariffChanges';
import { DeleteLogicalTariffDialog } from './DeleteLogicalTariffDialog';
import { TariffForm, type TariffFormSubmit } from './TariffForm';
import { TariffVersionActionMenu } from './TariffVersionActionMenu';
import { TemporaryPromotionForm } from './TemporaryPromotionForm';
import { PaidTariffSwitchDialog } from './PaidTariffSwitchDialog';
import { RetireLogicalTariffDialog } from './RetireLogicalTariffDialog';
import { findFollowingVersion, snapshotTariffVersions, type TariffVersionSnapshot } from '../model/tariffTimelineRules';

type TariffFormState =
  | { mode: 'closed' }
  | { mode: 'create' }
  | { mode: 'edit'; logicalTariffKey: string; scheduledVersionId?: string };

type TariffRestoreRequest =
  | { type: 'position'; scrollY: number; focusTariffKey?: string | null; focusAction?: 'add-tariff' }
  | { type: 'tariff'; tariffKey: string };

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
  restoreFocusElement: HTMLElement | null;
  resolveRestoreFocusElement: () => HTMLElement | null;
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
  openedVersions: readonly TariffVersionSnapshot[];
}

/**
 * Tariffs screen backed by the charging-plan domain.
 */
interface TariffListProps {
  tariffFormState: TariffFormState;
  restorationRequest?: TariffRestoreRequest;
  onCreateTariff: () => void;
  getTariffEditHref: (logicalTariffKey: string) => string;
  onEditTariff: (logicalTariffKey: string, event: React.MouseEvent<HTMLAnchorElement>) => void;
  onEditScheduledTariff: (logicalTariffKey: string, scheduledVersionId: string) => void;
  tariffLocationHydration: {
    providers: HydrationTableState;
    chargingPlans: HydrationTableState;
    onRetry: () => void;
  };
  onCloseForm: (intent?: 'create-cancel') => void;
  onSaveComplete: (logicalTariffKey: string) => void;
  onRestorationComplete: () => void;
  onFormOpenChange?: (isOpen: boolean) => void;
  recoveryExclusion?: boolean;
  onModalStateChange?: (state: { isOpen: boolean; isPending: boolean }) => void;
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

/** False when versions overlap, so that the end date can be corrected. */
function isCurrentVersionDirectlyFollowed({ versions, currentVersion }: LogicalTariff): boolean {
  if (!currentVersion?.valid_to) return false;

  return findFollowingVersion(versions, currentVersion)?.valid_from.getTime() === currentVersion.valid_to.getTime();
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
  onEditScheduledTariff,
  getTariffEditHref,
  tariffLocationHydration,
  onCloseForm,
  onSaveComplete,
  onRestorationComplete,
  onFormOpenChange,
  recoveryExclusion = false,
  onModalStateChange,
}: TariffListProps) {
  const {
    logicalTariffs,
    isLoading,
    changeTariff,
  } = useChargingPlans();
  const { providers } = useProviders();
  const { user } = useAuth();
  const utcToday = useUtcToday();
  const [surface, setSurface] = useState<TariffSurface>({ kind: 'none' });
  const [isDeletePending, setIsDeletePending] = useState(false);
  const [deleteRestoreFocusElement, setDeleteRestoreFocusElement] = useState<HTMLElement | null>(null);
  const [suppressDeleteFocusRestore, setSuppressDeleteFocusRestore] = useState(false);
  const [isRetirementPending, setIsRetirementPending] = useState(false);
  const [retirementError, setRetirementError] = useState<string | null>(null);
  const [retirementRestoreFocusElement, setRetirementRestoreFocusElement] = useState<HTMLElement | null>(null);
  const [suppressRetirementFocusRestore, setSuppressRetirementFocusRestore] = useState(false);
  const [pendingTariffRetirement, setPendingTariffRetirement] = useState<PendingTariffRetirement | null>(null);
  const [tariffActionOverlayKeys, setTariffActionOverlayKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [isRetiredTariffsOpen, setIsRetiredTariffsOpen] = useState(false);
  const [retiredTariffCloneDraft, setRetiredTariffCloneDraft] = useState<RetiredTariffCloneDraft | null>(null);
  const [retiredCloneRestoreFocusKey, setRetiredCloneRestoreFocusKey] = useState<string | null>(null);
  const [pendingPaidTariffSwitch, setPendingPaidTariffSwitch] = useState<PendingPaidTariffSwitch | null>(null);
  const [suppressPaidTariffSwitchFocusRestore, setSuppressPaidTariffSwitchFocusRestore] = useState(false);
  const [paidTariffSwitchPending, setPaidTariffSwitchPending] = useState(false);
  const [paidTariffSwitchError, setPaidTariffSwitchError] = useState<string | null>(null);
  const editButtonElementsRef = useRef<Record<string, HTMLAnchorElement | null>>({});
  const tariffActionTriggerElementsRef = useRef<Record<string, HTMLButtonElement | null>>({});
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
  const scheduledEditVersionId = tariffFormState.mode === 'edit' ? tariffFormState.scheduledVersionId : undefined;
  const activeScheduledVersion = scheduledEditVersionId == null
    ? null
    : activeEditLogicalTariff?.versions.find((version) => (
      version.id === scheduledEditVersionId && version.valid_from.getTime() > utcToday.getTime()
    )) ?? null;
  const isEditableTarget = activeEditLogicalTariff != null && !isRetiredEditTarget;
  const hasLogicalTariffs = (logicalTariffs ?? []).length > 0;
  const mainLogicalTariffs = (logicalTariffs ?? []).filter((logicalTariff) => logicalTariff.lifecycle.kind !== 'retired');
  const retiredLogicalTariffs = (logicalTariffs ?? []).filter((logicalTariff) => logicalTariff.lifecycle.kind === 'retired');
  const isAbsentEditTarget = tariffFormState.mode === 'edit'
    && (activeEditLogicalTariff == null || (scheduledEditVersionId != null && activeScheduledVersion == null));
  const hasFailedTariffHydration = tariffLocationHydration.providers.status === 'failed'
    || tariffLocationHydration.chargingPlans.status === 'failed';
  const isTariffHydrationReady = tariffLocationHydration.providers.status === 'ready'
    && tariffLocationHydration.chargingPlans.status === 'ready';
  const isTariffConfirmationOpen = (!isShellOwnedFormVisible && resolvedSurface.kind === 'retire' && pendingTariffRetirement != null)
    || (!isShellOwnedFormVisible && resolvedSurface.kind === 'delete' && activeSurfaceLogicalTariff != null)
    || pendingPaidTariffSwitch != null;
  const isTariffModalPending = isRetirementPending || isDeletePending || paidTariffSwitchPending;
  const isTariffActionOverlayOpen = tariffActionOverlayKeys.size > 0;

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
  const resolveTariffActionTrigger = useCallback((logicalTariffKey: string): HTMLElement | null => (
    tariffActionTriggerElementsRef.current[logicalTariffKey] ?? null
  ), []);
  const resolveRetirementRestoreFocusElement = useCallback(() => (
    pendingTariffRetirement == null
      ? null
      : resolveTariffActionTrigger(pendingTariffRetirement.logicalTariffKey)
  ), [pendingTariffRetirement, resolveTariffActionTrigger]);
  const resolveDeleteRestoreFocusElement = useCallback(() => (
    activeSurfaceLogicalTariff == null
      ? null
      : resolveTariffActionTrigger(activeSurfaceLogicalTariff.key)
  ), [activeSurfaceLogicalTariff, resolveTariffActionTrigger]);

  const toOpenedTariff = (
    { providerId, name }: Pick<LogicalTariff, 'providerId' | 'name'>,
    openedVersions: readonly TariffVersionSnapshot[],
  ): OpenedTariff => ({ userId: user?.id ?? '', providerId, name, openedVersions });

  const closeRetirementDialog = () => {
    if (isRetirementPending) return;
    setSurface({ kind: 'none' });
    setRetirementError(null);
    setRetirementRestoreFocusElement(null);
    setSuppressRetirementFocusRestore(false);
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
      setRetirementRestoreFocusElement(null);
      setPendingTariffRetirement(null);
    } catch (error) {
      setRetirementError(error instanceof Error ? error.message : 'Could not retire tariff.');
    } finally {
      setIsRetirementPending(false);
    }
  };

  useEffect(() => {
    onFormOpenChange?.(isShellOwnedFormVisible);
  }, [isShellOwnedFormVisible, onFormOpenChange]);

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
    if (!recoveryExclusion || isTariffModalPending) return;

    const exclusionTaskId = window.setTimeout(() => {
      if (surface.kind === 'retire') {
        if (!suppressRetirementFocusRestore) {
          setSuppressRetirementFocusRestore(true);
          return;
        }
        setRetirementError(null);
        setRetirementRestoreFocusElement(null);
        setPendingTariffRetirement(null);
        setSurface({ kind: 'none' });
      } else if (surface.kind === 'delete') {
        if (!suppressDeleteFocusRestore) {
          setSuppressDeleteFocusRestore(true);
          return;
        }
        setDeleteRestoreFocusElement(null);
        setSurface({ kind: 'none' });
      } else if (surface.kind === 'promotion') {
        setSurface({ kind: 'none' });
      }

      if (pendingPaidTariffSwitch) {
        if (!suppressPaidTariffSwitchFocusRestore) {
          setSuppressPaidTariffSwitchFocusRestore(true);
          return;
        }
        setPendingPaidTariffSwitch(null);
        setPaidTariffSwitchError(null);
      }
    }, 0);

    return () => window.clearTimeout(exclusionTaskId);
  }, [isTariffModalPending, pendingPaidTariffSwitch, recoveryExclusion, suppressDeleteFocusRestore, suppressPaidTariffSwitchFocusRestore, suppressRetirementFocusRestore, surface.kind]);

  useEffect(() => {
    if (isShellOwnedFormVisible || !retiredCloneRestoreFocusKey) return;

    const restoreFocusElement = retiredCreateButtonElementsRef.current[retiredCloneRestoreFocusKey];
    if (!restoreFocusElement) return;
    restoreFocusElement.focus();
    setRetiredCloneRestoreFocusKey(null);
  }, [isShellOwnedFormVisible, retiredCloneRestoreFocusKey]);

  useEffect(() => {
    if (!restorationRequest) return;

    if (restorationRequest.type === 'position') {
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
      const editButton = editButtonElementsRef.current[focusKey];
      if (!editButton) return;
      window.setTimeout(() => {
        editButtonElementsRef.current[focusKey]?.focus();
        onRestorationComplete();
      }, 0);
      return;
    }

    if (restorationRequest.type === 'tariff') {
      const editButton = editButtonElementsRef.current[restorationRequest.tariffKey];
      if (!editButton) return;
      window.setTimeout(() => {
        editButtonElementsRef.current[restorationRequest.tariffKey]?.focus();
        onRestorationComplete();
      }, 0);
    }
  }, [logicalTariffs, onRestorationComplete, restorationRequest]);

  const handleCreateSubmit = async (submission: TariffFormSubmit) => {
    const authenticatedUserId = user?.id;
    if (!authenticatedUserId) {
      throw new Error('You must be signed in to save a tariff.');
    }
    const candidate = { ...submission.plan, user_id: authenticatedUserId };
    const restoreFocusElement = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const resolveRestoreFocusElement = () => (
      createTariffFormRef.current?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null
    );
    try {
      const stagedProvider = submission.intent === 'create' ? submission.stagedProvider : undefined;
      const now = new Date();
      const newProvider: Provider | undefined = stagedProvider && {
        id: stagedProvider.id,
        name: stagedProvider.name,
        user_id: authenticatedUserId,
        created_at: now,
        updated_at: now,
      };
      await changeTariff({ kind: 'add', plan: candidate, newProvider });
      setRetiredTariffCloneDraft(null);
      onSaveComplete(getLogicalTariffKey({ provider_id: candidate.provider_id, name: candidate.name }));
    } catch (error) {
      if (!(error instanceof PaidTariffOverlapError)) throw error;
      const incumbent = error.conflicts.length === 1 ? error.conflicts[0] : null;
      const canSwitch = candidate.monthly_base_fee > 0
        && incumbent != null
        && incumbent.monthly_base_fee > 0
        && incumbent.valid_from.getTime() < candidate.valid_from.getTime();
      if (!canSwitch) throw error;
      setPaidTariffSwitchError(null);
      setSuppressPaidTariffSwitchFocusRestore(false);
      setPendingPaidTariffSwitch({
        candidate,
        incumbent,
        openedVersions: snapshotTariffVersions(logicalTariffsByKey.get(getLogicalTariffKey(incumbent))?.versions ?? []),
        providerName: providerNameById.get(candidate.provider_id) ?? candidate.provider_id,
        restoreFocusElement,
        resolveRestoreFocusElement,
      });
    }
  };

  const confirmPaidTariffSwitch = async () => {
    if (!pendingPaidTariffSwitch) return;
    setPaidTariffSwitchPending(true);
    setPaidTariffSwitchError(null);
    try {
      const { candidate, incumbent, openedVersions } = pendingPaidTariffSwitch;
      await changeTariff({
        kind: 'switch-paid',
        tariff: toOpenedTariff({ providerId: incumbent.provider_id, name: incumbent.name }, openedVersions),
        plan: candidate,
      });
      setRetiredTariffCloneDraft(null);
      onSaveComplete(getLogicalTariffKey({
        provider_id: pendingPaidTariffSwitch.candidate.provider_id,
        name: pendingPaidTariffSwitch.candidate.name,
      }));
      setPendingPaidTariffSwitch(null);
      setSuppressPaidTariffSwitchFocusRestore(false);
    } catch (error) {
      setPaidTariffSwitchError(error instanceof Error ? error.message : 'Could not switch paid tariff.');
    } finally {
      setPaidTariffSwitchPending(false);
    }
  };

  const handleEditSubmit = async (submission: TariffFormSubmit) => {
    if (submission.intent === 'create' || activeEditLogicalTariff == null) {
      return;
    }

    const { plan } = submission;
    const tariff = toOpenedTariff(activeEditLogicalTariff, submission.openedVersions);
    const details = { prices: toPriceFields(plan), affiliation: plan.affiliation, notes: plan.notes };

    switch (submission.intent) {
      case 'update_current':
        await changeTariff({
          kind: 'edit-current', tariff, versionId: plan.id, name: plan.name, validTo: plan.valid_to ?? null, ...details,
        });
        break;
      case 'update_scheduled':
        await changeTariff({ kind: 'edit-upcoming', tariff, versionId: plan.id, ...details });
        break;
      case 'create_successor':
        await changeTariff({
          kind: 'add-version', tariff, name: plan.name, validFrom: plan.valid_from, validTo: plan.valid_to ?? null, ...details,
        });
        break;
    }

    onSaveComplete(getLogicalTariffKey({
      provider_id: submission.plan.provider_id,
      name: submission.plan.name,
    }));
  };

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

      {isCreateOpen && (
        <div ref={createTariffFormRef}>
          <TariffForm
            mode="create"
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
          />
        </div>
      )}

      {pendingPaidTariffSwitch && (
        <PaidTariffSwitchDialog
          providerName={pendingPaidTariffSwitch.providerName}
          incumbentName={pendingPaidTariffSwitch.incumbent.name}
          candidateStart={pendingPaidTariffSwitch.candidate.valid_from}
          restoreFocusElement={pendingPaidTariffSwitch.restoreFocusElement}
          resolveRestoreFocusElement={pendingPaidTariffSwitch.resolveRestoreFocusElement}
          suppressFocusRestore={suppressPaidTariffSwitchFocusRestore}
          isPending={paidTariffSwitchPending}
          error={paidTariffSwitchError}
          onCancel={() => {
            if (!paidTariffSwitchPending) {
              setPendingPaidTariffSwitch(null);
              setPaidTariffSwitchError(null);
              setSuppressPaidTariffSwitchFocusRestore(false);
            }
          }}
          onConfirm={confirmPaidTariffSwitch}
        />
      )}

      {!isShellOwnedFormVisible && resolvedSurface.kind === 'retire' && pendingTariffRetirement && (
        <RetireLogicalTariffDialog
          logicalTariffLabel={pendingTariffRetirement.logicalTariffLabel}
          finalActiveDate={pendingTariffRetirement.retirementDate}
          restoreFocusElement={retirementRestoreFocusElement}
          resolveRestoreFocusElement={resolveRetirementRestoreFocusElement}
          suppressFocusRestore={suppressRetirementFocusRestore}
          isPending={isRetirementPending}
          error={retirementError}
          onCancel={closeRetirementDialog}
          onConfirm={confirmRetirement}
        />
      )}

      {isEditableTarget && activeScheduledVersion && (
        <TariffForm
          key={activeScheduledVersion.id}
          mode="edit-scheduled"
          onSubmit={handleEditSubmit}
          onCancel={onCloseForm}
          initialValues={activeScheduledVersion}
          tariffVersions={activeEditLogicalTariff.versions}
        />
      )}

      {!isCreateOpen && activeEditLogicalTariff && isEditableTarget && scheduledEditVersionId == null && (
        <TariffForm
          mode="edit"
          tariffVersions={activeEditLogicalTariff.versions}
          isDirectlyFollowed={isCurrentVersionDirectlyFollowed(activeEditLogicalTariff)}
          onSubmit={handleEditSubmit}
          onCancel={onCloseForm}
          initialValues={{
            ...activeEditLogicalTariff.currentVersion,
            provider_id: activeEditLogicalTariff.currentVersion?.provider_id ?? activeEditLogicalTariff.providerId,
            name: activeEditLogicalTariff.currentVersion?.name ?? activeEditLogicalTariff.name,
            affiliation: activeEditLogicalTariff.currentVersion?.affiliation,
            notes: activeEditLogicalTariff.currentVersion?.notes,
          }}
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
              {scheduledEditVersionId == null ? 'Tariff is no longer available' : 'Scheduled tariff is no longer available'}
            </h2>
            <p className="text-sm text-secondary">
              {scheduledEditVersionId == null
                ? 'The tariff you started editing could not be found. Return to the list and choose an available tariff.'
                : 'It may have already started or been removed. Return to the list to edit the current tariff.'}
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
                  scheduledEdits={logicalTariff.versions
                    .filter((version) => version.valid_from.getTime() > utcToday.getTime())
                    .map((version) => ({
                      versionId: version.id,
                      startLabel: formatLongDisplayDate(version.valid_from),
                    }))}
                  onEditScheduled={(versionId) => onEditScheduledTariff(logicalTariff.key, versionId)}
                  onOpenChange={(isOpen) => handleTariffActionOverlayChange(logicalTariff.key, isOpen)}
                  onTriggerRefChange={(element) => {
                    tariffActionTriggerElementsRef.current[logicalTariff.key] = element;
                  }}
                  onRetire={canRetire ? () => {
                    setRetirementError(null);
                    setRetirementRestoreFocusElement(resolveTariffActionTrigger(logicalTariff.key));
                    setSuppressRetirementFocusRestore(false);
                    setPendingTariffRetirement({
                      providerId: logicalTariff.providerId,
                      name: logicalTariff.name,
                      logicalTariffKey: logicalTariff.key,
                      logicalTariffLabel,
                      retirementDate: new Date(utcToday.getTime()),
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
                      setDeleteRestoreFocusElement(resolveTariffActionTrigger(logicalTariff.key));
                      setSuppressDeleteFocusRestore(false);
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
                        <h2 className="text-xl font-semibold text-primary">{providerName}</h2>
                        {logicalTariff.name && (
                          <p className="text-sm text-secondary">{logicalTariff.name}</p>
                        )}
                        {logicalTariff.lifecycle.finalActiveDate && (
                          <p className="text-sm text-secondary">
                            Final active date: {logicalTariff.lifecycle.finalActiveDate}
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
          restoreFocusElement={deleteRestoreFocusElement}
          resolveRestoreFocusElement={resolveDeleteRestoreFocusElement}
          suppressFocusRestore={suppressDeleteFocusRestore}
          onCancel={() => {
            if (isDeletePending) return;
            setSurface({ kind: 'none' });
            setDeleteRestoreFocusElement(null);
            setSuppressDeleteFocusRestore(false);
          }}
          onConfirm={async () => {
            setIsDeletePending(true);

            try {
              await changeTariff({
                kind: 'delete',
                tariff: toOpenedTariff(activeSurfaceLogicalTariff, resolvedSurface.openedVersions),
              });
              setSurface({ kind: 'none' });
              setDeleteRestoreFocusElement(null);
              setSuppressDeleteFocusRestore(false);
            } finally {
              setIsDeletePending(false);
            }
          }}
        />
      )}
    </div>
  );
}
