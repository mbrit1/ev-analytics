import type { ChargingPlan } from '../../../infra/db';
import { findPaidTariffConflicts, PaidTariffOverlapError } from './chargingPlanInvariants';
import { buildLogicalTariffs, getLogicalTariffKey } from './logicalTariffs';

/** A paid overlap either identifies one version to shorten or explains why none can be offered. */
export type PaidTariffConflict = { conflicts: readonly ChargingPlan[] } & (
  | { kind: 'eligible'; incumbent: ChargingPlan; versions: readonly ChargingPlan[] }
  | { kind: 'retired'; name: string; finalActiveDate: string }
  | { kind: 'ineligible'; reason: 'multiple' | 'not-earlier' | 'same-tariff' }
);

/** Decides from one provider history, including free prices that can keep a tariff editable. */
export function evaluatePaidTariffSwitch(
  candidate: ChargingPlan,
  providerVersions: readonly ChargingPlan[],
  today: Date,
): { kind: 'none' } | PaidTariffConflict {
  const conflicts = findPaidTariffConflicts(candidate, providerVersions);
  if (!conflicts.length) return { kind: 'none' };

  const affected = new Set(conflicts.map(getLogicalTariffKey));
  const tariffs = buildLogicalTariffs(providerVersions.filter((version) => (
    version.user_id === candidate.user_id && version.provider_id === candidate.provider_id
    && !version.deleted_at && affected.has(getLogicalTariffKey(version))
  )), today);

  // The driver needs a start date beyond every retired tariff, even with multiple overlaps.
  const retired = tariffs.filter(({ lifecycle }) => lifecycle.kind === 'retired')
    .sort((a, b) => (b.lifecycle.finalActiveDate ?? '').localeCompare(a.lifecycle.finalActiveDate ?? ''))[0];
  if (retired?.lifecycle.finalActiveDate) {
    return { kind: 'retired', conflicts, name: retired.name, finalActiveDate: retired.lifecycle.finalActiveDate };
  }

  if (conflicts.length !== 1) return { kind: 'ineligible', conflicts, reason: 'multiple' };
  if (affected.has(getLogicalTariffKey(candidate))) return { kind: 'ineligible', conflicts, reason: 'same-tariff' };

  const [incumbent] = conflicts;
  if (incumbent.valid_from.getTime() >= candidate.valid_from.getTime()) {
    return { kind: 'ineligible', conflicts, reason: 'not-earlier' };
  }

  return { kind: 'eligible', conflicts, incumbent, versions: tariffs[0].versions };
}

/** Only a refused add carries a switch decision from the transaction that found the overlap. */
export class AddPaidTariffOverlapError extends PaidTariffOverlapError {
  readonly decision: PaidTariffConflict;

  constructor(candidate: ChargingPlan, decision: PaidTariffConflict) {
    super(candidate, decision.conflicts);
    this.decision = decision;
  }
}
