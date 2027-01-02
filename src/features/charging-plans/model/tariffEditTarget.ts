import type { ChargingPlan } from '../../../infra/db';
import type { LogicalTariff } from './logicalTariffs';
import { getNewVersionStartRange } from './tariffTimelineRules';

/** Which prices of a tariff the editor shows. Each target has its own address. */
export type TariffEditTarget =
  /** The current prices, or the first upcoming ones while no prices apply. */
  | { kind: 'default' }
  /** One upcoming version. */
  | { kind: 'upcoming'; versionId: string }
  /** Upcoming prices that are being added. */
  | { kind: 'new' };

/** The prices an edit target stands for on a given day. */
export type OpenedPrices =
  | { kind: 'current'; version: ChargingPlan }
  | { kind: 'upcoming'; version: ChargingPlan }
  /** New prices, which start as a copy of the last version. */
  | { kind: 'new'; version: ChargingPlan };

/** Lists the versions that can be edited, in date order. */
export function listEditablePrices({ priceVersions, currentVersion }: LogicalTariff, today: Date): OpenedPrices[] {
  return [
    ...(currentVersion ? [{ kind: 'current' as const, version: currentVersion }] : []),
    ...priceVersions
      .filter((version) => version.valid_from.getTime() > today.getTime())
      .map((version) => ({ kind: 'upcoming' as const, version })),
  ];
}

/** Finds the prices for an edit target, or null when they have started, are gone or cannot be added. */
export function resolveOpenedPrices(tariff: LogicalTariff, target: TariffEditTarget, today: Date): OpenedPrices | null {
  const editable = listEditablePrices(tariff, today);
  const last = editable.at(-1);

  switch (target.kind) {
    case 'default':
      return editable[0] ?? null;
    case 'upcoming':
      return editable.find(({ kind, version }) => kind === 'upcoming' && version.id === target.versionId) ?? null;
    case 'new':
      return last && getNewVersionStartRange(tariff.priceVersions, today) ? { kind: 'new', version: last.version } : null;
  }
}
