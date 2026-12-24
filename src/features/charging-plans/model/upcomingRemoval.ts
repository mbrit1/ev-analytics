import type { ChargingPlan } from '../../../infra/db';
import { findPaidTariffConflicts } from './chargingPlanInvariants';
import { addUtcDays, formatLongDisplayDate, sortPlansByStartDate } from './logicalTariffs';
import { findFollowingVersion, findVersion } from './tariffTimelineRules';

/** What removing upcoming prices does to the other versions of the tariff. */
export interface UpcomingRemoval {
  removed: ChargingPlan;
  /** The version before the removed one, as it is now. */
  earlier: ChargingPlan | null;
  /** The version after the removed one. */
  later: ChargingPlan | null;
  /** The earlier version with its new end, or null when the removed prices follow a gap or come first. */
  continued: ChargingPlan | null;
  /** The first version of another tariff whose monthly fee would overlap that of the continued one. */
  feeConflict: ChargingPlan | null;
}

/**
 * Works out what removing one upcoming version changes. The confirmation and the
 * saved change both use it, so the user confirms what is then written.
 */
export function planUpcomingRemoval(
  versions: readonly ChargingPlan[],
  versionId: string,
  providerVersions: readonly ChargingPlan[],
): UpcomingRemoval {
  const removed = findVersion(versions, versionId);
  const earlier = sortPlansByStartDate(versions)
    .filter((version) => version.valid_from.getTime() < removed.valid_from.getTime())
    .at(-1);
  // Earlier prices that overlap the removed ones also end where those do, which repairs the overlap.
  const reachesRemoved = earlier != null
    && (earlier.valid_to == null || earlier.valid_to.getTime() >= removed.valid_from.getTime());
  const continued = reachesRemoved ? { ...earlier, valid_to: removed.valid_to ?? null } : null;
  const otherTariffs = providerVersions.filter(({ id }) => !versions.some((version) => version.id === id));

  return {
    removed,
    earlier: earlier ?? null,
    later: findFollowingVersion(versions, removed) ?? null,
    continued,
    feeConflict: (continued && sortPlansByStartDate(findPaidTariffConflicts(continued, otherTariffs))[0]) ?? null,
  };
}

/** States in one or two sentences what the tariff looks like once the prices are removed. */
export function describeUpcomingRemoval({ earlier, later, continued }: UpcomingRemoval, today: Date): string {
  const formatLastDay = (end: Date) => formatLongDisplayDate(addUtcDays(end, -1));

  if (continued) {
    const prices = continued.valid_from.getTime() <= today.getTime()
      ? 'The current prices'
      : `The prices from ${formatLongDisplayDate(continued.valid_from)}`;

    return `${prices} will continue ${continued.valid_to ? `until ${formatLastDay(continued.valid_to)}` : 'with no end date'}.`;
  }

  const gapStart = earlier?.valid_to;

  if (!gapStart) {
    return later ? `This tariff will start on ${formatLongDisplayDate(later.valid_from)}.` : 'This tariff will have no prices.';
  }

  const hasEnded = gapStart.getTime() <= today.getTime();

  if (later) {
    const period = hasEnded ? 'until' : `from ${formatLongDisplayDate(gapStart)} to`;

    return `There will be no prices ${period} ${formatLastDay(later.valid_from)}.`;
  }

  return hasEnded
    ? `The earlier prices ended on ${formatLastDay(gapStart)}. This tariff will move to Retired tariffs and can no longer be edited.`
    : `This tariff will end on ${formatLastDay(gapStart)}.`;
}
