import React, { useEffect, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { type ChargingPlan } from '../../../infra/db';
import { formatCentsToDecimal } from '../../../shared/lib';
import { DatePicker, TactileMatrix, ThinInput } from '../../../shared/ui';
import { useProviders } from '../hooks/useProviders';
import {
  DuplicateProviderNameError,
  getProviderNameValidationError,
  normalizeProviderName,
} from '../services/providerService';
import {
  addUtcDays,
  formatLongDisplayDate,
  formatUtcDate,
  parseUtcDateInput,
} from '../model/logicalTariffs';
import {
  tariffPriceFields,
  toTariffPriceInput,
} from './tariffMoney';
import { snapshotTariffVersions, type TariffVersionSnapshot } from '../model/tariffTimelineRules';
import { TariffFormShell } from './TariffFormShell';

interface TariffLogicalIdentity {
  providerId: string;
  name: string;
}

/** Submission contract for create, update-current, update-scheduled, and successor tariff workflows. */
export type TariffFormSubmit =
  | { intent: 'create'; plan: ChargingPlan; stagedProvider?: StagedProviderDraft }
  | {
      intent: 'update_current';
      plan: ChargingPlan;
      logicalIdentity: TariffLogicalIdentity;
      originalValidFrom: Date;
      openedVersions: readonly TariffVersionSnapshot[];
    }
  | {
      intent: 'update_scheduled';
      plan: ChargingPlan;
      openedVersions: readonly TariffVersionSnapshot[];
    }
  | {
      intent: 'create_successor';
      plan: ChargingPlan;
      logicalIdentity: TariffLogicalIdentity;
      originalValidFrom: Date;
      openedVersions: readonly TariffVersionSnapshot[];
    };

export interface TariffFormProps {
  /** `edit-scheduled` keeps the version's identity and validity fixed. */
  mode?: 'create' | 'edit' | 'edit-scheduled';
  onSubmit: (data: TariffFormSubmit) => Promise<void>;
  onCancel: () => void;
  initialValues?: Partial<ChargingPlan>;
  /** In the edit modes, all versions of the tariff, so that a save can detect changes made meanwhile. */
  tariffVersions?: readonly ChargingPlan[];
  /**
   * In `edit` mode, fixes the end date because another version starts right after it.
   * Ignored once Valid From changes, since saving then creates a new version.
   */
  isDirectlyFollowed?: boolean;
}

/** Provider identity staged alongside a create-only tariff submission. */
export interface StagedProviderDraft {
  id: string;
  name: string;
}

const tariffFormSchema = z.object({
  name: z.string().optional(),
  provider_id: z.string().optional(),
  valid_from: z.string().min(1, 'Valid from date is required'),
  valid_to: z.string().optional(),
  ...tariffPriceFields,
  affiliation: z.string().optional(),
  notes: z.string().optional(),
  new_provider_name: z.string().optional(),
});

type TariffFormSchemaValues = z.infer<typeof tariffFormSchema>;

/**
 * Coerces values that may have been rehydrated from storage into `Date` instances.
 *
 * This form expects `ChargingPlan.valid_from/valid_to` to be `Date` objects, but
 * persisted records (or JSON serialization) can yield ISO strings or timestamps.
 * Returning `null` allows callers to gracefully fall back without throwing.
 */
function coerceDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/**
 * Converts a value into a `YYYY-MM-DD` string for the shared date picker.
 *
 * Uses UTC to keep the stored UTC semantics stable across local time zones.
 * Returns an empty string when the input cannot be parsed into a valid date.
 */
function formatDateInputValue(dateLike: unknown): string {
  const date = coerceDate(dateLike);
  if (!date) return '';
  return formatUtcDate(date);
}

/**
 * Converts a stored exclusive tariff end into the last billable picker day.
 */
function formatExclusiveEndDateInputValue(dateLike: unknown): string {
  const date = coerceDate(dateLike);
  if (!date) return '';
  return formatUtcDate(addUtcDays(date, -1));
}

interface ProviderMatrixProps {
  value: string;
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
  providers: ReturnType<typeof useProviders>['providers'];
}

function ProviderMatrix({
  value,
  onChange,
  error,
  disabled = false,
  providers,
}: ProviderMatrixProps): React.ReactElement {
  return (
    <div className="flex flex-col">
      <TactileMatrix
        label="Provider"
        options={providers.map((provider) => ({
          label: provider.name,
          value: provider.id,
          disabled,
        }))}
        value={value}
        onChange={onChange}
        required
        invalid={Boolean(error)}
        describedBy={error ? 'provider_id_error' : undefined}
        requiredIndicator
      />
      {error && <p id="provider_id_error" className="text-sm text-red-500 font-medium mt-1.5">{error}</p>}
    </div>
  );
}

/** Replaces the end-date picker when the next version already determines it. */
function FixedValidTo({ lastDay }: { lastDay: string }): React.ReactElement {
  return (
    <dl className="flex flex-col">
      <dt className="text-[13px] font-medium text-slab-secondary uppercase tracking-[0.12em] leading-none mb-1">Valid to</dt>
      <dd className="flex min-h-[44px] items-center text-xl font-medium text-primary tabular-nums">{lastDay}</dd>
      <dd className="text-sm text-slab-secondary">Upcoming prices start the day after.</dd>
    </dl>
  );
}

/** Shows the identity and validity that a scheduled-version edit leaves unchanged. */
function ScheduledVersionSummary({
  version,
  providerName,
}: {
  version: ChargingPlan;
  providerName: string;
}): React.ReactElement {
  const rows = [
    ['Provider', providerName],
    ...(version.name.trim() ? [['Tariff', version.name]] : []),
    ['Valid from', formatLongDisplayDate(version.valid_from)],
    ['Valid to', version.valid_to ? formatLongDisplayDate(addUtcDays(version.valid_to, -1)) : 'Open-ended'],
  ];

  return (
    <dl className="space-y-3 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <dt className="text-slab-secondary">{label}</dt>
          <dd className="font-medium text-primary tabular-nums [overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function StandardTariffForm({
  mode,
  onSubmit,
  onCancel,
  initialValues,
  tariffVersions = [],
  isDirectlyFollowed = false,
}: TariffFormProps): React.ReactElement {
  const resolvedMode = mode ?? (initialValues?.id ? 'edit' : 'create');
  const { providers, isLoading: providersLoading } = useProviders();
  // Keep the row as opened: live queries refresh initialValues, and saving against
  // the refreshed row would silently overwrite a change the user never saw.
  const [scheduledVersion] = useState(() => (
    resolvedMode === 'edit-scheduled' ? initialValues as ChargingPlan : null
  ));
  const [openedVersions] = useState(() => snapshotTariffVersions(tariffVersions));
  // Frozen on open, like the form values it is shown next to.
  const [fixedEndBoundary] = useState(() => (
    resolvedMode === 'edit' && isDirectlyFollowed ? coerceDate(initialValues?.valid_to) : null
  ));
  type ProviderModeState =
    | { mode: 'existing' }
    | { mode: 'new'; source: 'automatic' | 'explicit' | 'interacted'; id: string; previousProviderId: string };
  const [providerModeState, setProviderModeState] = useState<ProviderModeState>({ mode: 'existing' });
  const [duplicateProvider, setDuplicateProvider] = useState<{ id: string; name: string }>();
  const { register, handleSubmit, control, setValue, setFocus, setError, clearErrors, formState: { errors, isSubmitting } } = useForm<TariffFormSchemaValues>({
    resolver: zodResolver(tariffFormSchema),
    defaultValues: {
      name: initialValues?.name ?? '',
      provider_id: initialValues?.provider_id ?? '',
      new_provider_name: '',
      valid_from: formatDateInputValue(initialValues?.valid_from ?? new Date()),
      valid_to: initialValues?.valid_to ? formatExclusiveEndDateInputValue(initialValues.valid_to) : '',
      ac_price: initialValues?.ac_price_per_kwh != null ? formatCentsToDecimal(initialValues.ac_price_per_kwh) : '',
      dc_price: initialValues?.dc_price_per_kwh != null ? formatCentsToDecimal(initialValues.dc_price_per_kwh) : '',
      roaming_ac_price: initialValues?.roaming_ac_price_per_kwh != null ? formatCentsToDecimal(initialValues.roaming_ac_price_per_kwh) : '',
      roaming_dc_price: initialValues?.roaming_dc_price_per_kwh != null ? formatCentsToDecimal(initialValues.roaming_dc_price_per_kwh) : '',
      monthly_base_fee: initialValues?.monthly_base_fee != null ? formatCentsToDecimal(initialValues.monthly_base_fee) : '0,00',
      session_fee: initialValues?.session_fee != null ? formatCentsToDecimal(initialValues.session_fee) : '0,00',
      affiliation: initialValues?.affiliation ?? '',
      notes: initialValues?.notes ?? '',
    },
  });
  const newProviderRegistration = register('new_provider_name');
  const selectedValidFrom = useWatch({ control, name: 'valid_from' });
  const isValidToFixed = fixedEndBoundary != null
    && selectedValidFrom === formatDateInputValue(initialValues?.valid_from);

  const [automaticDraftId] = useState(() => crypto.randomUUID());
  const effectiveProviderMode: ProviderModeState = resolvedMode === 'create' && !providersLoading && providers.length === 0 && providerModeState.mode === 'existing'
    ? { mode: 'new', source: 'automatic', id: automaticDraftId, previousProviderId: '' }
    : providerModeState;

  useEffect(() => {
    if (effectiveProviderMode.mode === 'new') setFocus('new_provider_name');
  }, [effectiveProviderMode.mode, setFocus]);

  const enterNewProviderMode = (currentProviderId: string) => {
    setProviderModeState({ mode: 'new', source: 'explicit', id: crypto.randomUUID(), previousProviderId: currentProviderId });
    setValue('new_provider_name', '', { shouldValidate: false });
    setDuplicateProvider(undefined);
  };

  const leaveNewProviderMode = () => {
    const previous = providerModeState.mode === 'new' ? providerModeState.previousProviderId : '';
    setValue('provider_id', providers.some((provider) => provider.id === previous) ? previous : '', { shouldValidate: false });
    setValue('new_provider_name', '', { shouldValidate: false });
    setProviderModeState({ mode: 'existing' });
    setDuplicateProvider(undefined);
  };

  const handleFormSubmit = async (values: TariffFormSchemaValues) => {
    const now = new Date();
    const normalizedPlanName = (values.name ?? '').trim();
    const originalValidFrom = initialValues?.valid_from ? coerceDate(initialValues.valid_from) : null;
    const submittedValidFrom = parseUtcDateInput(values.valid_from);
    clearErrors('root.submit');

    if (effectiveProviderMode.mode === 'existing' && !values.provider_id) {
      setError('provider_id', { type: 'required', message: 'Provider is required' });
      return;
    }

    if (resolvedMode === 'edit' && originalValidFrom == null) {
      setError('root.submit', {
        type: 'server',
        message: 'Unable to resolve the original tariff start date.',
      });
      return;
    }

    const resolvedOriginalValidFrom = resolvedMode === 'edit'
      ? originalValidFrom
      : null;
    const isSameValidFrom = resolvedMode === 'edit' && resolvedOriginalValidFrom != null
      ? submittedValidFrom.getTime() === resolvedOriginalValidFrom.getTime()
      : false;
    const prices = toTariffPriceInput(values);

    if (scheduledVersion) {
      try {
        await onSubmit({
          intent: 'update_scheduled',
          plan: {
            ...scheduledVersion,
            ...prices,
            affiliation: values.affiliation || undefined,
            notes: values.notes || undefined,
          },
          openedVersions,
        });
      } catch (error) {
        setError('root.submit', {
          type: 'server',
          message: error instanceof Error ? error.message : 'Unable to save tariff. Please try again.',
        });
      }
      return;
    }

    let stagedProvider: StagedProviderDraft | undefined;
    if (resolvedMode === 'create' && effectiveProviderMode.mode === 'new') {
      const providerNameError = getProviderNameValidationError(values.new_provider_name);
      if (providerNameError) {
        setError('new_provider_name', { type: 'validate', message: providerNameError });
        setFocus('new_provider_name');
        return;
      }
      const trimmedProviderName = normalizeProviderName(values.new_provider_name ?? '');
      stagedProvider = { id: effectiveProviderMode.id, name: trimmedProviderName };
    }
    const plan: ChargingPlan = {
      id: resolvedMode === 'edit' && isSameValidFrom
        ? initialValues?.id ?? crypto.randomUUID()
        : crypto.randomUUID(),
      user_id: initialValues?.user_id ?? '',
      provider_id: stagedProvider?.id ?? values.provider_id ?? '',
      name: normalizedPlanName,
      valid_from: submittedValidFrom,
      valid_to: values.valid_to ? addUtcDays(parseUtcDateInput(values.valid_to), 1) : null,
      ...prices,
      affiliation: values.affiliation || undefined,
      notes: values.notes || undefined,
      created_at: initialValues?.created_at ?? now,
      updated_at: now,
      deleted_at: initialValues?.deleted_at,
    };

    try {
      if (resolvedMode === 'create') {
        try {
          await onSubmit({ intent: 'create', plan, stagedProvider });
        } catch (error) {
          if (stagedProvider && error instanceof DuplicateProviderNameError) {
            setError('new_provider_name', { type: 'server', message: error.message });
            setDuplicateProvider(error.provider);
            return;
          }
          throw error;
        }
        return;
      }

      await onSubmit({
        intent: isSameValidFrom ? 'update_current' : 'create_successor',
        plan,
        logicalIdentity: {
          providerId: initialValues?.provider_id ?? plan.provider_id,
          name: initialValues?.name ?? '',
        },
        originalValidFrom: resolvedOriginalValidFrom as Date,
        openedVersions,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save tariff. Please try again.';
      setError('root.submit', {
        type: 'server',
        message,
      });
    }
  };

  return (
    <TariffFormShell
      title={scheduledVersion ? 'Edit Scheduled Tariff' : resolvedMode === 'edit' ? 'Edit Tariff' : 'New Tariff'}
      description={scheduledVersion
        ? `Changes apply from ${formatLongDisplayDate(scheduledVersion.valid_from)}. Earlier prices stay the same.`
        : <><span className="text-primary font-medium" aria-hidden="true">*</span> Required fields</>}
      onCancel={onCancel}
      onSubmit={handleSubmit(handleFormSubmit)}
      isSubmitting={isSubmitting}
      submitLabel="Save Tariff"
      submitError={errors.root?.submit?.message}
    >
      <section className="space-y-6" aria-labelledby="tariff-section-identity">
        <h3 id="tariff-section-identity" className="text-[13px] font-semibold text-secondary uppercase tracking-wider">Identity</h3>
        {scheduledVersion ? (
          <ScheduledVersionSummary
            version={scheduledVersion}
            providerName={providers.find((provider) => provider.id === scheduledVersion.provider_id)?.name ?? ''}
          />
        ) : (<>
        <ThinInput label="Tariff Name (Optional)" type="text" {...register('name')} error={errors.name?.message} />
        <Controller
          name="provider_id"
          control={control}
          render={({ field }) => (
            effectiveProviderMode.mode === 'new' && resolvedMode === 'create' ? (
              <div className="flex flex-col">
                <ThinInput
                  id="new_provider_name"
                  label="New Provider Name"
                  {...newProviderRegistration}
                  autoFocus
                  required
                  requiredIndicator
                  error={errors.new_provider_name?.message}
                  className="min-h-[44px]"
                  onChange={(event) => {
                    newProviderRegistration.onChange(event);
                    setProviderModeState((current) => current.mode === 'new'
                      ? { ...current, source: 'interacted' }
                      : { mode: 'new', source: 'interacted', id: automaticDraftId, previousProviderId: '' });
                    clearErrors('new_provider_name');
                    setDuplicateProvider(undefined);
                  }}
                />
                {duplicateProvider && <button type="button" onClick={() => {
                  setProviderModeState({ mode: 'existing' });
                  setValue('new_provider_name', '', { shouldValidate: false });
                  setDuplicateProvider(undefined);
                  setValue('provider_id', duplicateProvider.id);
                }} className="w-full mt-2 min-h-[44px] px-3 py-2 bg-secondary/10 text-primary font-semibold rounded-xl hover:bg-secondary/20 transition-colors">
                  Select {duplicateProvider.name} instead
                </button>}
                {providers.length > 0 && <button type="button" onClick={leaveNewProviderMode} className="self-start mt-2 min-h-[44px] px-3 py-2 bg-secondary/10 text-primary font-semibold rounded-xl hover:bg-secondary/20 transition-colors">Back to provider list</button>}
              </div>
            ) : (
              <div>
                <ProviderMatrix providers={providers} value={field.value ?? ''} onChange={field.onChange} error={errors.provider_id?.message} disabled={resolvedMode === 'edit'} />
                {resolvedMode === 'create' && <button type="button" onClick={() => enterNewProviderMode(field.value ?? '')} className="w-full mt-2 min-h-[44px] px-3 py-2 bg-secondary/10 text-primary font-semibold rounded-xl hover:bg-secondary/20 transition-colors">Add new provider</button>}
              </div>
            )
          )}
        />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          <Controller
            name="valid_from"
            control={control}
            render={({ field }) => (
              <DatePicker
                label="Valid From"
                value={field.value}
                onChange={field.onChange}
                required
                requiredIndicator
                error={errors.valid_from?.message}
              />
            )}
          />
          {isValidToFixed ? (
            <FixedValidTo lastDay={formatLongDisplayDate(addUtcDays(fixedEndBoundary, -1))} />
          ) : (
            <Controller
              name="valid_to"
              control={control}
              render={({ field }) => (
                <DatePicker
                  label="Valid To"
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  allowEmpty
                  emptyLabel="Open-ended"
                />
              )}
            />
          )}
        </div>
        </>)}
      </section>

      <section className="space-y-6" aria-labelledby="tariff-section-charging-prices">
        <h3 id="tariff-section-charging-prices" className="text-[13px] font-semibold text-secondary uppercase tracking-wider">Charging Prices</h3>
        <ThinInput label="AC Price" unit="€" inputMode="decimal" placeholder="0,00" className="tabular-nums" {...register('ac_price')} error={errors.ac_price?.message} />
        <ThinInput label="DC Price" unit="€" inputMode="decimal" placeholder="0,00" className="tabular-nums" {...register('dc_price')} error={errors.dc_price?.message} />
      </section>

      <section className="space-y-6" aria-labelledby="tariff-section-roaming-prices">
        <h3 id="tariff-section-roaming-prices" className="text-[13px] font-semibold text-secondary uppercase tracking-wider">Roaming Prices</h3>
        <ThinInput label="Roaming AC Price" unit="€" inputMode="decimal" placeholder="0,00" className="tabular-nums" {...register('roaming_ac_price')} error={errors.roaming_ac_price?.message} />
        <ThinInput label="Roaming DC Price" unit="€" inputMode="decimal" placeholder="0,00" className="tabular-nums" {...register('roaming_dc_price')} error={errors.roaming_dc_price?.message} />
      </section>

      <section className="space-y-6" aria-labelledby="tariff-section-additional-fees">
        <h3 id="tariff-section-additional-fees" className="text-[13px] font-semibold text-secondary uppercase tracking-wider">Additional Fees</h3>
        <ThinInput label="Monthly Base Fee" unit="€" inputMode="decimal" placeholder="0,00" className="tabular-nums" {...register('monthly_base_fee')} error={errors.monthly_base_fee?.message} />
        <ThinInput label="Session Fee" unit="€" inputMode="decimal" placeholder="0,00" className="tabular-nums" {...register('session_fee')} error={errors.session_fee?.message} />
      </section>

      <section className="space-y-6" aria-labelledby="tariff-section-advanced">
        <h3 id="tariff-section-advanced" className="text-[13px] font-semibold text-secondary uppercase tracking-wider">Advanced</h3>
        <ThinInput label="Affiliation" type="text" {...register('affiliation')} />
        <ThinInput label="Notes" type="text" {...register('notes')} />
      </section>
    </TariffFormShell>
  );
}

/**
 * Tariff form for creating new tariff versions or editing the current or a scheduled version.
 */
export const TariffForm: React.FC<TariffFormProps> = (props) => {
  return <StandardTariffForm {...props} />;
};
