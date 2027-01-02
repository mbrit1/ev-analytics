import type { ChargingPlan } from '../../../infra/db';
import { periodsOverlap } from './chargingPlanInvariants';
import {
  addUtcDays,
  buildLogicalTariffs,
  formatLongDisplayDate,
  formatUtcDate,
  resolveEffectivePlanForDate,
  sortPlansByStartDate,
} from './logicalTariffs';
import { quoteTariffName, TariffChangeRefusedError } from './tariffChangeRefusal';

/** Version fields captured when the user opened a form or confirmation, used to detect stale writes. */
export interface TariffVersionSnapshot {
  id: string;
  updated_at: Date;
  valid_from: Date;
  valid_to: Date | null;
}

interface Period {
  start: number;
  end: number;
}

const PRICE_FIELD_LABELS = {
  ac_price_per_kwh: 'AC price',
  dc_price_per_kwh: 'DC price',
  roaming_ac_price_per_kwh: 'Roaming AC price',
  roaming_dc_price_per_kwh: 'Roaming DC price',
  monthly_base_fee: 'Monthly base fee',
  session_fee: 'Session fee',
} as const;

/** Refuses unreadable dates and an end before the start. */
export function assertValidInterval(plan: ChargingPlan): void {
  const validFrom = plan.valid_from.getTime();
  const validTo = plan.valid_to?.getTime() ?? null;

  if (Number.isNaN(validFrom) || Number.isNaN(validTo)) {
    throw new TariffChangeRefusedError('dates', 'Enter a valid date.');
  }

  if (validTo != null && validTo < validFrom) {
    throw new TariffChangeRefusedError('dates', '“Valid to” must not be before “Valid from”.');
  }
}

/** Refuses a tariff version with invalid dates, money or no pricing at all. */
export function assertValidVersion(plan: ChargingPlan): void {
  assertValidInterval(plan);

  for (const [field, label] of Object.entries(PRICE_FIELD_LABELS)) {
    const isFee = field === 'monthly_base_fee' || field === 'session_fee';
    const cents = plan[field as keyof typeof PRICE_FIELD_LABELS];

    if (cents == null && !isFee) {
      continue;
    }

    if (!Number.isInteger(cents)) {
      throw new TariffChangeRefusedError('prices', `${label} must be a whole number of cents.`);
    }

    if (cents! < 0) {
      throw new TariffChangeRefusedError('prices', `${label} must not be negative.`);
    }
  }

  const hasMeaningfulPricing = [
    plan.ac_price_per_kwh,
    plan.dc_price_per_kwh,
    plan.roaming_ac_price_per_kwh,
    plan.roaming_dc_price_per_kwh
  ].some((value) => value != null)
    || plan.monthly_base_fee > 0
    || plan.session_fee > 0;

  if (!hasMeaningfulPricing) {
    throw new TariffChangeRefusedError('prices', 'Enter at least one price or fee.');
  }
}

/** Captures the versions of a tariff at the moment the user opens it. */
export function snapshotTariffVersions(versions: readonly ChargingPlan[]): TariffVersionSnapshot[] {
  return versions.map((version) => ({
    id: version.id,
    updated_at: version.updated_at,
    valid_from: version.valid_from,
    valid_to: version.valid_to ?? null,
  }));
}

/** Refusal for a change based on a tariff that has since been changed elsewhere. */
export function buildChangedSinceOpenedError(): TariffChangeRefusedError {
  return new TariffChangeRefusedError(
    'changed',
    'This tariff changed since you opened it. Return to the tariff list and open it again.',
  );
}

/** Refuses a change when any version was changed, added or removed after the user opened the tariff. */
export function assertUnchangedSinceOpened(
  stored: readonly ChargingPlan[],
  opened: readonly TariffVersionSnapshot[],
): void {
  const openedById = new Map(opened.map((version) => [version.id, version]));
  const isUnchanged = openedById.size === stored.length && snapshotTariffVersions(stored).every((version) => {
    const seen = openedById.get(version.id);

    return seen != null
      && seen.updated_at.getTime() === version.updated_at.getTime()
      && seen.valid_from.getTime() === version.valid_from.getTime()
      && (seen.valid_to?.getTime() ?? null) === (version.valid_to?.getTime() ?? null);
  });

  if (!isUnchanged) {
    throw buildChangedSinceOpenedError();
  }
}

