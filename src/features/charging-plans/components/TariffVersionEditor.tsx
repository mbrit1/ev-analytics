import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import { Controller, useForm, useWatch } from 'react-hook-form';
import * as z from 'zod';
import { isOrdinaryLinkActivation } from '../../../shared/lib';
import { DatePicker, ThinInput } from '../../../shared/ui';
import {
  addUtcDays,
  formatLongDisplayDate,
  formatUtcDate,
  parseUtcDateInput,
  type LogicalTariff,
} from '../model/logicalTariffs';
import type { ChargingPlan } from '../../../infra/db';
import type {
  AddVersionChange,
  DeleteTariffChange,
  EditCurrentChange,
  EditUpcomingChange,
  RemoveUpcomingChange,
} from '../model/tariffChanges';
import { listEditablePrices, type OpenedPrices, type TariffEditTarget } from '../model/tariffEditTarget';
import {
  findFollowingVersion,
  getNewVersionStartRange,
  isNamingVersion,
  snapshotTariffVersions,
  type NewVersionStartRange,
  type TariffVersionSnapshot,
} from '../model/tariffTimelineRules';
import { planUpcomingRemoval } from '../model/upcomingRemoval';
import { DeleteLogicalTariffDialog } from './DeleteLogicalTariffDialog';
import { DiscardChangesDialog } from './DiscardChangesDialog';
import { LabeledValues } from './LabeledValues';
import { RemoveUpcomingPricesDialog } from './RemoveUpcomingPricesDialog';
import { TariffDetailFieldsets } from './TariffDetailFieldsets';
import { isStructuredAffiliation, tariffDetailFields, toTariffDetailFormFields, toTariffVersionDetails } from './tariffDetails';
import { TariffFormShell } from './TariffFormShell';
import { TariffPricesNavigation } from './TariffPricesNavigation';

/** A change entered in the editor, before it is tied to the opened tariff. */
export type TariffPricesChange =
  | Omit<EditCurrentChange, 'tariff'>
  | Omit<EditUpcomingChange, 'tariff'>
  | Omit<AddVersionChange, 'tariff'>
  | Omit<RemoveUpcomingChange, 'tariff'>
  | Omit<DeleteTariffChange, 'tariff'>;

/** Props for {@link TariffVersionEditor}. */
export interface TariffVersionEditorProps {
  tariff: LogicalTariff;
  /** Provider and tariff name as the list shows them. */
  tariffLabel: string;
  /** The target of the current address. */
  target: TariffEditTarget;
  /** The prices the target stands for today. */
  opened: OpenedPrices;
  /** The current UTC day. */
  today: Date;
  /** Versions of all tariffs at the provider, to find monthly fees that would overlap. */
  providerVersions: readonly ChargingPlan[];
  getHref: (target: TariffEditTarget) => string;
  onSwitch: (target: TariffEditTarget) => void;
  /** Saves the change against the versions that were shown when the prices were opened. */
  onSubmit: (change: TariffPricesChange, openedVersions: readonly TariffVersionSnapshot[]) => Promise<void>;
  onCancel: () => void;
  /** Closes the editor's dialog, because another one needs the screen. */
  isDialogBlocked: boolean;
  /** Reports whether a dialog is open and whether it is saving, when it must not be closed. */
  onDialogOpenChange: (isOpen: boolean, isPending: boolean) => void;
  /** Whether the failed save also stopped a sign-out that was waiting for it. */
  stoppedSignOut?: boolean;
}

const priceFormSchema = z.object({
  name: z.string(),
  valid_from: z.string(),
  valid_to: z.string(),
  ...tariffDetailFields,
});

type PriceFormValues = z.infer<typeof priceFormSchema>;

const HEADINGS = {
  current: 'Current prices',
  upcoming: 'Upcoming prices',
  new: 'New upcoming prices',
} as const;

const lastDayOf = (validTo: Date): Date => addUtcDays(validTo, -1);

