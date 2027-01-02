import type { ChargingPlan, Provider } from '../../../infra/db';
import { evaluatePaidTariffSwitch } from './paidTariffSwitch';
import {
  addUtcDays,
  formatLongDisplayDate,
  hasPricePeriod,
  hydrateChargingPlanDates,
  resolveEffectivePlanForDate,
  startOfUtcDay,
} from './logicalTariffs';
import { TariffChangeRefusedError } from './tariffChangeRefusal';
import { assertValidVersion, findVersion, isNamingVersion, type TariffVersionSnapshot } from './tariffTimelineRules';
import { describeFeeConflict, planUpcomingRemoval } from './upcomingRemoval';

/*
 * What each kind of tariff change means: the versions it writes and the mistakes
 * only it can make. The rules shared by all changes are checked by the caller, the
 * tariff timeline module.
 */

/** The existing tariff a change is about, as the user saw it when opening it. */
export interface OpenedTariff {
  userId: string;
  providerId: string;
  name: string;
  openedVersions: readonly TariffVersionSnapshot[];
}

/** Prices and fees of one tariff version in integer cents; a missing price is unavailable, not free. */
export interface TariffPriceInput {
  ac_price_per_kwh?: number;
  dc_price_per_kwh?: number;
  roaming_ac_price_per_kwh?: number;
  roaming_dc_price_per_kwh?: number;
  monthly_base_fee: number;
  session_fee: number;
}

/** What the user enters for one version. A missing value is cleared, so callers must name all of them. */
export interface TariffVersionDetails {
  prices: TariffPriceInput;
  affiliation: ChargingPlan['affiliation'];
  notes: string | undefined;
}

/** Adds a tariff, or a further version to one that was retired. Stored versions are never overwritten. */
export interface AddTariffChange {
  kind: 'add';
  plan: ChargingPlan;
  /** Provider to create together with its first tariff. */
  newProvider?: Provider;
}

/** Edits the prices that apply today; a new name applies to all versions of the tariff. */
export interface EditCurrentChange extends TariffVersionDetails {
  kind: 'edit-current';
  tariff: OpenedTariff;
  versionId: string;
  name: string;
  /** First day after the version, or null for no end. */
  validTo: Date | null;
}

/**
 * Edits prices that have not started yet. Dates stay fixed, because moving them would
 * open a gap or overlap. A new name applies to all versions of the tariff and is only
 * accepted for the version that `isNamingVersion` picks.
 */
export interface EditUpcomingChange extends TariffVersionDetails {
  kind: 'edit-upcoming';
  tariff: OpenedTariff;
  versionId: string;
  name: string;
}

/** Adds upcoming prices, which end the ones applying on their first day. */
export interface AddVersionChange extends TariffVersionDetails {
  kind: 'add-version';
  tariff: OpenedTariff;
  /** First day of the new prices, which must be after today. */
  validFrom: Date;
  /** First day after the version, or null for no end. */
  validTo: Date | null;
}

/** Removes prices that have not started yet. Earlier prices that they directly follow continue in their place. */
export interface RemoveUpcomingChange {
  kind: 'remove-upcoming';
  tariff: OpenedTariff;
  versionId: string;
}

/** Adds temporary prices and, after their last day, the prices they interrupt. */
export interface AddPromotionChange {
  kind: 'add-promotion';
  tariff: OpenedTariff;
  firstDay: Date;
  lastDay: Date;
  prices: TariffPriceInput;
}

/** Ends the tariff after today and cancels its upcoming prices. */
export interface RetireTariffChange {
  kind: 'retire';
  tariff: OpenedTariff;
  /** The day the user confirmed, which must still be today. */
  lastDay: Date;
}

/** Ends the only tariff with a monthly fee where another one with a monthly fee starts. */
export interface SwitchPaidTariffChange {
  kind: 'switch-paid';
  /** Only the version named in the offer may be shortened. */
  incumbentVersionId: string;
  tariff: OpenedTariff;
  /** The tariff that replaces it. */
  plan: ChargingPlan;
}

/** Deletes all versions of a tariff and the plan selections that point at them. */
export interface DeleteTariffChange {
  kind: 'delete';
  tariff: OpenedTariff;
}

