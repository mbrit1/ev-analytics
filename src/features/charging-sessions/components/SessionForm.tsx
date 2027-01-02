import React from 'react';
import { flushSync } from 'react-dom';
import { useForm, Controller, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { ChevronDown, Save, X } from 'lucide-react';
import {
  buildLogicalTariffs,
  getLogicalTariffKey,
  parseUtcDateInput,
  useChargingPlans,
  useProviders,
} from '../../charging-plans';
import { useAuth } from '../../auth';
import { type ChargingPlan, type ChargingSession, type TariffPriceSnapshot } from '../../../infra/db';
import {
  AdHocTariffConflictError,
  prepareSession,
  prepareSessionEdit,
  TariffVersionUnavailableError,
  type SaveSessionRequest,
} from '../services/sessionService';
import { DatePicker, Slab } from '../../../shared/ui';
import { ThinInput } from '../../../shared/ui';
import { TactileMatrix } from '../../../shared/ui';
import { MAX_SESSION_CENTS, parseOptionalFee } from '../model/parseOptionalFee';
import { AdHocIdentityFields } from './AdHocIdentityFields';
import { SessionFormDevTools } from './SessionFormDevTools';
import { useSessions } from '../hooks/useSessions';
import { getSessionOdometerGuidance } from '../model/sessionOdometerGuidance';
import {
  buildChargingRateOptions,
  findFirstPricedRate,
  parseChargingRateValue,
  toChargingRateValue,
  type ChargingRate,
} from '../model/chargingRates';
import { getRecordedPricePerKwh } from '../model/recordedPrice';
import { describePricingFeedback, type PricingFeedback } from '../model/pricingFeedback';
import { getRecentProviders, type PlanSession } from '../model/recentProviders';

// Let the existing rate and pricing choices stack when the labels need more room.
const SESSION_MATRIX_REFLOW = '@container @max-[11rem]:[&>.grid]:grid-cols-1';

const NO_TARIFF_VERSION_MESSAGE = 'No tariff version applies on the selected date';
/** Tells a refused save from a missing plan, which is an error on the same field. */
const SAVE_REFUSED_ERROR_TYPE = 'save_refused';

/**
 * Browser form values are kept as strings so react-hook-form can preserve
 * partially typed decimal input before validation converts it to domain data.
 */
const sessionSchema = z.object({
  /** Date-only input; converted to a Date when the session is prepared. */
  session_timestamp: z.string().min(1, 'Date is required'),
  /** Selected provider determines the available tariff options in plan mode. */
  provider_id: z.string(),
  /** Company or app that billed an ad-hoc session. */
  billing_provider_name: z.string(),
  session_mode: z.enum(['plan', 'ad_hoc']),
  /** Selected logical tariff resolves to a raw version on the chosen date. */
  logical_tariff_key: z.string().optional(),
  charging_type: z.enum(['AC', 'DC']),
  /** Ad-hoc type draft, independent from the plan-rate selection. */
  ad_hoc_charging_type: z.enum(['AC', 'DC']),
  pricing_mode: z.enum(['standard', 'roaming']),
  /** Required billed energy; accepts comma or period decimal separators. */
  kwh_billed: z.string().regex(/^\d+([,.]\d{1,4})?$/, 'Invalid kWh format'),
  /** Optional battery-added energy, useful when it differs from billed energy. */
  kwh_added: z.string().regex(/^\d+([,.]\d{1,4})?$/, 'Invalid kWh format').optional().or(z.literal('')),
  /** Starting state of charge as a whole-number percentage. */
  start_soc_percentage: z
    .string()
    .regex(/^$|^\d{1,3}$/, '0-100')
    .refine(v => {
      if (v === '') return true;
      const n = parseInt(v);
      return !isNaN(n) && n >= 0 && n <= 100;
    }, 'Must be 0-100'),
  /** Ending state of charge as a whole-number percentage. */
  end_soc_percentage: z
    .string()
    .regex(/^$|^\d{1,3}$/, '0-100')
    .refine(v => {
      if (v === '') return true;
      const n = parseInt(v);
      return !isNaN(n) && n >= 0 && n <= 100;
    }, 'Must be 0-100'),
  /** Optional odometer reading captured at the session date. */
  odometer_km: z.string().regex(/^\d*$/, 'Invalid number').optional(),
  /** Free-form notes for receipt details, charger notes, or trip context. */
  notes: z.string().optional(),
  cpo_name: z.string().optional(),
  ad_hoc_price_per_kwh: z.string().regex(/^$|^\d+([,.]\d{1,4})?$/, 'Invalid price format').optional(),
  ad_hoc_session_fee: z.string().optional().transform(parseOptionalFee),
  ad_hoc_receipt_url: z.string().url('Invalid URL').optional().or(z.literal('')),
  ad_hoc_other_fees: z.string().optional().transform(parseOptionalFee),
}).superRefine((values, ctx) => {
  const billedKwh = Number.parseFloat(values.kwh_billed.replace(',', '.'));
  if (!Number.isFinite(billedKwh) || billedKwh <= 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['kwh_billed'],
      message: 'Must be greater than 0',
    });
  }

  if (values.kwh_added) {
    const addedKwh = Number.parseFloat(values.kwh_added.replace(',', '.'));
    if (!Number.isFinite(addedKwh) || addedKwh < 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['kwh_added'],
        message: 'Must be 0 or greater',
      });
    }
  }

  if (values.start_soc_percentage && values.end_soc_percentage) {
    const startSoc = Number.parseInt(values.start_soc_percentage, 10);
    const endSoc = Number.parseInt(values.end_soc_percentage, 10);
    if (Number.isFinite(startSoc) && Number.isFinite(endSoc) && endSoc < startSoc) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['end_soc_percentage'],
        message: 'End SoC must be greater than or equal to Start SoC',
      });
    }
  }

  if (values.session_mode === 'plan') {
    if (!values.provider_id.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['provider_id'],
        message: 'Provider is required',
      });
    }

    if (!values.logical_tariff_key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['logical_tariff_key'],
        message: 'Plan is required',
      });
    }
    return;
  }

  for (const field of ['ad_hoc_session_fee', 'ad_hoc_other_fees'] as const) {
    const { error } = values[field];
    if (error) ctx.addIssue({ code: 'custom', path: [field], message: error });
  }

  if (!values.billing_provider_name.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['billing_provider_name'],
      message: 'Billing provider is required',
    });
  }

  if (!values.ad_hoc_price_per_kwh?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ad_hoc_price_per_kwh'],
      message: 'Price per kWh is required',
    });
  }
});

type SessionFormValues = z.input<typeof sessionSchema>;

type LegacySessionInitialValues = Partial<ChargingSession> & {
  tariff_id?: string;
  pricing_context?: ChargingSession['pricing_context'];
};