/** The form for new prices also needs dates that fit after the last version. */
function buildNewPricesSchema({ first, last }: NewVersionStartRange) {
  return priceFormSchema.superRefine((values, context) => {
    const refuse = (path: 'valid_from' | 'valid_to', message: string) => context.addIssue({ code: 'custom', path: [path], message });

    if (!values.valid_from) {
      refuse('valid_from', 'Choose a start date.');
    } else if (values.valid_from < formatUtcDate(first)) {
      refuse('valid_from', `These prices must start after ${formatLongDisplayDate(addUtcDays(first, -1))}.`);
    } else if (last && values.valid_from > formatUtcDate(last)) {
      refuse('valid_from', `These prices must start by ${formatLongDisplayDate(last)}.`);
    } else if (values.valid_to && values.valid_to < values.valid_from) {
      refuse('valid_to', '“Valid to” must not be before “Valid from”.');
    }
  });
}

function isStartInRange(start: string, { first, last }: NewVersionStartRange): boolean {
  return start >= formatUtcDate(first) && (last == null || start <= formatUtcDate(last));
}

function describeStartRange({ last }: NewVersionStartRange, lastStart: Date, today: Date): string {
  const earliest = lastStart.getTime() > today.getTime()
    ? `Choose a date after ${formatLongDisplayDate(lastStart)}, when the last prices start`
    : 'Choose a date after today';

  return last
    ? `${earliest}, and no later than ${formatLongDisplayDate(last)}, when the tariff ends.`
    : `${earliest}.`;
}

interface PriceFormProps extends Omit<TariffVersionEditorProps, 'target'> {
  focusHeading: boolean;
}