/** Everything a user can do to a tariff timeline. */
export type TariffChange =
  | AddTariffChange
  | EditCurrentChange
  | EditUpcomingChange
  | AddVersionChange
  | RemoveUpcomingChange
  | AddPromotionChange
  | RetireTariffChange
  | SwitchPaidTariffChange
  | DeleteTariffChange;

/** One tariff version to save and queue for sync. */
export interface TariffVersionWrite {
  action: 'INSERT' | 'UPDATE' | 'DELETE';
  plan: ChargingPlan;
}

/** Stored state a change decides from. */
export interface TariffChangeContext {
  /** Time of the change; rows the change stamps must use it, as their queue entries do. */
  now: Date;
  /** UTC calendar day captured from the transaction time. */
  today: Date;
  /** Renaming also moves stored rows that never supplied prices. */
  versions: readonly ChargingPlan[];
  /** Price periods of the opened tariff in date order; empty when adding a tariff. */
  priceVersions: readonly ChargingPlan[];
  /** Non-deleted versions of all the user's tariffs at the provider. */
  providerVersions: () => readonly ChargingPlan[];
}

function buildNewVersion(plan: ChargingPlan, now: Date): ChargingPlan {
  return { ...plan, name: (plan.name ?? '').trim(), created_at: now, updated_at: now };
}

/** Copies a version under a new ID, with its name, dates and prices open to change. */
function buildVersionFrom(
  source: ChargingPlan,
  changes: Partial<ChargingPlan> & Pick<ChargingPlan, 'valid_from'>,
  now: Date,
): ChargingPlan {
  return buildNewVersion({ ...source, ...changes, id: crypto.randomUUID() }, now);
}

/** Names every price, so that one left out is cleared instead of kept from another version. */
export function toPriceFields(prices: TariffPriceInput): TariffPriceInput {
  return {
    ac_price_per_kwh: prices.ac_price_per_kwh,
    dc_price_per_kwh: prices.dc_price_per_kwh,
    roaming_ac_price_per_kwh: prices.roaming_ac_price_per_kwh,
    roaming_dc_price_per_kwh: prices.roaming_dc_price_per_kwh,
    monthly_base_fee: prices.monthly_base_fee,
    session_fee: prices.session_fee,
  };
}

function editVersion(version: ChargingPlan, details: TariffVersionDetails, now: Date): ChargingPlan {
  return {
    ...version,
    ...toPriceFields(details.prices),
    affiliation: details.affiliation,
    notes: details.notes,
    updated_at: now,
  };
}

function findReplacedVersion(versions: readonly ChargingPlan[], start: Date): ChargingPlan {
  const replaced = resolveEffectivePlanForDate([...versions], start);

  if (!replaced) {
    throw new TariffChangeRefusedError(
      'dates',
      `This tariff is not active on ${formatLongDisplayDate(start)}. Pick a start date within its validity.`,
    );
  }

  return replaced;
}

/** Saves one edited version and gives all versions of the tariff the same name. */
function renameAll(versions: readonly ChargingPlan[], edited: ChargingPlan, name: string, now: Date): TariffVersionWrite[] {
  return versions.map((version) => ({
    action: 'UPDATE',
    plan: { ...(version.id === edited.id ? edited : version), name, updated_at: now },
  }));
}

function editCurrent(change: EditCurrentChange, { now, priceVersions, versions }: TariffChangeContext): TariffVersionWrite[] {
  const current = findVersion(priceVersions, change.versionId);

  if (current.valid_to && current.valid_to.getTime() <= startOfUtcDay(now).getTime()) {
    throw new TariffChangeRefusedError(
      'dates',
      'These prices have ended. Return to the tariff list and edit the current prices instead.',
    );
  }

  const edited = { ...editVersion(current, change, now), valid_to: change.validTo };
  const name = change.name.trim();

  // A price-only edit must preserve distinct stored names, including legacy whitespace.
  return name === current.name.trim() ? [{ action: 'UPDATE', plan: edited }] : renameAll(versions, edited, name, now);
}

