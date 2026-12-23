import { useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { buildLogicalTariffs, type LogicalTariff } from '../model/logicalTariffs';
import type { TariffChange } from '../model/tariffChanges';
import { getChargingPlanVersions } from '../services/planService';
import { changeTariff } from '../services/tariffTimeline';
import type { ChargingPlan } from '../../../infra/db';
import { useAuth } from '../../auth';
import { useUtcToday } from './useUtcToday';

export interface UseChargingPlansResult {
  /** Full tariff version history, including past and future scheduled versions. */
  planVersions: ChargingPlan[];
  isLoading: boolean;
  logicalTariffs: LogicalTariff[];
  /** Saves and queues one change, or refuses it and writes nothing. */
  changeTariff: (change: TariffChange) => Promise<void>;
}

/**
 * Subscribes components to active charging plans and exposes the one function that changes them.
 *
 * Dexie live queries re-run after local tariff changes, giving the UI immediate
 * feedback while the sync outbox handles remote persistence separately.
 */
export function useChargingPlans(): UseChargingPlansResult {
  const { user } = useAuth();
  const today = useUtcToday();
  const versions = useLiveQuery(async () => {
    if (!user) return [];
    return getChargingPlanVersions(user.id);
  }, [user?.id]);
  const logicalTariffs = useMemo(
    () => buildLogicalTariffs(versions ?? [], today),
    [today, versions]
  );

  return {
    planVersions: versions ?? [],
    logicalTariffs,
    isLoading: versions === undefined,
    changeTariff,
  };
}