function PriceForm({
  tariff,
  tariffLabel,
  opened: liveOpened,
  today,
  providerVersions,
  getHref,
  onSwitch,
  onSubmit,
  onCancel,
  isDialogBlocked,
  onDialogOpenChange,
  stoppedSignOut,
  focusHeading,
}: PriceFormProps): React.ReactElement {
  // Keep the prices as opened: live queries refresh them, and a UTC day change can end them.
  // Saving against the refreshed ones would silently overwrite a change the user never saw.
  const [{ kind, version }] = useState(liveOpened);
  const [openedVersions] = useState(() => snapshotTariffVersions(tariff.versions));
  const [versions] = useState(tariff.priceVersions);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [pendingSwitch, setPendingSwitch] = useState<{ target: TariffEditTarget; link: HTMLAnchorElement } | null>(null);
  const [removalState, setRemovalState] = useState<'closed' | 'open' | 'pending'>('closed');
  const removeButtonRef = useRef<HTMLButtonElement>(null);
  // Without another version, removing these prices would delete the tariff.
  const isOnlyVersion = versions.length === 1;
  const startRange = getNewVersionStartRange(versions, today);
  const canRename = kind !== 'new' && isNamingVersion(versions, version.id, today);
  const isDirectlyFollowed = version.valid_to != null
    && findFollowingVersion(versions, version)?.valid_from.getTime() === version.valid_to.getTime();
  const isEndEditable = kind === 'new' || (kind === 'current' && !isDirectlyFollowed);

  const {
    register, handleSubmit, control, setError, clearErrors, formState: { errors, isSubmitting, isDirty },
  } = useForm<PriceFormValues>({
    resolver: zodResolver(kind === 'new' && startRange ? buildNewPricesSchema(startRange) : priceFormSchema),
    defaultValues: {
      name: version.name,
      valid_from: kind === 'new' ? '' : formatUtcDate(version.valid_from),
      valid_to: version.valid_to ? formatUtcDate(lastDayOf(version.valid_to)) : '',
      ...toTariffDetailFormFields(version),
    },
  });
  const validFrom = useWatch({ control, name: 'valid_from' });
  const isValidStart = kind === 'new' && startRange != null && isStartInRange(validFrom, startRange);

  useEffect(() => {
    if (!focusHeading) return;
    headingRef.current?.focus({ preventScroll: true });
    headingRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focusHeading]);

  if (isDialogBlocked && pendingSwitch) {
    setPendingSwitch(null);
  }

  if (isDialogBlocked && removalState === 'open') {
    setRemovalState('closed');
  }

  const isDialogOpen = pendingSwitch != null || removalState !== 'closed';
  // Focus returns to the control only after the dialog has made the page reachable again, and
  // not at all when another dialog takes over.
  const focusAfterDialogRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (isDialogOpen) return;
    focusAfterDialogRef.current?.focus();
    focusAfterDialogRef.current = null;
  }, [isDialogOpen]);

  const isRemovalPending = removalState === 'pending';
  useEffect(() => {
    if (!isDialogOpen) return;
    onDialogOpenChange(true, isRemovalPending);
    return () => onDialogOpenChange(false, false);
  }, [isDialogOpen, isRemovalPending, onDialogOpenChange]);

  const handleActivate = (target: TariffEditTarget, isOpen: boolean, event: MouseEvent<HTMLAnchorElement>) => {
    if (!isOrdinaryLinkActivation(event)) return;
    event.preventDefault();
    if (isOpen || isSubmitting) return;

    if (isDirty) {
      setPendingSwitch({ target, link: event.currentTarget });
    } else {
      onSwitch(target);
    }
  };

  const toChange = (values: PriceFormValues): TariffPricesChange => {
    const details = toTariffVersionDetails(values, version.affiliation);
    const validTo = values.valid_to ? addUtcDays(parseUtcDateInput(values.valid_to), 1) : null;

    switch (kind) {
      case 'current':
        return { kind: 'edit-current', versionId: version.id, name: values.name, validTo, ...details };
      case 'upcoming':
        return { kind: 'edit-upcoming', versionId: version.id, name: values.name, ...details };
      case 'new':
        return { kind: 'add-version', validFrom: parseUtcDateInput(values.valid_from), validTo, ...details };
    }
  };

  const save = async (values: PriceFormValues) => {
    clearErrors('root.submit');
    try {
      await onSubmit(toChange(values), openedVersions);
    } catch (error) {
      setError('root.submit', {
        type: 'server',
        message: error instanceof Error ? error.message : 'Unable to save tariff. Please try again.',
      });
    }
  };

  const closeRemoval = () => {
    focusAfterDialogRef.current = removeButtonRef.current;
    setRemovalState('closed');
  };

  /** Saves a removal and passes a refusal on to the dialog, which stays open to show it. */
  const saveRemoval = async (change: TariffPricesChange) => {
    setRemovalState('pending');
    try {
      await onSubmit(change, openedVersions);
    } catch (error) {
      setRemovalState('open');
      throw error;
    }
  };

  const lastDay = version.valid_to ? formatLongDisplayDate(lastDayOf(version.valid_to)) : 'Open-ended';
  const lastVersionIsCurrent = version.valid_from.getTime() <= today.getTime();
  const editable = listEditablePrices(tariff, today);
  const lastEditable = editable.at(-1);
  const cannotAddNote = lastEditable?.kind === 'current'
    ? 'No day is left for upcoming prices before this tariff ends. Set a later “Valid to” first.'
    : 'No day is left for upcoming prices before this tariff ends.';
  const pricesLabel = kind === 'upcoming'
    ? `upcoming prices from ${formatLongDisplayDate(version.valid_from)}`
    : HEADINGS[kind].toLowerCase();

  return (
    <>
      <TariffFormShell
        title="Edit Tariff"
        description={tariffLabel}
        onCancel={onCancel}
        onSubmit={handleSubmit(save)}
        isSubmitting={isSubmitting}
        submitLabel={kind === 'current' ? 'Save current prices' : 'Save upcoming prices'}
        submitError={errors.root?.submit?.message}
        stoppedSignOut={stoppedSignOut}
        navigation={(
          <TariffPricesNavigation
            editable={editable}
            opened={{ kind, version }}
            canAdd={getNewVersionStartRange(tariff.priceVersions, today) != null}
            cannotAddNote={cannotAddNote}
            getHref={getHref}
            onActivate={handleActivate}
          />
        )}
        footer={kind === 'upcoming' && (
          <button
            ref={removeButtonRef}
            type="button"
            disabled={isSubmitting}
            onClick={() => setRemovalState('open')}
            className="min-h-[48px] w-full rounded-xl border border-slab-border px-6 py-2 font-bold text-(--feedback-error-foreground) disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:w-auto"
          >
            {isOnlyVersion ? 'Delete tariff' : 'Remove upcoming prices'}
          </button>
        )}
      >
        <section className="space-y-6" aria-labelledby="tariff-prices-heading">
          <h3
            ref={headingRef}
            id="tariff-prices-heading"
            tabIndex={-1}
            className="scroll-mt-[calc(env(safe-area-inset-top,0px)+8rem)] scroll-mb-[40vh] rounded text-xl font-bold text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-4 focus-visible:ring-offset-surface md:scroll-mt-8"
          >
            {HEADINGS[kind]}
          </h3>
          {canRename && <ThinInput label="Tariff Name (Optional)" type="text" {...register('name')} />}
          {kind === 'new' && startRange && (
            <div>
              <Controller
                name="valid_from"
                control={control}
                render={({ field }) => (
                  <DatePicker
                    ref={field.ref}
                    label="Valid From"
                    value={field.value}
                    onChange={field.onChange}
                    emptyLabel="Choose a date"
                    min={formatUtcDate(startRange.first)}
                    max={startRange.last ? formatUtcDate(startRange.last) : undefined}
                    required
                    requiredIndicator
                    description={describeStartRange(startRange, version.valid_from, today)}
                    error={errors.valid_from?.message}
                  />
                )}
              />
              <p aria-live="polite" className="mt-1.5 text-sm text-primary">
                {isValidStart && `The ${lastVersionIsCurrent ? 'current prices' : 'prices before these'} will end on ${formatLongDisplayDate(addUtcDays(parseUtcDateInput(validFrom), -1))}.`}
              </p>
            </div>
          )}
          {kind !== 'new' && (
            <div className="space-y-3">
              <LabeledValues
                rows={[
                  ['Valid from', formatLongDisplayDate(version.valid_from)],
                  ...(isEndEditable ? [] : [['Valid to', lastDay] satisfies [string, string]]),
                ]}
              />
              {kind === 'current' && isDirectlyFollowed && (
                <p className="text-sm text-slab-secondary">Upcoming prices start the day after.</p>
              )}
            </div>
          )}
          {isEndEditable && (
            <Controller
              name="valid_to"
              control={control}
              render={({ field }) => (
                <DatePicker
                  ref={field.ref}
                  label="Valid To"
                  value={field.value}
                  onChange={field.onChange}
                  allowEmpty
                  emptyLabel="Open-ended"
                  min={kind === 'new' ? validFrom || undefined : formatUtcDate(version.valid_from)}
                  error={errors.valid_to?.message}
                />
              )}
            />
          )}
        </section>

        <TariffDetailFieldsets
          isAffiliationReadOnly={isStructuredAffiliation(version.affiliation)}
          register={register}
          errors={errors}
          headingLevel={4}
          pricesNote={kind !== 'new'
            ? undefined
            : lastVersionIsCurrent
              ? 'Copied from the current prices.'
              : `Copied from the prices that start on ${formatLongDisplayDate(version.valid_from)}.`}
        />
      </TariffFormShell>
      {pendingSwitch && (
        <DiscardChangesDialog
          pricesLabel={pricesLabel}
          onKeepEditing={() => {
            focusAfterDialogRef.current = pendingSwitch.link;
            setPendingSwitch(null);
          }}
          onDiscard={() => {
            setPendingSwitch(null);
            onSwitch(pendingSwitch.target);
          }}
        />
      )}
      {removalState !== 'closed' && !isOnlyVersion && (
        <RemoveUpcomingPricesDialog
          removal={planUpcomingRemoval(versions, version.id, providerVersions)}
          today={today}
          isPending={isRemovalPending}
          onConfirm={() => saveRemoval({ kind: 'remove-upcoming', versionId: version.id })}
          onKeep={closeRemoval}
        />
      )}
      {removalState !== 'closed' && isOnlyVersion && (
        <DeleteLogicalTariffDialog
          logicalTariffLabel={tariffLabel}
          isDeleting={isRemovalPending}
          // The editor places focus itself, so that another dialog taking over keeps it.
          returnFocus={() => null}
          onConfirm={() => saveRemoval({ kind: 'delete' })}
          onCancel={closeRemoval}
        />
      )}
    </>
  );
}

/** Edits the current or upcoming prices of one tariff, or adds upcoming ones, and switches between them. */
export function TariffVersionEditor({ target, onSwitch, ...props }: TariffVersionEditorProps): React.ReactElement {
  const [switchCount, setSwitchCount] = useState(0);

  // The list may have been scrolled far down, which would hide the versions at the top.
  useLayoutEffect(() => {
    // Without braces the effect would return the promise that browsers give back.
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  return (
    <PriceForm
      {...props}
      // Only the user opens other prices. A day change or a sync must not replace the form
      // and drop its input; saving is then refused with the reason.
      key={`${switchCount}:${target.kind === 'upcoming' ? target.versionId : target.kind}`}
      focusHeading={switchCount > 0}
      onSwitch={(nextTarget) => {
        setSwitchCount((count) => count + 1);
        onSwitch(nextTarget);
      }}
    />
  );
}