function editUpcoming(change: EditUpcomingChange, { now, priceVersions, versions }: TariffChangeContext): TariffVersionWrite[] {
  const upcoming = findVersion(priceVersions, change.versionId);

  if (upcoming.valid_from.getTime() <= startOfUtcDay(now).getTime()) {
    throw new TariffChangeRefusedError(
      'dates',
      'These prices have already started. Return to the tariff list and edit the current prices instead.',
    );
  }

  const edited = editVersion(upcoming, change, now);
  const name = change.name.trim();

  if (name === upcoming.name.trim()) {
    return [{ action: 'UPDATE', plan: edited }];
  }

  if (!isNamingVersion(priceVersions, upcoming.id, startOfUtcDay(now))) {
    throw new TariffChangeRefusedError(
      'name',
      'The tariff can only be renamed from its current prices, or from its first upcoming prices if it has no current ones.',
    );
  }

  return renameAll(versions, edited, name, now);
}

function addVersion(change: AddVersionChange, { now, priceVersions: versions }: TariffChangeContext): TariffVersionWrite[] {
  if (change.validFrom.getTime() <= startOfUtcDay(now).getTime()) {
    throw new TariffChangeRefusedError('dates', 'New prices must start after today. Pick a later start date.');
  }

  const occupant = versions.find((version) => version.valid_from.getTime() >= change.validFrom.getTime());

  if (occupant) {
    throw new TariffChangeRefusedError(
      'dates',
      `Other prices already start on ${formatLongDisplayDate(occupant.valid_from)}. Edit those prices, or pick a later start date.`,
    );
  }

  const replaced = findReplacedVersion(versions, change.validFrom);

  return [
    { action: 'UPDATE', plan: { ...replaced, valid_to: change.validFrom, updated_at: now } },
    {
      action: 'INSERT',
      plan: buildVersionFrom(replaced, {
        ...toPriceFields(change.prices),
        valid_from: change.validFrom,
        valid_to: change.validTo,
        affiliation: change.affiliation,
        notes: change.notes,
      }, now),
    },
  ];
}

function removeUpcoming(
  change: RemoveUpcomingChange,
  { now, priceVersions: versions, providerVersions }: TariffChangeContext,
): TariffVersionWrite[] {
  const { removed, continued, feeConflict } = planUpcomingRemoval(versions, change.versionId, providerVersions());

  if (removed.valid_from.getTime() <= startOfUtcDay(now).getTime()) {
    throw new TariffChangeRefusedError('dates', 'These prices have already started, so they can no longer be removed.');
  }

  if (versions.length === 1) {
    throw new TariffChangeRefusedError('dates', 'These are the only prices of this tariff. Delete the tariff instead.');
  }

  if (feeConflict) {
    throw new TariffChangeRefusedError('paid-overlap', describeFeeConflict(feeConflict));
  }

  // The server refuses overlapping versions and receives one write at a time, so the deletion goes first.
  return [
    { action: 'DELETE', plan: { ...removed, deleted_at: now, updated_at: now } },
    ...(continued ? [{ action: 'UPDATE' as const, plan: { ...continued, updated_at: now } }] : []),
  ];
}

function addPromotion(change: AddPromotionChange, { now, priceVersions: versions }: TariffChangeContext): TariffVersionWrite[] {
  const { firstDay, lastDay } = change;

  if (lastDay.getTime() < firstDay.getTime()) {
    throw new TariffChangeRefusedError('dates', 'The promotion must not end before it starts.');
  }

  const { name } = change.tariff;
  const replaced = findReplacedVersion(versions, firstDay);

  if (firstDay.getTime() <= replaced.valid_from.getTime()) {
    throw new TariffChangeRefusedError(
      'dates',
      `The promotion must start after ${formatLongDisplayDate(replaced.valid_from)}, when the prices it replaces begin.`,
    );
  }

  const resumesOn = addUtcDays(lastDay, 1);
  const occupant = versions.find(({ valid_from: start }) => (
    start.getTime() >= firstDay.getTime() && start.getTime() <= resumesOn.getTime()
  ));

  if (occupant) {
    throw new TariffChangeRefusedError(
      'dates',
      `Other prices start on ${formatLongDisplayDate(occupant.valid_from)}. The promotion must end at least two days before.`,
    );
  }

  if (replaced.valid_to != null && resumesOn.getTime() >= replaced.valid_to.getTime()) {
    throw new TariffChangeRefusedError(
      'dates',
      `The prices it replaces end on ${formatLongDisplayDate(addUtcDays(replaced.valid_to, -1))}. The promotion must end before that day.`,
    );
  }

  return [
    { action: 'UPDATE', plan: { ...replaced, valid_to: firstDay, updated_at: now } },
    {
      action: 'INSERT',
      plan: buildVersionFrom(replaced, { ...toPriceFields(change.prices), name, valid_from: firstDay, valid_to: resumesOn }, now),
    },
    { action: 'INSERT', plan: buildVersionFrom(replaced, { name, valid_from: resumesOn }, now) },
  ];
}

