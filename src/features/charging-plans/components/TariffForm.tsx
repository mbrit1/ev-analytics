import React, { useEffect, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { type ChargingPlan } from '../../../infra/db';
import { DatePicker, TactileMatrix, ThinInput } from '../../../shared/ui';
import { useProviders } from '../hooks/useProviders';
import {
  DuplicateProviderNameError,
  getProviderNameValidationError,
  normalizeProviderName,
} from '../services/providerService';
import {
  addUtcDays,
  formatUtcDate,
  parseUtcDateInput,
} from '../model/logicalTariffs';
import { TariffDetailFieldsets } from './TariffDetailFieldsets';
import { isStructuredAffiliation, tariffDetailFields, toTariffDetailFormFields, toTariffVersionDetails } from './tariffDetails';
import { TariffFormShell } from './TariffFormShell';

/** A new tariff, with the provider to create together with it. */
export interface TariffFormSubmit {
  plan: ChargingPlan;
  stagedProvider?: StagedProviderDraft;
}

/** Props for {@link TariffForm}. */
export interface TariffFormProps {
  onSubmit: (data: TariffFormSubmit) => Promise<void>;
  onCancel: () => void;
  /** Prefills the form, for example from a retired tariff. */
  initialValues?: Partial<ChargingPlan>;
  /** Whether the failed save also stopped a sign-out that was waiting for it. */
  stoppedSignOut?: boolean;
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
  ...tariffDetailFields,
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
  providers: ReturnType<typeof useProviders>['providers'];
}

function ProviderMatrix({
  value,
  onChange,
  error,
  providers,
}: ProviderMatrixProps): React.ReactElement {
  return (
    <div className="flex flex-col">
      <TactileMatrix
        label="Provider"
        options={providers.map((provider) => ({
          label: provider.name,
          value: provider.id,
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

/** Creates a tariff with its first prices. */
export function TariffForm({
  onSubmit,
  onCancel,
  initialValues,
  stoppedSignOut,
}: TariffFormProps): React.ReactElement {
  const { providers, isLoading: providersLoading } = useProviders();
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
      ...toTariffDetailFormFields(initialValues),
    },
  });
  const newProviderRegistration = register('new_provider_name');

  const [automaticDraftId] = useState(() => crypto.randomUUID());
  const effectiveProviderMode: ProviderModeState = !providersLoading && providers.length === 0 && providerModeState.mode === 'existing'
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
    clearErrors('root.submit');

    if (effectiveProviderMode.mode === 'existing' && !values.provider_id) {
      setError('provider_id', { type: 'required', message: 'Provider is required' });
      return;
    }

    let stagedProvider: StagedProviderDraft | undefined;
    if (effectiveProviderMode.mode === 'new') {
      const providerNameError = getProviderNameValidationError(values.new_provider_name);
      if (providerNameError) {
        setError('new_provider_name', { type: 'validate', message: providerNameError });
        setFocus('new_provider_name');
        return;
      }
      const trimmedProviderName = normalizeProviderName(values.new_provider_name ?? '');
      stagedProvider = { id: effectiveProviderMode.id, name: trimmedProviderName };
    }
    const { prices, affiliation, notes } = toTariffVersionDetails(values, initialValues?.affiliation);
    const plan: ChargingPlan = {
      id: crypto.randomUUID(),
      user_id: initialValues?.user_id ?? '',
      provider_id: stagedProvider?.id ?? values.provider_id ?? '',
      name: (values.name ?? '').trim(),
      valid_from: parseUtcDateInput(values.valid_from),
      valid_to: values.valid_to ? addUtcDays(parseUtcDateInput(values.valid_to), 1) : null,
      ...prices,
      affiliation,
      notes,
      created_at: now,
      updated_at: now,
    };

    try {
      await onSubmit({ plan, stagedProvider });
    } catch (error) {
      if (stagedProvider && error instanceof DuplicateProviderNameError) {
        setError('new_provider_name', { type: 'server', message: error.message });
        setDuplicateProvider(error.provider);
        return;
      }
      setError('root.submit', {
        type: 'server',
        message: error instanceof Error ? error.message : 'Unable to save tariff. Please try again.',
      });
    }
  };

  return (
    <TariffFormShell
      title="New Tariff"
      description={<><span className="text-primary font-medium" aria-hidden="true">*</span> Required fields</>}
      onCancel={onCancel}
      onSubmit={handleSubmit(handleFormSubmit)}
      isSubmitting={isSubmitting}
      submitLabel="Save Tariff"
      submitError={errors.root?.submit?.message}
      stoppedSignOut={stoppedSignOut}
    >
      <section className="space-y-6" aria-labelledby="tariff-section-identity">
        <h3 id="tariff-section-identity" className="text-[13px] font-semibold text-secondary uppercase tracking-wider">Identity</h3>
        <ThinInput label="Tariff Name (Optional)" type="text" {...register('name')} error={errors.name?.message} />
        <Controller
          name="provider_id"
          control={control}
          render={({ field }) => (
            effectiveProviderMode.mode === 'new' ? (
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
                <ProviderMatrix providers={providers} value={field.value ?? ''} onChange={field.onChange} error={errors.provider_id?.message} />
                <button type="button" onClick={() => enterNewProviderMode(field.value ?? '')} className="w-full mt-2 min-h-[44px] px-3 py-2 bg-secondary/10 text-primary font-semibold rounded-xl hover:bg-secondary/20 transition-colors">Add new provider</button>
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
        </div>
      </section>

      <TariffDetailFieldsets
        register={register}
        errors={errors}
        headingLevel={3}
        isAffiliationReadOnly={isStructuredAffiliation(initialValues?.affiliation)}
      />
    </TariffFormShell>
  );
}
