import type { ChargingPlan } from '../../../infra/db';
import { periodsOverlap } from './chargingPlanInvariants';
import {
  addUtcDays,
  buildLogicalTariffs,
  formatLongDisplayDate,
  resolveEffectivePlanForDate,
} from './logicalTariffs';
import { TariffChangeRefusedError } from './tariffChangeRefusal';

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

function sortByStart(versions: readonly ChargingPlan[]): ChargingPlan[] {
  return [...versions].sort((left, right) => left.valid_from.getTime() - right.valid_from.getTime());
}

function findOverlap(versions: readonly ChargingPlan[]): [ChargingPlan, ChargingPlan] | null {
  const sorted = sortByStart(versions);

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

  for (const version of sortByStart(versions)) {
    const start = version.valid_from.getTime();

    if (coveredUntil != null && start > coveredUntil) {
      gaps.push({ start: coveredUntil, end: start });
    }

    coveredUntil = Math.max(coveredUntil ?? start, version.valid_to?.getTime() ?? Infinity);
  }

  return gaps;
}

function findNewGap(before: readonly ChargingPlan[], after: readonly ChargingPlan[]): Period | undefined {
  const existing = findGaps(before);

  return findGaps(after).find((gap) => (
    !existing.some((known) => known.start <= gap.start && gap.end <= known.end)
  ));
}

function lastDayBefore(boundary: Date): string {
  return formatLongDisplayDate(addUtcDays(boundary, -1));
}

/**
 * Finds the end date that repairs a stored timeline. Only the current version's
 * end can be edited, so this is the only correction the user can make.
 */
function findRepairingEnd(stored: readonly ChargingPlan[], now: Date): Date | null {
  const current = resolveEffectivePlanForDate([...stored], now);
  const next = current && sortByStart(stored).find((version) => (
    version.valid_from.getTime() > current.valid_from.getTime()
  ));

  if (!current || !next) {
    return null;
  }

  const repaired = stored.map((version) => (
    version.id === current.id ? { ...version, valid_to: next.valid_from } : version
  ));

  return findOverlap(repaired) || findNewGap(stored, repaired) ? null : next.valid_from;
}

function describeRepair(stored: readonly ChargingPlan[], now: Date): string {
  const repairingEnd = findRepairingEnd(stored, now);

  if (repairingEnd) {
    return `In Edit Tariff, set “Valid to” to ${lastDayBefore(repairingEnd)}.`;
  }

  return findOverlap(stored)
    ? 'These dates cannot be corrected. Delete the tariff and add it again.'
    : 'Choose dates that do not overlap.';
}

/**
 * Refuses a change that leaves one tariff with overlapping versions, including
 * an overlap that was there before.
 */
export function assertNoOverlap({ stored, resulting, openedIds, now }: {
  /** Versions of the tariff before the change. */
  stored: readonly ChargingPlan[];
  /** Versions of the tariff after the change. */
  resulting: readonly ChargingPlan[];
  /** Versions of the tariff the user is changing, which may be another one. */
  openedIds: ReadonlySet<string>;
  now: Date;
}): void {
  const overlap = findOverlap(resulting);

  if (!overlap) {
    return;
  }

  const occupants = overlap.filter((version) => (
    !openedIds.has(version.id) && stored.some((other) => other.id === version.id)
  ));

  if (occupants.length === 1) {
    const [occupant] = occupants;
    const name = occupant.name.trim();

    throw new TariffChangeRefusedError(
      'overlap',
      `${name ? `“${name}”` : 'The tariff without a name'} already has prices from ${formatLongDisplayDate(occupant.valid_from)}`
      + `${occupant.valid_to ? ` to ${lastDayBefore(occupant.valid_to)}` : ''}. Choose dates outside this period or another name.`,
    );
  }

  const [earlier, later] = overlap;
  const name = earlier.name.trim();

  throw new TariffChangeRefusedError(
    'overlap',
    `The prices of ${name ? `“${name}”` : 'this tariff'} from ${formatLongDisplayDate(earlier.valid_from)} and from `
    + `${formatLongDisplayDate(later.valid_from)} overlap. ${describeRepair(stored, now)}`,
  );
}

/** Refuses an edit that creates or widens a period without prices; existing gaps may stay. */
export function assertNoNewGap(before: readonly ChargingPlan[], after: readonly ChargingPlan[]): void {
  const gap = findNewGap(before, after);

  if (gap) {
    const lastDay = lastDayBefore(new Date(gap.end));

    throw new TariffChangeRefusedError(
      'gap',
      `This would leave no prices from ${formatLongDisplayDate(new Date(gap.start))} to ${lastDay}. `
      + `Set “Valid to” to ${lastDay} or leave it unchanged.`,
    );
  }
}