function retire(change: RetireTariffChange, { now, priceVersions: versions }: TariffChangeContext): TariffVersionWrite[] {
  const today = startOfUtcDay(now);

  if (startOfUtcDay(change.lastDay).getTime() !== today.getTime()) {
    throw new TariffChangeRefusedError(
      'changed',
      'A new day has started since you opened this. Return to the tariff list and try again.',
    );
  }

  const current = resolveEffectivePlanForDate([...versions], today);

  if (!current) {
    throw new TariffChangeRefusedError('dates', 'This tariff has no prices today, so it cannot be retired.');
  }

  return [
    { action: 'UPDATE', plan: { ...current, valid_to: addUtcDays(today, 1), updated_at: now } },
    ...versions
      .filter((version) => version.valid_from.getTime() > today.getTime())
      .map((version) => ({ action: 'DELETE' as const, plan: { ...version, deleted_at: now, updated_at: now } })),
  ];
}

function prepareCandidate(plan: ChargingPlan): ChargingPlan {
  const candidate = hydrateChargingPlanDates(plan);
  // An empty replacement could end a paid tariff without supplying even one day of prices.
  if (candidate.monthly_base_fee > 0 && !hasPricePeriod(candidate)) {
    throw new TariffChangeRefusedError('dates', '“Valid to” must not be before “Valid from”.');
  }
  return candidate;
}

/** Check the submitted dates and scope before looking up or comparing stored timelines. */
export function preparePaidSwitch(change: SwitchPaidTariffChange): SwitchPaidTariffChange {
  const replacement = prepareCandidate(change.plan);

  if (replacement.user_id !== change.tariff.userId || replacement.provider_id !== change.tariff.providerId) {
    throw new Error('A paid tariff switch must stay with one user and provider');
  }

  // Which tariffs conflict can only be told from readable dates.
  assertValidVersion(replacement);

  if (replacement.deleted_at || replacement.monthly_base_fee <= 0) {
    throw new Error('A paid tariff switch requires a replacement with a monthly base fee');
  }

  return { ...change, plan: replacement };
}

function switchPaid(
  change: SwitchPaidTariffChange,
  { now, today, versions, providerVersions }: TariffChangeContext,
): TariffVersionWrite[] {
  const replacement = change.plan;
  const decision = evaluatePaidTariffSwitch(replacement, providerVersions(), today);
  if (decision.kind !== 'eligible') {
    throw new TariffChangeRefusedError(
      'paid-overlap',
      'Switching needs exactly one earlier tariff with a monthly base fee. Correct the existing tariff dates first.',
    );
  }

  const ended = decision.incumbent;
  if (ended.id !== change.incumbentVersionId || !versions.some((version) => version.id === ended.id)) {
    throw new TariffChangeRefusedError('changed', 'The prices to end have changed since you opened this switch.');
  }

  return [
    { action: 'UPDATE', plan: { ...ended, valid_to: replacement.valid_from, updated_at: now } },
    { action: 'INSERT', plan: buildNewVersion(replacement, now) },
  ];
}

/**
 * Returns the versions a change saves, in the order they must reach the server.
 * Throws to refuse what only this kind of change can get wrong.
 */
export function buildTariffWrites(
  change: Exclude<TariffChange, DeleteTariffChange>,
  context: TariffChangeContext,
): TariffVersionWrite[] {
  switch (change.kind) {
    case 'add':
      return [{ action: 'INSERT', plan: buildNewVersion(prepareCandidate(change.plan), context.now) }];
    case 'edit-current':
      return editCurrent(change, context);
    case 'edit-upcoming':
      return editUpcoming(change, context);
    case 'add-version':
      return addVersion(change, context);
    case 'remove-upcoming':
      return removeUpcoming(change, context);
    case 'add-promotion':
      return addPromotion(change, context);
    case 'retire':
      return retire(change, context);
    case 'switch-paid':
      return switchPaid(change, context);
  }
}
