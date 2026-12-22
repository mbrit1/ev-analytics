import { useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { buildLogicalTariffs, type LogicalTariff } from '../model/logicalTariffs';
import {
  createSuccessorTariffVersion,
  deleteLogicalTariff as deleteLogicalTariffService,
  getChargingPlanVersions,
  retireLogicalTariff as retireLogicalTariffService,
  saveChargingPlan,
  scheduleTemporaryPromotion,
  switchActivePaidTariff as switchActivePaidTariffService,
  type SwitchActivePaidTariffInput,
  type LogicalTariffIdentityInput,
  type RetireLogicalTariffInput,
  type CreateSuccessorTariffVersionInput,
  type ScheduleTemporaryPromotionInput,
  type UpdateCurrentTariffVersionInput,
  updateCurrentTariffVersion as updateCurrentTariffVersionService,
  type UpdateScheduledTariffVersionInput,
  updateScheduledTariffVersion,
} from '../services/planService';
import {
  createProviderWithTariff,
  type CreateProviderWithTariffInput,
} from '../services/providerTariffService';
import type { ChargingPlan } from '../../../infra/db';
import { useAuth } from '../../auth';
import { useUtcToday } from './useUtcToday';

export interface UseChargingPlansResult {
  /** Full tariff version history, including past and future scheduled versions. */
  planVersions: ChargingPlan[];
  isLoading: boolean;
  addChargingPlan: (plan: ChargingPlan) => Promise<void>;
  addProviderWithFirstTariff: (input: CreateProviderWithTariffInput) => Promise<void>;
  logicalTariffs: LogicalTariff[];
  updateCurrentVersion: (input: UpdateCurrentTariffVersionInput) => Promise<void>;
  updateScheduledVersion: (input: UpdateScheduledTariffVersionInput) => Promise<void>;
  createSuccessorVersion: (input: CreateSuccessorTariffVersionInput) => Promise<void>;
  schedulePromotion: (input: ScheduleTemporaryPromotionInput) => Promise<void>;
  deleteLogicalTariff: (input: LogicalTariffIdentityInput) => Promise<void>;
  retireLogicalTariff: (input: RetireLogicalTariffInput) => Promise<void>;
  switchActivePaidTariff: (input: SwitchActivePaidTariffInput) => Promise<void>;
}

/**
 * Subscribes components to active charging plans and exposes write operations.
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

  const addChargingPlan = async (plan: ChargingPlan) => {
    // saveChargingPlan handles both new records and edits based on id.
    await saveChargingPlan(plan);
  };

  const addProviderWithFirstTariff = async (input: CreateProviderWithTariffInput) => {
    await createProviderWithTariff(input);
  };

  const updateCurrentVersion = async (input: UpdateCurrentTariffVersionInput) => {
    await updateCurrentTariffVersionService(input);
  };

  const updateScheduledVersion = async (input: UpdateScheduledTariffVersionInput) => {
    await updateScheduledTariffVersion(input);
  };

  const createSuccessorVersion = async (input: CreateSuccessorTariffVersionInput) => {
    await createSuccessorTariffVersion(input);
  };

  const schedulePromotion = async (input: ScheduleTemporaryPromotionInput) => {
    await scheduleTemporaryPromotion(input);
  };

  const deleteLogicalTariff = async (input: LogicalTariffIdentityInput) => {
    await deleteLogicalTariffService(input);
  };

  const retireLogicalTariff = async (input: RetireLogicalTariffInput) => {
    await retireLogicalTariffService(input);
  };

  const switchActivePaidTariff = async (input: SwitchActivePaidTariffInput) => {
    await switchActivePaidTariffService(input);
  };

  return {
    planVersions: versions ?? [],
    logicalTariffs,
    isLoading: versions === undefined,
    addChargingPlan,
    addProviderWithFirstTariff,
    updateCurrentVersion,
    updateScheduledVersion,
    createSuccessorVersion,
    schedulePromotion,
    deleteLogicalTariff,
    retireLogicalTariff,
    switchActivePaidTariff,
  };
}