/** Keeps a tariff without current or upcoming prices read-only. */
export function assertNotRetired(versions: readonly ChargingPlan[], now: Date): void {
  const [tariff] = buildLogicalTariffs([...versions], now);

  if (tariff?.lifecycle.kind === 'retired') {
    throw new TariffChangeRefusedError(
      'retired',
      'This tariff is retired and can no longer be changed. Add it again to use it.',
    );
  }
}

/** Finds the version a change names. Fails when it is not part of the tariff. */
export function findVersion(versions: readonly ChargingPlan[], id: string): ChargingPlan {
  const version = versions.find((other) => other.id === id);

  if (!version) {
    throw new Error('This tariff version no longer exists.');
  }

  return version;
}

/** Finds the first version of the timeline that starts after the given one. */
export function findFollowingVersion(
  versions: readonly ChargingPlan[],
  version: ChargingPlan,
): ChargingPlan | undefined {
  return sortPlansByStartDate(versions).find((other) => other.valid_from.getTime() > version.valid_from.getTime());
}

/**
 * Whether the tariff can be renamed from this version: from its current prices, or
 * from its first upcoming ones while no prices apply.
 */
export function isNamingVersion(versions: readonly ChargingPlan[], versionId: string, today: Date): boolean {
  const naming = resolveEffectivePlanForDate([...versions], today)
    ?? sortPlansByStartDate(versions).find((version) => version.valid_from.getTime() > today.getTime());

  return naming?.id === versionId;
}

/** Days on which new prices can start. Both ends are included. */
export interface NewVersionStartRange {
  first: Date;
  /** The last day of the tariff, or null when it has no end. */
  last: Date | null;
}

/**
 * Finds the days on which prices can be added after the last version: after today,
 * after that version starts and while it applies. Returns null when no day is left.
 */
export function getNewVersionStartRange(versions: readonly ChargingPlan[], today: Date): NewVersionStartRange | null {
  const lastVersion = sortPlansByStartDate(versions).at(-1);

  if (!lastVersion) {
    return null;
  }

  const first = addUtcDays(new Date(Math.max(today.getTime(), lastVersion.valid_from.getTime())), 1);
  const last = lastVersion.valid_to ? addUtcDays(lastVersion.valid_to, -1) : null;

  return last && last.getTime() < first.getTime() ? null : { first, last };
}

function findOverlap(versions: readonly ChargingPlan[]): [ChargingPlan, ChargingPlan] | null {
  const sorted = sortPlansByStartDate(versions);

  for (const [index, earlier] of sorted.entries()) {
    const later = sorted.slice(index + 1).find((other) => (
      periodsOverlap(earlier.valid_from, earlier.valid_to, other.valid_from, other.valid_to)
    ));

    if (later) {
      return [earlier, later];
    }
  }

  return null;
}

function findGaps(versions: readonly ChargingPlan[]): Period[] {
  const gaps: Period[] = [];
  let coveredUntil: number | null = null;

  for (const version of sortPlansByStartDate(versions)) {
    const start = version.valid_from.getTime();

    if (coveredUntil != null && start > coveredUntil) {
      gaps.push({ start: coveredUntil, end: start });
    }

    coveredUntil = Math.max(coveredUntil ?? start, version.valid_to?.getTime() ?? Infinity);
  }

  return gaps;
}

/** Ends every version where the next one starts, so that an overlap cannot hide a gap behind it. */
function withoutOverlaps(versions: readonly ChargingPlan[]): ChargingPlan[] {
  return versions.map((version) => {
    const next = findFollowingVersion(versions, version);
    const overlapsNext = next != null
      && (version.valid_to == null || version.valid_to.getTime() > next.valid_from.getTime());

    return overlapsNext ? { ...version, valid_to: next.valid_from } : version;
  });
}

function findNewGap(before: readonly ChargingPlan[], after: readonly ChargingPlan[]): Period | undefined {
  const existing = findGaps(withoutOverlaps(before));

  return findGaps(after).find((gap) => (
    !existing.some((known) => known.start <= gap.start && gap.end <= known.end)
  ));
}

function lastDayBefore(boundary: Date): string {
  return formatLongDisplayDate(addUtcDays(boundary, -1));
}