/** Today's calendar day where the user is, used to prefill a new session. */
function formatLocalToday(): string {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Calendar day of a stored session; session and tariff days are UTC. */
function formatUtcDateInputValue(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDateInputAsUtc(dateInput: string): Date {
  const [year, month, day] = dateInput.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function resolveSubmittedSessionTimestamp(
  dateInput: string,
  existingSession?: ChargingSession
): Date {
  if (
    existingSession
    && formatUtcDateInputValue(existingSession.session_timestamp) === dateInput
  ) {
    return existingSession.session_timestamp;
  }

  return parseDateInputAsUtc(dateInput);
}

function resolveInitialPricingSource(initialValues?: LegacySessionInitialValues): SessionFormValues['session_mode'] {
  if (initialValues?.session_mode) {
    return initialValues.session_mode;
  }
  if (initialValues?.pricing_context === 'ad_hoc') {
    return 'ad_hoc';
  }
  return 'plan';
}

function resolveInitialPricingMode(initialValues?: LegacySessionInitialValues): SessionFormValues['pricing_mode'] {
  if (resolveInitialPricingSource(initialValues) === 'ad_hoc') {
    return 'standard';
  }
  if (initialValues?.pricing_context != null) {
    return initialValues.pricing_context === 'roaming' ? 'roaming' : 'standard';
  }
  return 'standard';
}

function parseDecimalToCents(value?: string): number | undefined {
  if (!value?.trim()) return undefined;
  const normalized = value.replace(',', '.');
  const parsed = Number.parseFloat(normalized);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.round(parsed * 100);
}

function formatDecimalInputValue(value?: number): string {
  return value == null ? '' : value.toString().replace('.', ',');
}

function resolveInitialLogicalKey(
  initialValues: LegacySessionInitialValues | undefined,
  plans: ChargingPlan[]
): string {
  if (resolveInitialPricingSource(initialValues) === 'ad_hoc') {
    return '';
  }

  const rawPlanId = initialValues?.tariff_plan_id ?? initialValues?.tariff_id;
  if (!rawPlanId) {
    return '';
  }

  const plan = plans.find((candidate) => candidate.id === rawPlanId);
  return plan ? getLogicalTariffKey(plan) : `historical::${rawPlanId}`;
}

function resolvePlanSnapshotKwhPrice(
  plan: ChargingPlan,
  pricingMode: SessionFormValues['pricing_mode'],
  chargingType: SessionFormValues['charging_type']
): number {
  if (pricingMode === 'roaming') {
    const roamingPrice = chargingType === 'AC'
      ? plan.roaming_ac_price_per_kwh
      : plan.roaming_dc_price_per_kwh;
    if (roamingPrice == null) {
      throw new Error(`No matching roaming ${chargingType} price for selected charging plan`);
    }
    return roamingPrice;
  }

  const domesticPrice = chargingType === 'AC'
    ? plan.ac_price_per_kwh
    : plan.dc_price_per_kwh;
  if (domesticPrice == null) {
    throw new Error(`No matching domestic ${chargingType} price for selected charging plan`);
  }
  return domesticPrice;
}

function buildTariffPriceSnapshot(
  plan: ChargingPlan,
  providerName: string,
  pricingMode: SessionFormValues['pricing_mode'],
  chargingType: SessionFormValues['charging_type']
): TariffPriceSnapshot {
  return {
    label: `${providerName} ${plan.name}`,
    kWhPrice: resolvePlanSnapshotKwhPrice(plan, pricingMode, chargingType),
    sessionFee: plan.session_fee
  };
}

interface SessionFormProps {
  /** Persists the prepared session as a new session or as an edit. */
  onSubmit: (request: SaveSessionRequest) => Promise<void>;
  /** Closes the form without saving changes. */
  onCancel: () => void;
  /** Existing values used when editing a previously saved session. */
  initialValues?: Partial<ChargingSession>;
}

/**
 * Captures charging-session details and converts validated form strings into a
 * complete domain session.
 *
 * The form looks up the chosen provider and tariff before calling
 * {@link prepareSession}, ensuring saved sessions include price/name snapshots
 * as well as calculated total cost.
 */
export const SessionForm: React.FC<SessionFormProps> = ({ onSubmit, onCancel, initialValues }) => {
  const legacyInitialValues = initialValues as LegacySessionInitialValues | undefined;
  const { user, loading: isAuthLoading, ownerSignal } = useAuth();
  const { planVersions, isLoading: arePlansLoading } = useChargingPlans();
  const { providers, isLoading: areProvidersLoading } = useProviders();
  const { sessions, error: sessionHistoryError } = useSessions();
  const [pricingFeedback, setPricingFeedback] = React.useState<PricingFeedback | null>(null);
  const [committedOdometer, setCommittedOdometer] = React.useState(initialValues?.odometer_km?.toString() ?? '');
  const [detailsOpen, setDetailsOpen] = React.useState(
    () => initialValues?.kwh_added != null || Boolean(initialValues?.notes),
  );
  // The value and date whose first save was held back to show their warning.
  const [heldOdometerSave, setHeldOdometerSave] = React.useState<{ value: string; date: string } | null>(null);
  const detailsId = React.useId();
  const detailsLabelId = `${detailsId}-label`;
  const detailsDescriptionId = `${detailsId}-description`;
  const previousReadingId = React.useId();
  const odometerWarningId = React.useId();
  const ownerId = user?.id ?? null;
  const previousOwnerIdRef = React.useRef(ownerId ?? initialValues?.user_id ?? null);
  const headingRef = React.useRef<HTMLHeadingElement | null>(null);
  // Set by a refused save until the user changes the provider, date or pricing source. It
  // outlasts the error message, which the next validation can replace.
  const [refusedSave, setRefusedSave] = React.useState<{ formHadVersion: boolean } | null>(null);
  const hasUserChangedProviderRef = React.useRef(false);
  const hasUserChangedLogicalSelectionRef = React.useRef(false);
  // The last rate the user picked. A fallback does not set it, so returning to the receipt
  // can tell a forced rate from a chosen one.
  const chosenRateRef = React.useRef<ChargingRate | null>(null);
  // Key of the receipt's tariff as last seen. It changes when that version is deleted.
  const receiptTariffKeyRef = React.useRef('');
  const currentOwnerRef = React.useRef(ownerId);
  const currentAuthLoadingRef = React.useRef(isAuthLoading);
  const authGenerationRef = React.useRef<AbortController | null>(null);
  const ownerProviders = React.useMemo(
    () => ownerId ? providers.filter((provider) => provider.user_id === ownerId) : [],
    [ownerId, providers]
  );
  const ownerPlanVersions = React.useMemo(
    () => ownerId ? planVersions.filter((plan) => plan.user_id === ownerId) : [],
    [ownerId, planVersions]
  );

  const initialAdHocOtherFeesTotal = React.useMemo(() => {
    const items = initialValues?.ad_hoc_pricing?.otherFees;
    return items?.length ? items.reduce((sum, fee) => sum + fee.amount, 0) : undefined;
  }, [initialValues]);

  const {
    register,
    handleSubmit,
    control,
    setValue,
    getValues,
    setError,
    clearErrors,
    setFocus,
    formState: { errors, isSubmitting, submitCount },
  } = useForm<SessionFormValues, unknown, z.output<typeof sessionSchema>>({
    resolver: zodResolver(sessionSchema),
    defaultValues: {
      session_timestamp: initialValues?.session_timestamp 
        ? formatUtcDateInputValue(initialValues.session_timestamp)
        : formatLocalToday(),
      charging_type: (initialValues?.charging_type as SessionFormValues['charging_type']) || 'AC',
      ad_hoc_charging_type: resolveInitialPricingSource(legacyInitialValues) === 'ad_hoc'
        ? (initialValues?.charging_type as SessionFormValues['ad_hoc_charging_type']) || 'AC'
        : 'AC',
      session_mode: resolveInitialPricingSource(legacyInitialValues),
      pricing_mode: resolveInitialPricingMode(legacyInitialValues),
      start_soc_percentage: initialValues?.start_soc_percentage?.toString() || '',
      end_soc_percentage: initialValues?.end_soc_percentage?.toString() || '',
      provider_id: initialValues?.provider_id || '',
      billing_provider_name: initialValues?.session_mode === 'ad_hoc'
        ? initialValues.provider_name_snapshot
        : '',
      logical_tariff_key: '',
      kwh_billed: formatDecimalInputValue(initialValues?.kwh_billed),
      kwh_added: formatDecimalInputValue(initialValues?.kwh_added),
      odometer_km: initialValues?.odometer_km?.toString() || '',
      notes: initialValues?.notes || '',
      cpo_name: initialValues?.ad_hoc_pricing?.cpoName || '',
      ad_hoc_price_per_kwh: initialValues?.ad_hoc_pricing?.pricePerKwh != null
        ? (initialValues.ad_hoc_pricing.pricePerKwh / 100).toFixed(2).replace('.', ',')
        : '',
      ad_hoc_session_fee: initialValues?.ad_hoc_pricing?.pricePerSession != null
        ? (initialValues.ad_hoc_pricing.pricePerSession / 100).toFixed(2).replace('.', ',')
        : '',
      ad_hoc_receipt_url: initialValues?.ad_hoc_pricing?.receiptUrl ?? '',
      ad_hoc_other_fees: initialAdHocOtherFeesTotal != null
        ? (initialAdHocOtherFeesTotal / 100).toFixed(2).replace('.', ',')
        : '',
    },
  });

  const selectedProviderId = useWatch({ control, name: 'provider_id' });
  const selectedPricingSource = useWatch({ control, name: 'session_mode' });
  const selectedLogicalTariffKey = useWatch({ control, name: 'logical_tariff_key' });
  const selectedChargingType = useWatch({ control, name: 'charging_type' });
  const selectedPricingMode = useWatch({ control, name: 'pricing_mode' });
  const selectedSessionDate = useWatch({ control, name: 'session_timestamp' });
  const odometerInput = useWatch({ control, name: 'odometer_km' });
  const isEditMode = Boolean(initialValues?.id);
  const existingSession = isEditMode ? initialValues as ChargingSession : undefined;
  React.useLayoutEffect(() => {
    // A pending save can outlive this screen. Only a new auth state invalidates it.
    authGenerationRef.current?.abort();
    authGenerationRef.current = new AbortController();
  }, [ownerId, isAuthLoading]);

  React.useLayoutEffect(() => {
    currentAuthLoadingRef.current = isAuthLoading;
    if (isAuthLoading) {
      currentOwnerRef.current = null;
      return;
    }

    if (previousOwnerIdRef.current !== ownerId) {
      previousOwnerIdRef.current = ownerId;
      setPricingFeedback(null);
      setValue('provider_id', '', { shouldDirty: true });
      setValue('logical_tariff_key', '', { shouldDirty: true });
      clearErrors('logical_tariff_key');
    }
    currentOwnerRef.current = ownerId;
  }, [clearErrors, isAuthLoading, ownerId, setValue]);

  const closeActionLabel = isEditMode ? 'Close session editor' : 'Close new session form';
  const cancelActionLabel = isEditMode ? 'Discard changes' : 'Back to history';
  const pricingSourceLabel = selectedPricingSource === 'ad_hoc' ? 'Ad-Hoc' : 'Charging Plan';
  const isChargingPlanPricing = selectedPricingSource === 'plan';
  const isPlanEligibilityLoading = areProvidersLoading || arePlansLoading;
  const resolvedSelectedSessionDate = selectedSessionDate || formatLocalToday();
  const sessionDate = React.useMemo(() => parseUtcDateInput(resolvedSelectedSessionDate), [resolvedSelectedSessionDate]);
  const mayShowHistory = !isAuthLoading && ownerId !== null && (!existingSession || existingSession.user_id === ownerId);
  const odometerForGuidance = odometerInput === committedOdometer ? committedOdometer : '';
  const editId = existingSession?.id;
  const odometerGuidance = React.useMemo(
    () => mayShowHistory ? getSessionOdometerGuidance(sessions, sessionDate, odometerForGuidance, editId) : {},
    [mayShowHistory, sessions, sessionDate, odometerForGuidance, editId],
  );
  const odometerWarnings = odometerGuidance.warnings;
  const odometerDescribedBy = [
    odometerGuidance.previous ? previousReadingId : undefined,
    odometerWarnings ? odometerWarningId : undefined,
  ].filter(Boolean).join(' ') || undefined;
  const odometerRegistration = register('odometer_km');
  const isOdometerSaveHeld = heldOdometerSave !== null
    && heldOdometerSave.value === odometerInput
    && heldOdometerSave.date === resolvedSelectedSessionDate;
  const eligibleProviders = React.useMemo(() => ownerProviders.filter((provider) => (
    buildLogicalTariffs(
      ownerPlanVersions.filter((plan) => plan.provider_id === provider.id),
      sessionDate
    ).some((logicalTariff) => Boolean(logicalTariff.currentVersion))
  )), [ownerPlanVersions, ownerProviders, sessionDate]);
  const recentProviders = React.useMemo(() => {
    if (isEditMode || !isChargingPlanPricing || isPlanEligibilityLoading || isAuthLoading) return [];

    return getRecentProviders(sessions, eligibleProviders);
  }, [eligibleProviders, isAuthLoading, isChargingPlanPricing, isEditMode, isPlanEligibilityLoading, sessions]);
  const currentPlanEligibilityRef = React.useRef<{
    ownerId: string | null;
    providerId: string;
    isProviderEligible: boolean;
    logicalTariffKey: string;
    sessionDate: string;
    effectivePlanIds: string[];
    isLoading: boolean;
  }>({
    ownerId,
    providerId: '',
    isProviderEligible: false,
    logicalTariffKey: '',
    sessionDate: '',
    effectivePlanIds: [],
    isLoading: false,
  });
  const providerPlans = React.useMemo(
    () => ownerPlanVersions.filter(plan => plan.provider_id === selectedProviderId),
    [ownerPlanVersions, selectedProviderId]
  );
  const isOriginalSessionOwner = Boolean(
    existingSession && ownerId && existingSession.user_id === ownerId
  );
  const isForeignSession = Boolean(existingSession && !isOriginalSessionOwner);
  const logicalTariffsForProvider = React.useMemo(
    () => buildLogicalTariffs(providerPlans, sessionDate),
    [providerPlans, sessionDate]
  );
  React.useLayoutEffect(() => {
    currentPlanEligibilityRef.current = {
      ownerId,
      providerId: selectedProviderId ?? '',
      isProviderEligible: eligibleProviders.some((provider) => provider.id === selectedProviderId),
      logicalTariffKey: selectedLogicalTariffKey ?? '',
      sessionDate: resolvedSelectedSessionDate,
      effectivePlanIds: logicalTariffsForProvider.flatMap(
        (logicalTariff) => logicalTariff.currentVersion ? [logicalTariff.currentVersion.id] : []
      ),
      isLoading: arePlansLoading || areProvidersLoading,
    };
  }, [arePlansLoading, areProvidersLoading, eligibleProviders, logicalTariffsForProvider, ownerId, resolvedSelectedSessionDate, selectedLogicalTariffKey, selectedProviderId]);
  const initialLogicalKey = React.useMemo(
    () => resolveInitialLogicalKey(
      legacyInitialValues,
      ownerPlanVersions.filter((plan) => !plan.deleted_at)
    ),
    [legacyInitialValues, ownerPlanVersions]
  );
  const isUsingExistingProviderSelection = Boolean(
    existingSession && isOriginalSessionOwner && selectedProviderId === existingSession.provider_id
  );
  const hasHistoricalProviderFallback = Boolean(
    existingSession
    && isOriginalSessionOwner
    && !eligibleProviders.some((provider) => provider.id === existingSession.provider_id)
  );
  const noEligibleProvider = isChargingPlanPricing
    && !isPlanEligibilityLoading
    && eligibleProviders.length === 0
    && !hasHistoricalProviderFallback;
  const historicalLogicalTariffKey = existingSession?.tariff_plan_id
    ? `historical::${existingSession.tariff_plan_id}`
    : '';
  const hasHistoricalPlanFallback = Boolean(
    existingSession?.tariff_plan_id
    && isUsingExistingProviderSelection
    && !providerPlans.some((plan) => plan.id === existingSession.tariff_plan_id && !plan.deleted_at)
  );
  const selectedLogicalTariff = React.useMemo(
    () => logicalTariffsForProvider.find((logical) => logical.key === selectedLogicalTariffKey),
    [logicalTariffsForProvider, selectedLogicalTariffKey]
  );
  const effectivePlan = selectedLogicalTariff?.currentVersion ?? null;
  const isHistoricalLogicalSelection = Boolean(
    historicalLogicalTariffKey && selectedLogicalTariffKey === historicalLogicalTariffKey
  );
  const selectablePlanCount = logicalTariffsForProvider.length + (hasHistoricalPlanFallback ? 1 : 0);
  const saveRefusal = errors.logical_tariff_key?.type === SAVE_REFUSED_ERROR_TYPE
    ? errors.logical_tariff_key
    : undefined;
  // After a refusal the only remaining tariff is not selected automatically, so it must be
  // selectable. It stays so once chosen, because disabling a focused field drops the focus.
  const isOnlyPlanSelectable = refusedSave !== null
    && selectablePlanCount === 1
    && !isHistoricalLogicalSelection
    && !(selectedLogicalTariffKey && saveRefusal);
  const isPlanSelectDisabled = isPlanEligibilityLoading
    || (isChargingPlanPricing && selectablePlanCount <= 1 && !isOnlyPlanSelectable);
  const selectedChargingRate = toChargingRateValue(selectedChargingType, selectedPricingMode);
  /** Whether a selection still names the provider, tariff and day on the receipt. */
  const matchesReceipt = (providerId: string, logicalTariffKey: string | undefined, date: string) => Boolean(
    existingSession
    && isOriginalSessionOwner
    && providerId === existingSession.provider_id
    && logicalTariffKey === initialLogicalKey
    && date === formatUtcDateInputValue(existingSession.session_timestamp)
  );
  const isReceiptSelection = isChargingPlanPricing
    && matchesReceipt(selectedProviderId, selectedLogicalTariffKey, selectedSessionDate);
  const recordedRateValue = toChargingRateValue(
    existingSession?.charging_type ?? 'AC',
    resolveInitialPricingMode(legacyInitialValues),
  );
  const recordedPrice = existingSession && getRecordedPricePerKwh(existingSession);
  // While tariffs load, the recorded price would look as if it differed from the tariff.
  const isRecordedRateOffered = isReceiptSelection && !isPlanEligibilityLoading && recordedPrice != null;
  const planRateOptions = React.useMemo(
    () => buildChargingRateOptions(
      effectivePlan ?? undefined,
      isRecordedRateOffered ? { value: recordedRateValue, price: recordedPrice } : undefined,
    ),
    [effectivePlan, isRecordedRateOffered, recordedPrice, recordedRateValue]
  );
  const eligibleProviderName = eligibleProviders.find(provider => provider.id === selectedProviderId)?.name;
  const selectedProviderName = eligibleProviderName
    ?? (isUsingExistingProviderSelection ? existingSession?.provider_name_snapshot : undefined);
  const appliedPlanName = effectivePlan?.name
    ?? (isRecordedRateOffered ? existingSession?.charging_plan_name_snapshot : undefined);
  const appliedRate = planRateOptions.find(option => option.value === selectedChargingRate);
  const appliedPricing = appliedRate
    ? [selectedProviderName, appliedPlanName, appliedRate.label, appliedRate.secondaryLabel].filter(Boolean).join(', ') + '.'
    : '';
  const pricingMessage = pricingFeedback && !isPlanEligibilityLoading
    ? describePricingFeedback(pricingFeedback, {
      // Without the recorded rate, a provider that is only on the receipt has no tariff to offer.
      providerName: isRecordedRateOffered ? selectedProviderName : eligibleProviderName,
      planId: effectivePlan?.id,
      rate: selectedChargingRate,
      appliedPricing,
      noEligibleProvider,
    })
    : '';
  const logicalTariffGapMessage = (
    isChargingPlanPricing
    && Boolean(selectedLogicalTariffKey)
    && Boolean(selectedLogicalTariff)
    && !isHistoricalLogicalSelection
    && !effectivePlan
    // The recorded rate needs no tariff version.
    && !appliedRate
  )
    ? NO_TARIFF_VERSION_MESSAGE
    : undefined;
  const providerErrorId = errors.provider_id ? 'session-provider-error' : undefined;
  const planErrorId = errors.logical_tariff_key ? 'session-plan-error' : undefined;
  // A refusal moves focus to the provider when the plan cannot take it.
  const providerDescribedBy = [providerErrorId, saveRefusal && isPlanSelectDisabled ? planErrorId : undefined]
    .filter(Boolean).join(' ') || undefined;
  const planGapMessageId = !errors.logical_tariff_key && logicalTariffGapMessage
    ? 'session-plan-gap-message'
    : undefined;
  const planDescribedBy = [planErrorId, planGapMessageId].filter(Boolean).join(' ') || undefined;

  /** Shows that no version applies, whether the form or the save itself found out. */
  const refuseSave = () => {
    setRefusedSave({ formHadVersion: effectivePlan !== null });
    setError('logical_tariff_key', {
      type: SAVE_REFUSED_ERROR_TYPE,
      message: NO_TARIFF_VERSION_MESSAGE,
    });
  };

  const clearRefusalMessage = () => {
    if (saveRefusal) {
      clearErrors('logical_tariff_key');
    }
  };

  /**
   * Every control that changes pricing reports here, so no announcement outlives its input.
   * A refusal is dropped when the available tariffs change, hidden when only the choice does.
   */
  const changePricingInput = (refusal: 'drop' | 'hide' | 'keep', feedback: PricingFeedback | null = null) => {
    setPricingFeedback(feedback);
    if (refusal === 'drop') setRefusedSave(null);
    if (refusal !== 'keep') clearRefusalMessage();
  };

  /** An edit has to say when the next tariff cannot keep the rate that is selected now. */
  const tariffChangeFeedback: PricingFeedback | null = isEditMode
    ? { kind: 'tariff', previousRate: selectedChargingRate }
    : null;

  const applyRate = React.useCallback((rate: ChargingRate) => {
    setValue('charging_type', rate.chargingType, { shouldDirty: true });
    setValue('pricing_mode', rate.pricingMode, { shouldDirty: true });
  }, [setValue]);

  const selectRecentProvider = (session: PlanSession) => {
    const rememberedVersion = ownerPlanVersions.find(plan =>
      plan.id === session.tariff_plan_id && plan.provider_id === session.provider_id && !plan.deleted_at
    );
    const rememberedTariff = rememberedVersion && buildLogicalTariffs(
      ownerPlanVersions.filter(plan => plan.provider_id === session.provider_id),
      sessionDate
    ).find(tariff => tariff.key === getLogicalTariffKey(rememberedVersion));
    const applicableVersion = rememberedTariff?.currentVersion;

    clearErrors(['provider_id', 'logical_tariff_key']);
    hasUserChangedProviderRef.current = true;
    setValue('provider_id', session.provider_id, { shouldDirty: true });

    if (!rememberedTariff || !applicableVersion) {
      setValue('logical_tariff_key', '', { shouldDirty: true });
      changePricingInput('drop', { kind: 'recent', fallback: 'tariff' });
      return;
    }

    const rememberedRate = parseChargingRateValue(
      toChargingRateValue(session.charging_type, session.pricing_context ?? 'standard')
    );
    const hasRememberedRate = rememberedRate.getPrice(applicableVersion) != null;
    const rate = hasRememberedRate ? rememberedRate : findFirstPricedRate(applicableVersion);

    setValue('logical_tariff_key', rememberedTariff.key, { shouldDirty: true });
    if (rate) applyRate(rate);
    changePricingInput('drop', { kind: 'recent', fallback: hasRememberedRate ? null : 'rate' });
  };

  // Tariff data can close a gap that the form saw itself. If the form had a version when the
  // save was refused, its data was outdated and must not clear the message.
  const hasGapClosed = Boolean(saveRefusal && refusedSave && !refusedSave.formHadVersion && effectivePlan);
  React.useEffect(() => {
    if (hasGapClosed) {
      clearErrors('logical_tariff_key');
    }
  }, [clearErrors, hasGapClosed]);

  const focusedRefusalRef = React.useRef<typeof saveRefusal>(undefined);
  React.useLayoutEffect(() => {
    if (!saveRefusal) {
      return;
    }

    // The live tariff data can disable the focused plan later. Focus follows then, but
    // stays put if the user has already moved to another field.
    const activeElement = document.activeElement;
    const hasLostFocus = !activeElement
      || activeElement === document.body
      || activeElement.id === 'logical_tariff_key';
    if (focusedRefusalRef.current === saveRefusal && !hasLostFocus) {
      return;
    }

    focusedRefusalRef.current = saveRefusal;
    setFocus(isPlanSelectDisabled ? 'provider_id' : 'logical_tariff_key');
  }, [isPlanSelectDisabled, saveRefusal, setFocus]);

  // Layout effects select the tariff in the same step that enables Save. Later, a quick
  // save would be refused although the form already shows the tariff.
  React.useLayoutEffect(() => {
    if (isForeignSession) {
      if (getValues('provider_id')) {
        setValue('provider_id', '', { shouldDirty: true });
      }
      if (getValues('logical_tariff_key')) {
        setValue('logical_tariff_key', '', { shouldDirty: true });
      }
      return;
    }

    if (selectedPricingSource === 'ad_hoc') {
      return;
    }

    const currentLogicalKey = getValues('logical_tariff_key');

    if (!selectedProviderId) {
      if (currentLogicalKey) {
        setValue('logical_tariff_key', '');
      }
      return;
    }

    if (areProvidersLoading || arePlansLoading) {
      return;
    }

    const providerRemainsEligible = eligibleProviders.some((provider) => provider.id === selectedProviderId);
    const isOriginalProvider = Boolean(
      existingSession
      && isOriginalSessionOwner
      && selectedProviderId === existingSession.provider_id
    );
    if (!providerRemainsEligible && !isOriginalProvider) {
      setValue('provider_id', '', { shouldDirty: true });
      if (currentLogicalKey) {
        setValue('logical_tariff_key', '', { shouldDirty: true });
      }
      return;
    }

    const currentLogicalTariffStillValid = logicalTariffsForProvider.some(
      (logicalTariff) => logicalTariff.key === currentLogicalKey
    );
    // A tariff deleted while the form is open must not move the receipt to another price. On
    // another date, a remaining version stays selected until the date on the receipt returns.
    const isReceiptDate = Boolean(
      existingSession && selectedSessionDate === formatUtcDateInputValue(existingSession.session_timestamp)
    );
    if (isOriginalProvider && (isReceiptDate || !currentLogicalTariffStillValid)) {
      const previousReceiptKey = receiptTariffKeyRef.current;
      receiptTariffKeyRef.current = initialLogicalKey;
      if (currentLogicalKey && currentLogicalKey === previousReceiptKey && currentLogicalKey !== initialLogicalKey) {
        setValue('logical_tariff_key', initialLogicalKey);
        return;
      }
    }

    const isPersistedHistoricalSelection = hasHistoricalPlanFallback
      && historicalLogicalTariffKey === currentLogicalKey;
    if (currentLogicalTariffStillValid || isPersistedHistoricalSelection) {
      return;
    }

    // A tariff that disappears around a save must not be replaced by another price unnoticed.
    const canSelectTariff = !isSubmitting && !refusedSave;
    // Coming back to the provider on the receipt selects its deleted tariff, not another price.
    if (canSelectTariff && hasHistoricalPlanFallback) {
      setValue('logical_tariff_key', historicalLogicalTariffKey, { shouldDirty: true });
      return;
    }

    if (canSelectTariff && logicalTariffsForProvider.length === 1 && providerRemainsEligible) {
      setValue('logical_tariff_key', logicalTariffsForProvider[0].key, { shouldDirty: true });
      return;
    }

    if (currentLogicalKey) {
      setValue('logical_tariff_key', '');
    }
  }, [
    arePlansLoading,
    areProvidersLoading,
    eligibleProviders,
    existingSession,
    getValues,
    initialLogicalKey,
    isForeignSession,
    isOriginalSessionOwner,
    isSubmitting,
    logicalTariffsForProvider,
    refusedSave,
    selectedLogicalTariffKey,
    selectedPricingSource,
    selectedProviderId,
    selectedSessionDate,
    historicalLogicalTariffKey,
    hasHistoricalPlanFallback,
    setValue,
  ]);

  React.useLayoutEffect(() => {
    if (selectedPricingSource !== 'plan') {
      return;
    }

    const initialProviderId = legacyInitialValues?.provider_id;
    const initialRawPlanId = legacyInitialValues?.tariff_plan_id ?? legacyInitialValues?.tariff_id;
    if (!initialProviderId || !initialRawPlanId) {
      return;
    }

    if (getValues('provider_id') !== initialProviderId) {
      return;
    }

    if (hasUserChangedProviderRef.current || hasUserChangedLogicalSelectionRef.current) {
      return;
    }

    const currentLogicalKey = getValues('logical_tariff_key');
    if (
      currentLogicalKey
      && !['', `historical::${initialRawPlanId}`, initialLogicalKey].includes(currentLogicalKey)
    ) {
      return;
    }

    if (currentLogicalKey !== initialLogicalKey) {
      setValue('logical_tariff_key', initialLogicalKey, { shouldDirty: false });
    }
  }, [
    getValues,
    initialLogicalKey,
    legacyInitialValues,
    selectedPricingSource,
    setValue,
  ]);

  React.useLayoutEffect(() => {
    if (selectedPricingSource !== 'plan') {
      return;
    }

    if (isReceiptSelection) {
      // The recorded rate stays even if the tariff has no price for it. A rate the user chose
      // comes first, and is not replaced unnoticed when the whole tariff is gone.
      const chosenRate = chosenRateRef.current;
      if (chosenRate && effectivePlan && chosenRate.getPrice(effectivePlan) != null) {
        applyRate(chosenRate);
      } else if (!chosenRate || chosenRate.value === recordedRateValue || effectivePlan) {
        applyRate(parseChargingRateValue(recordedRateValue));
      }
      return;
    }

    if (!effectivePlan) {
      return;
    }

    const currentOption = parseChargingRateValue(
      toChargingRateValue(getValues('charging_type'), getValues('pricing_mode'))
    );
    if (currentOption.getPrice(effectivePlan) != null) {
      return;
    }

    const nextRate = findFirstPricedRate(effectivePlan);
    if (nextRate) applyRate(nextRate);
  }, [applyRate, effectivePlan, getValues, isReceiptSelection, recordedRateValue, selectedPricingSource]);

  React.useLayoutEffect(() => {
    const heading = headingRef.current;
    if (!heading) {
      return;
    }

    heading.scrollIntoView({ block: 'start', behavior: 'auto' });
    heading.focus({ preventScroll: true });
  }, []);

  // Native focus scrolling can leave a newly revealed field or fee behind the header.
  React.useEffect(() => {
    if (!submitCount) return;
    const field = document.activeElement;
    if (field instanceof HTMLInputElement
      && (field.name === 'ad_hoc_session_fee' || field.name === 'ad_hoc_other_fees' || field.name === 'kwh_added')
      && field.getAttribute('aria-invalid') === 'true'
    ) {
      field.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
  }, [submitCount]);

  // A single-line input strips newlines before validation, turning "1\n2" into "12".
  const handleFeePaste = (
    event: React.ClipboardEvent<HTMLInputElement>,
    field: 'ad_hoc_session_fee' | 'ad_hoc_other_fees'
  ) => {
    const text = event.clipboardData.getData('text/plain');
    if (!/[\r\n]/.test(text)) return;

    event.preventDefault();
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    const visible = text.replace(/\r\n?|\n/g, '↵');
    const next = value.slice(0, selectionStart ?? value.length) + visible + value.slice(selectionEnd ?? value.length);
    setValue(field, next, { shouldDirty: true, shouldValidate: true });
  };

  const handleFormSubmit = async (values: z.output<typeof sessionSchema>, signal: AbortSignal) => {
    clearErrors('root.submit');
    clearErrors('billing_provider_name');

    try {
      // A session must belong to the active user; unauthenticated renders should
      // not be able to create orphaned local records.
      if (isAuthLoading || currentAuthLoadingRef.current) {
        setError('root.submit', {
          type: 'manual',
          message: 'Wait for account loading to finish before saving this session.',
        });
        return;
      }

      if (signal.aborted) {
        setError('root.submit', {
          type: 'manual',
          message: 'The active account changed while this session was being validated. Review it before saving.',
        });
        return;
      }

      if (!user || currentOwnerRef.current !== user.id
        || (existingSession && existingSession.user_id !== user.id)
        || (values.session_mode === 'plan' && (isPlanEligibilityLoading || currentPlanEligibilityRef.current.isLoading))
      ) {
        setError('root.submit', {
          type: 'manual',
          message: values.session_mode === 'plan'
            && (isPlanEligibilityLoading || currentPlanEligibilityRef.current.isLoading)
            ? 'Wait for providers and tariffs to finish loading before saving this session.'
            : 'The active account changed. Review this session before saving.',
        });
        return;
      }

      const sessionTimestamp = resolveSubmittedSessionTimestamp(
        values.session_timestamp,
        existingSession
      );

      // Convert browser-friendly strings into the numeric domain fields expected
      // by prepareSession. Decimal fields accept both German and English input.
      const sessionBase = {
        user_id: user.id,
        session_timestamp: sessionTimestamp,
        charging_type: values.session_mode === 'ad_hoc'
          ? values.ad_hoc_charging_type
          : values.charging_type,
        kwh_billed: parseFloat(values.kwh_billed.replace(',', '.')),
        kwh_added: values.kwh_added ? parseFloat(values.kwh_added.replace(',', '.')) : undefined,
        start_soc_percentage: values.start_soc_percentage ? parseInt(values.start_soc_percentage) : undefined,
        end_soc_percentage: values.end_soc_percentage ? parseInt(values.end_soc_percentage) : undefined,
        odometer_km: values.odometer_km ? parseInt(values.odometer_km) : undefined,
        notes: values.notes,
      };

      const providerId = values.provider_id;
      const mode = existingSession ? 'edit' : 'new';

      if (values.session_mode === 'plan') {
        if (!providerId) return;
        if (!values.logical_tariff_key) {
          setError('logical_tariff_key', {
            type: 'manual',
            message: 'Plan is required',
          });
          return;
        }

        const tariffDate = parseDateInputAsUtc(values.session_timestamp);
        const planIdentityIsUnchanged = matchesReceipt(providerId, values.logical_tariff_key, values.session_timestamp)
          && toChargingRateValue(values.charging_type, values.pricing_mode) === recordedRateValue;
        const planInput = {
          ...sessionBase,
          provider_id: providerId,
          session_mode: 'plan' as const,
          pricing_context: values.pricing_mode,
        };

        if (existingSession && planIdentityIsUnchanged) {
          await onSubmit({
            session: prepareSessionEdit(existingSession, {
              ...planInput,
              tariff_plan_id: existingSession.tariff_plan_id!,
              plan_selection_id: existingSession.plan_selection_id,
              price_snapshot: existingSession.price_snapshot,
            }),
            mode,
            signal,
          });
          return;
        }

        const submittedProvider = ownerProviders.find((candidate) => candidate.id === providerId);
        const submittedLogicalTariff = buildLogicalTariffs(
          ownerPlanVersions.filter((plan) => plan.provider_id === providerId),
          tariffDate
        ).find((logicalTariff) => logicalTariff.key === values.logical_tariff_key);
        const submittedEffectivePlan = submittedLogicalTariff?.currentVersion ?? null;
        if (!eligibleProviders.some((provider) => provider.id === providerId) || !submittedEffectivePlan) {
          refuseSave();
          return;
        }

        const provider = submittedProvider;
        if (!provider) {
          throw new Error('Select an active provider and charging plan to change historical pricing');
        }

        const snapshot = buildTariffPriceSnapshot(
          submittedEffectivePlan,
          provider.name,
          values.pricing_mode,
          values.charging_type
        );
        // Validation is asynchronous, so the tariffs can have changed since the render that
        // this handler belongs to. Account changes and loading were already checked above.
        const latestEligibility = currentPlanEligibilityRef.current;
        if (
          latestEligibility.ownerId !== user.id
          || latestEligibility.providerId !== providerId
          || !latestEligibility.isProviderEligible
          || latestEligibility.logicalTariffKey !== values.logical_tariff_key
          || latestEligibility.sessionDate !== values.session_timestamp
          || !latestEligibility.effectivePlanIds.includes(submittedEffectivePlan.id)
        ) {
          refuseSave();
          return;
        }
        const input = {
          ...planInput,
          tariff_plan_id: submittedEffectivePlan.id,
          price_snapshot: snapshot,
        };
        const session = existingSession
          ? prepareSessionEdit(existingSession, input, submittedEffectivePlan, provider)
          : prepareSession(input, submittedEffectivePlan, provider);
        await onSubmit({ session, mode, signal });
        return;
      }

      const pricePerKwh = parseDecimalToCents(values.ad_hoc_price_per_kwh);
      if (pricePerKwh == null) {
        return;
      }
      const sessionFee = values.ad_hoc_session_fee.cents;
      const otherFeesAmount = values.ad_hoc_other_fees.cents;
      const shouldPreserveExistingOtherFees = existingSession?.session_mode === 'ad_hoc'
        && otherFeesAmount === initialAdHocOtherFeesTotal;
      const otherFees = shouldPreserveExistingOtherFees
        ? existingSession.ad_hoc_pricing?.otherFees
        : otherFeesAmount == null
          ? undefined
          : [{ label: 'Other fees', amount: otherFeesAmount }];
      const input = {
        ...sessionBase,
        session_mode: 'ad_hoc' as const,
        tariff_plan_id: null,
        plan_selection_id: null,
        billing_provider_name: values.billing_provider_name,
        cpo_name: values.cpo_name,
        price_snapshot: {
          label: 'Ad-Hoc',
          kWhPrice: pricePerKwh,
          sessionFee: sessionFee,
          blockingFee: otherFeesAmount,
        },
        pricing_context: 'ad_hoc' as const,
        ad_hoc_pricing: {
          pricePerKwh,
          pricePerSession: sessionFee,
          receiptUrl: values.ad_hoc_receipt_url || null,
          notes: existingSession?.session_mode === 'ad_hoc' && values.notes === (existingSession.notes ?? '')
            ? existingSession.ad_hoc_pricing.notes
            : values.notes || null,
          otherFees,
        },
      };
      const session = existingSession
        ? prepareSessionEdit(existingSession, input)
        : prepareSession(input);
      if (session.total_cost > MAX_SESSION_CENTS) {
        const field = otherFeesAmount ? 'ad_hoc_other_fees'
          : sessionFee ? 'ad_hoc_session_fee' : 'ad_hoc_price_per_kwh';
        setError(field, {
          type: 'max',
          message: 'Receipt total exceeds 21.474.836,47 €. Check the amounts and decimal separators (for example 5,00).',
        }, { shouldFocus: true });
        return;
      }
      await onSubmit({ session, mode, signal });
    } catch (error) {
      if (signal.aborted) {
        setError('root.submit', {
          type: 'manual',
          message: 'The active account changed. Review this session before saving.',
        });
        return;
      }

      if (error instanceof AdHocTariffConflictError) {
        setError('billing_provider_name', {
          type: 'server',
          message: isEditMode
            ? 'A saved tariff applies on the selected date. Keep the original billing provider and date, or cancel and create a Charging Plan session.'
            : 'A saved tariff applies on the selected date. Use Charging Plan pricing instead.',
        }, { shouldFocus: true });
        return;
      }

      if (error instanceof TariffVersionUnavailableError) {
        refuseSave();
        return;
      }

      const message = error instanceof Error ? error.message : 'Unable to save session. Please try again.';
      setError('root.submit', {
        type: 'server',
        message,
      });
    }
  };

  /**
   * Holds a save once when its odometer warning was not on screen yet, as after pressing
   * Enter or tapping Save straight from the field. Saving again keeps the value.
   */
  const holdForUnseenWarning = (values: z.output<typeof sessionSchema>, shownWarnings: string) => {
    const value = values.odometer_km ?? '';
    const warnings = mayShowHistory
      ? getSessionOdometerGuidance(sessions, parseUtcDateInput(values.session_timestamp), value, editId).warnings
      : undefined;
    if (!warnings || warnings.join() === shownWarnings) return false;

    // Render the warning before focus moves to the field that it describes.
    flushSync(() => {
      setCommittedOdometer(value);
      setHeldOdometerSave({ value, date: values.session_timestamp });
    });
    setFocus('odometer_km');
    document.activeElement?.scrollIntoView({ block: 'center', behavior: 'instant' });
    return true;
  };

  const submitForm = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const signal = ownerSignal ?? authGenerationRef.current?.signal;
    if (!signal) return;
    // Read now: validation is asynchronous and can render in between.
    const shownWarnings = odometerWarnings?.join() ?? '';

    void handleSubmit(
      async values => {
        if (!holdForUnseenWarning(values, shownWarnings)) await handleFormSubmit(values, signal);
      },
      invalid => {
        if (invalid.kwh_added && !detailsOpen) {
          // Reveal the input before the form library focuses the first invalid field.
          flushSync(() => setDetailsOpen(true));
        }
      },
    )(event);
  };

  return (
    <Slab padding="none" className="p-[clamp(16px,5vw,32px)]">
      <div className="flex items-center justify-between mb-8">
        <div className="flex flex-col">
          <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-primary">
            {initialValues?.id ? 'Edit Session' : 'New Session'}
          </h1>
          <p className="text-sm text-secondary mt-1">
            <span className="text-primary font-medium" aria-hidden="true">*</span> Required fields
          </p>
        </div>
        <button
          onClick={onCancel}
          className="p-2 text-secondary/40 hover:text-secondary rounded-full hover:bg-secondary/10 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"
          aria-label={closeActionLabel}
        >
          <X className="w-6 h-6" />
        </button>
      </div>

      <form onSubmit={submitForm} className="space-y-8" noValidate>
        {errors.root?.submit?.message && (
          <p role="alert" className="text-sm text-red-500 font-medium">
            {errors.root.submit.message}
          </p>
        )}
        <input type="hidden" {...register('charging_type')} />
        <input type="hidden" {...register('pricing_mode')} />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          <Controller
            name="session_timestamp"
            control={control}
            render={({ field }) => (
              <DatePicker
                label="Date"
                value={field.value}
                onChange={(value) => {
                  if (value === field.value) return;
                  changePricingInput('drop', isChargingPlanPricing && selectedProviderName ? {
                    kind: 'date',
                    providerName: selectedProviderName,
                    previousPlanId: effectivePlan?.id,
                    previousPricing: appliedPricing,
                  } : null);
                  field.onChange(value);
                }}
                required
                requiredIndicator
                error={errors.session_timestamp?.message}
              />
            )}
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          {/* Pricing source */}
          {isEditMode ? (
            <div className="flex flex-col">
              <span className="text-[13px] font-medium text-secondary uppercase tracking-wider mb-1">
                Pricing Source
              </span>
              <div className="min-h-[44px] border-b border-secondary/20 py-2 text-xl font-medium text-primary">
                {pricingSourceLabel}
              </div>
            </div>
          ) : (
            <Controller
              name="session_mode"
              control={control}
              render={({ field }) => (
                <TactileMatrix
                  label="Pricing Source"
                  className={SESSION_MATRIX_REFLOW}
                  value={field.value}
                  onChange={(value) => {
                    if (value === field.value) return;
                    changePricingInput('drop');
                    field.onChange(value);
                  }}
                  options={[
                    { label: 'Charging Plan', value: 'plan' },
                    { label: 'Ad-Hoc', value: 'ad_hoc' },
                  ]}
                />
              )}
            />
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
          {selectedPricingSource === 'plan' ? (
            <>
              {recentProviders.length > 0 && (
                <div role="group" aria-labelledby="session-recent-providers" className="-mb-4 min-w-0 lg:col-span-2">
                  <p id="session-recent-providers" className="mb-2 text-sm font-medium uppercase tracking-wide text-slab-secondary">
                    Recent providers
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {recentProviders.map(({ provider, session }) => (
                      <button
                        key={provider.id}
                        type="button"
                        onClick={() => selectRecentProvider(session)}
                        className="min-h-[44px] min-w-[44px] basis-[max(8em,calc(50%-0.25rem))] grow rounded-xl border border-slab-border bg-secondary/10 px-3 py-2 text-start text-sm font-medium text-primary [overflow-wrap:anywhere] active:bg-secondary/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent lg:grow-0 lg:basis-[9em]"
                      >
                        {provider.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {/* Provider */}
              <div className="flex flex-col">
                <label htmlFor="provider_id" className="text-[13px] font-medium text-secondary uppercase tracking-wider mb-1">
                  Provider <span className="text-primary" aria-hidden="true">*</span>
                </label>
                {isPlanEligibilityLoading && (
                  <p role="status" className="mb-1 text-sm text-secondary">Loading providers and tariffs…</p>
                )}
                {noEligibleProvider && pricingFeedback?.kind !== 'date' && (
                  <p role="status" className="mb-1 text-sm text-secondary">No providers have a tariff for this date.</p>
                )}
                <Controller
                  name="provider_id"
                  control={control}
                  render={({ field }) => (
                    <select
                      id="provider_id"
                      {...field}
                      disabled={isPlanEligibilityLoading}
                      onChange={(event) => {
                        hasUserChangedProviderRef.current = true;
                        changePricingInput('drop', tariffChangeFeedback);
                        field.onChange(event);
                      }}
                      required
                      aria-required="true"
                      aria-invalid={errors.provider_id ? 'true' : 'false'}
                      aria-describedby={providerDescribedBy}
                      className={`w-full px-0 py-2 border-b border-secondary/20 focus:border-accent outline-none bg-transparent text-xl font-medium min-h-[44px] transition-colors ${
                        selectedProviderId ? 'text-primary' : 'text-primary/70'
                      }`}
                    >
                      <option value="">Select Provider</option>
                      {isPlanEligibilityLoading
                        && selectedProviderId
                        && !eligibleProviders.some((provider) => provider.id === selectedProviderId)
                        && !hasHistoricalProviderFallback && (
                        <option value={selectedProviderId}>Loading selected provider…</option>
                      )}
                      {hasHistoricalProviderFallback && existingSession && (
                          <option value={existingSession.provider_id ?? undefined}>
                          {existingSession.provider_name_snapshot}
                        </option>
                      )}
                      {eligibleProviders.map(p => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  )}
                />
                {errors.provider_id && (
                  <p id={providerErrorId} className="text-sm text-red-500 font-medium mt-1.5">{errors.provider_id.message}</p>
                )}
              </div>

              {/* Plan */}
              <div className="flex flex-col">
                <label htmlFor="logical_tariff_key" className="text-[13px] font-medium text-secondary uppercase tracking-wider mb-1">
                  Plan <span className="text-primary" aria-hidden="true">*</span>
                </label>
                <Controller
                  name="logical_tariff_key"
                  control={control}
                  render={({ field }) => (
                    <select
                      id="logical_tariff_key"
                      {...field}
                      disabled={isPlanSelectDisabled}
                      onChange={(event) => {
                        hasUserChangedLogicalSelectionRef.current = true;
                        changePricingInput('hide', tariffChangeFeedback);
                        field.onChange(event);
                      }}
                      required={isChargingPlanPricing}
                      aria-required={isChargingPlanPricing ? 'true' : 'false'}
                      aria-invalid={errors.logical_tariff_key ? 'true' : 'false'}
                      aria-describedby={planDescribedBy}
                      className={`w-full px-0 py-2 border-b border-secondary/20 focus:border-accent outline-none bg-transparent text-xl font-medium min-h-[44px] transition-colors disabled:cursor-not-allowed ${
                        selectedLogicalTariffKey ? 'text-primary' : 'text-primary/70 disabled:text-slab-secondary'
                      }`}
                    >
                      <option
                        value=""
                        disabled={Boolean(selectedProviderId && selectablePlanCount > 0)}
                      >
                        Select Plan
                      </option>
                      {isPlanEligibilityLoading
                        && selectedLogicalTariffKey
                        && !logicalTariffsForProvider.some((logicalTariff) => logicalTariff.key === selectedLogicalTariffKey)
                        && !hasHistoricalPlanFallback && (
                        <option value={selectedLogicalTariffKey}>Loading selected plan…</option>
                      )}
                      {hasHistoricalPlanFallback && historicalLogicalTariffKey && (
                        <option value={historicalLogicalTariffKey}>
                          {existingSession?.charging_plan_name_snapshot
                            ?? existingSession?.price_snapshot?.label
                            ?? 'Historical Plan'}
                        </option>
                      )}
                      {logicalTariffsForProvider.map((logicalTariff) => (
                        <option key={logicalTariff.key} value={logicalTariff.key}>
                          {logicalTariff.name || 'Unnamed tariff'}
                        </option>
                      ))}
                    </select>
                  )}
                />
                {errors.logical_tariff_key && (
                  <p id={planErrorId} className="text-sm text-red-500 font-medium mt-1.5">{errors.logical_tariff_key.message}</p>
                )}
                {!errors.logical_tariff_key && logicalTariffGapMessage && (
                  <p id={planGapMessageId} className="text-sm text-red-500 font-medium mt-1.5">{logicalTariffGapMessage}</p>
                )}
              </div>

              {planRateOptions.length > 0 && (
                <TactileMatrix
                  label="Charging Rate"
                  className={`lg:col-span-2 ${SESSION_MATRIX_REFLOW}`}
                  // An empty value keeps the group reachable by keyboard when the chosen rate is gone.
                  value={appliedRate?.value ?? ''}
                  onChange={(value) => {
                    const rate = parseChargingRateValue(value);
                    chosenRateRef.current = rate;
                    // Going back to the recorded rate resolves a refusal, because it needs no tariff.
                    changePricingInput(isRecordedRateOffered && rate.value === recordedRateValue ? 'hide' : 'keep');
                    applyRate(rate);
                  }}
                  options={planRateOptions}
                />
              )}
              <p
                role="status"
                aria-label="Pricing selection"
                aria-atomic="true"
                className={pricingMessage ? '-mt-4 text-sm text-slab-secondary [overflow-wrap:anywhere] lg:col-span-2' : 'sr-only'}
              >
                {pricingMessage}
              </p>
            </>
          ) : (
            <>
              <AdHocIdentityFields
                billingProviderRegistration={register('billing_provider_name')}
                billingProviderError={errors.billing_provider_name?.message}
                cpoRegistration={register('cpo_name')}
              />
              <Controller
                name="ad_hoc_charging_type"
                control={control}
                render={({ field }) => (
                  <TactileMatrix
                    label="Charging Type"
                    className={`lg:col-span-2 ${SESSION_MATRIX_REFLOW}`}
                    value={field.value}
                    onChange={field.onChange}
                    required
                    requiredIndicator
                    options={[
                      { label: 'AC', value: 'AC' },
                      { label: 'DC', value: 'DC' },
                    ]}
                  />
                )}
              />
            </>
          )}
        </div>

        {selectedPricingSource === 'ad_hoc' && (
          <div className="flex flex-col gap-8">
            <ThinInput
              label="Price per kWh"
              requiredIndicator
              required
              aria-required="true"
              unit="EUR"
              type="text"
              inputMode="decimal"
              placeholder="0,00"
              {...register('ad_hoc_price_per_kwh')}
              error={errors.ad_hoc_price_per_kwh?.message}
            />
            <ThinInput
              label="Session fee"
              unit="EUR"
              type="text"
              inputMode="decimal"
              placeholder="0,00"
              className="min-h-[44px]"
              {...register('ad_hoc_session_fee')}
              onPaste={event => handleFeePaste(event, 'ad_hoc_session_fee')}
              error={errors.ad_hoc_session_fee?.message}
            />
            <ThinInput
              label="Receipt URL"
              type="url"
              placeholder="https://..."
              {...register('ad_hoc_receipt_url')}
              error={errors.ad_hoc_receipt_url?.message}
            />
            <ThinInput
              label="Other fees"
              unit="EUR"
              type="text"
              inputMode="decimal"
              placeholder="0,00"
              className="min-h-[44px]"
              {...register('ad_hoc_other_fees')}
              onPaste={event => handleFeePaste(event, 'ad_hoc_other_fees')}
              error={errors.ad_hoc_other_fees?.message}
            />
          </div>
        )}

        <div className="flex flex-col gap-8">
          {/* kWh Billed */}
          <ThinInput
            label="kWh Billed"
            requiredIndicator
            required
            aria-required="true"
            unit="kWh"
            type="text"
            inputMode="decimal"
            placeholder="0,00"
            className="min-h-[44px]"
            {...register('kwh_billed')}
            error={errors.kwh_billed?.message}
          />

          <div className="min-w-0">
            <ThinInput
              label="Odometer"
              unit="km"
              type="text"
              inputMode="numeric"
              className="min-h-[44px]"
              {...odometerRegistration}
              onKeyDown={event => {
                // A held Enter key must not confirm a warning as soon as it appears.
                if (event.key === 'Enter' && event.repeat) event.preventDefault();
              }}
              onBlur={event => {
                setCommittedOdometer(event.currentTarget.value);
                void odometerRegistration.onBlur(event);
              }}
              aria-describedby={odometerDescribedBy}
              error={errors.odometer_km?.message}
            />
            {odometerGuidance.previous && (
              <p id={previousReadingId} className="mt-1.5 text-sm text-slab-secondary">
                Previous reading: {odometerGuidance.previous}
              </p>
            )}
            {mayShowHistory && sessionHistoryError !== null && (
              <p className="mt-1.5 text-sm text-slab-secondary">Session history is unavailable.</p>
            )}
            <p
              id={odometerWarningId}
              role="status"
              aria-label="Odometer warning"
              aria-atomic="true"
              className={odometerWarnings ? 'mt-1.5 text-sm text-(--feedback-warning-foreground)' : 'sr-only'}
            >
              {odometerWarnings?.map(warning => <span key={warning} className="block">{warning} </span>)}
              {odometerWarnings && isOdometerSaveHeld && <span className="block">Not saved yet. Save again to keep this value.</span>}
            </p>
          </div>

          {/* Start SoC */}
          <ThinInput
            label="Start SoC"
            unit="%"
            type="text"
            inputMode="numeric"
            placeholder="20"
            className="min-h-[44px]"
            {...register('start_soc_percentage')}
            error={errors.start_soc_percentage?.message}
          />

          {/* End SoC */}
          <ThinInput
            label="End SoC"
            unit="%"
            type="text"
            inputMode="numeric"
            placeholder="80"
            className="min-h-[44px]"
            {...register('end_soc_percentage')}
            error={errors.end_soc_percentage?.message}
          />
        </div>

        <div className="min-w-0">
          <button
            type="button"
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            aria-labelledby={detailsLabelId}
            aria-describedby={detailsDescriptionId}
            onClick={() => setDetailsOpen(open => !open)}
            className="flex min-h-[44px] w-full items-center justify-between gap-[12px] rounded-xl border border-slab-border bg-secondary/10 px-[12px] py-2 text-start active:bg-secondary/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span id={detailsLabelId} className="block font-medium text-primary">More details</span>
              <span id={detailsDescriptionId} className="block text-sm text-slab-secondary">kWh Added and Notes</span>
            </span>
            <ChevronDown aria-hidden="true" className={`size-[20px] shrink-0 text-slab-secondary ${detailsOpen ? 'rotate-180' : ''}`} />
          </button>

          <div id={detailsId} hidden={!detailsOpen} className="mt-6 space-y-6">
            <ThinInput
              label="kWh Added"
              unit="kWh"
              type="text"
              inputMode="decimal"
              placeholder="0,00"
              className="min-h-[44px]"
              {...register('kwh_added')}
              error={errors.kwh_added?.message}
            />
            <div className="flex flex-col">
              <label htmlFor="notes" className="mb-1 text-[13px] font-medium uppercase tracking-wider text-secondary">
                Notes
              </label>
              <textarea
                id="notes"
                {...register('notes')}
                rows={2}
                className="min-h-[44px] w-full resize-none border-b border-secondary/20 bg-transparent px-0 py-2 text-lg outline-none focus:border-accent"
                placeholder="Optional notes..."
              />
            </div>
          </div>
        </div>

        <div className="pt-6 flex flex-col sm:flex-row gap-4">
          <button
            type="submit"
            disabled={isSubmitting || isAuthLoading || (isChargingPlanPricing && isPlanEligibilityLoading)}
            onMouseDown={event => {
              // Leaving the odometer here would show its warning and move this button mid-tap.
              if (document.activeElement?.getAttribute('name') === 'odometer_km') event.preventDefault();
            }}
            onClick={event => {
              // The second tap of a double tap has not seen the warning yet.
              if (isOdometerSaveHeld && event.detail > 1) event.preventDefault();
            }}
            className="flex-1 flex items-center justify-center py-4 px-6 bg-accent text-white font-bold rounded-xl hover:opacity-90 transition-all disabled:opacity-50 min-h-[56px] shadow-lg shadow-accent/20"
          >
            {isSubmitting ? (
              <div className="w-5 h-5 border-2 border-surface/30 border-t-surface rounded-full animate-spin motion-reduce:animate-none mr-2" />
            ) : (
              <Save className="w-5 h-5 mr-2" />
            )}
            Save Session
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 py-4 px-6 bg-secondary/10 text-primary font-bold rounded-xl hover:bg-secondary/20 transition-all min-h-[56px]"
          >
            {cancelActionLabel}
          </button>
        </div>
      </form>
      <SessionFormDevTools control={control} />
    </Slab>
  );
};