/**
 * Finds the end date that repairs a stored timeline on a given day. Only the
 * version that applies on that day can get another end, so this is the only
 * correction the user can make.
 */
function findRepairingEnd(stored: readonly ChargingPlan[], at: Date): Date | null {
  const current = resolveEffectivePlanForDate([...stored], at);
  const next = current && findFollowingVersion(stored, current);

  if (!current || !next) {
    return null;
  }

  const repaired = stored.map((version) => (
    version.id === current.id ? { ...version, valid_to: next.valid_from } : version
  ));

  return findOverlap(repaired) ? null : next.valid_from;
}

function describeRepair(stored: readonly ChargingPlan[], now: Date): string {
  const repairingEnd = findRepairingEnd(stored, now);

  if (repairingEnd) {
    return `In Edit Tariff, set “Valid to” to ${lastDayBefore(repairingEnd)}.`;
  }

  const overlap = findOverlap(stored);

  if (!overlap) {
    return 'Choose dates that do not overlap.';
  }

  const editableFrom = overlap[0].valid_from;

  return editableFrom.getTime() > now.getTime() && findRepairingEnd(stored, editableFrom)
    ? `You can correct this in Edit Tariff from ${formatLongDisplayDate(editableFrom)}, or delete the tariff and add it again now.`
    : 'These dates cannot be corrected. Delete the tariff and add it again.';
}

/**
 * Refuses a change that leaves one tariff with overlapping versions, including
 * an overlap that was there before.
 */
export function assertNoOverlap({ stored, resulting, opened, now }: {
  /** Versions of the tariff before the change. */
  stored: readonly ChargingPlan[];
  /** Versions of the tariff after the change. */
  resulting: readonly ChargingPlan[];
  /** Versions of the tariff the user is changing, which has another name when the change renames it. */
  opened: readonly ChargingPlan[];
  now: Date;
}): void {
  const overlap = findOverlap(resulting);

  if (!overlap) {
    return;
  }

  const isIn = (versions: readonly ChargingPlan[], { id }: ChargingPlan) => versions.some((other) => other.id === id);
  const occupants = overlap.filter((version) => isIn(stored, version) && !isIn(opened, version));

  if (occupants.length === 1) {
    const [occupant] = occupants;

    throw new TariffChangeRefusedError(
      'overlap',
      `${quoteTariffName(occupant.name, 'The tariff without a name')} already has prices from ${formatLongDisplayDate(occupant.valid_from)}`
      + `${occupant.valid_to ? ` to ${lastDayBefore(occupant.valid_to)}` : ''}. Choose dates outside this period or another name.`,
    );
  }

  const [earlier, later] = overlap;
  const broken = occupants.length === 0 ? opened : stored;

  throw new TariffChangeRefusedError(
    'overlap',
    `The prices of ${quoteTariffName(broken[0]?.name ?? '', 'this tariff')} from ${formatLongDisplayDate(earlier.valid_from)} and from `
    + `${formatLongDisplayDate(later.valid_from)} overlap. ${describeRepair(broken, now)}`,
  );
}

/** The active-version unique index reserves a start even when the stored period covers no days. */
export function assertDistinctVersionStarts(versions: readonly ChargingPlan[]): void {
  const starts = new Set<string>();
  for (const version of versions) {
    // The database indexes lower(name) and a UTC date. Legacy names can include surrounding spaces.
    const start = `${formatUtcDate(version.valid_from)}:${version.name.toLowerCase()}`;
    if (starts.has(start)) {
      throw new TariffChangeRefusedError(
        'dates',
        `This tariff already has a version starting on ${formatLongDisplayDate(version.valid_from)}. Choose another date or name.`,
      );
    }
    starts.add(start);
  }
}

/** Refuses an edit that creates or widens a period without prices; existing gaps may stay. */
export function assertNoNewGap(before: readonly ChargingPlan[], after: readonly ChargingPlan[]): void {
  const gap = findNewGap(before, after);

  if (gap) {
    const lastDay = lastDayBefore(new Date(gap.end));

    throw new TariffChangeRefusedError(
      'gap',
      `This would leave no prices from ${formatLongDisplayDate(new Date(gap.start))} to ${lastDay}. `
      + `Set “Valid to” to ${lastDay}${findOverlap(before) ? '' : ' or leave it unchanged'}.`,
    );
  }
}
