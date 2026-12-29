import type { ChargingSession, ProviderPlanSelection } from '../../../infra/db';
import { createCanonicalSerialization } from '../model/canonicalSerialization';

/** Selected fields before date conversion or other domain normalization. */
export type RemoteReviewRow = Record<string, unknown> & { id: string };

/** Domain rows for compatibility checks, with the selected values they were decoded from. */
export interface ReviewedRows<T> {
  decodedRows: T[];
  reviewRows: RemoteReviewRow[];
}

export function areCompatibleRemoteSelections(
  localSelections: readonly ProviderPlanSelection[],
  remoteSelections: readonly ProviderPlanSelection[],
  canonicalProviderId: string,
  coveredLocalIds: ReadonlySet<string> = new Set(),
): boolean {
  return areCompatibleRemoteRows(
    localSelections,
    remoteSelections,
    canonicalProviderId,
    coveredLocalIds,
    toCanonicalRemoteSelectionShape,
  );
}

function toCanonicalRemoteSelectionShape(selection: ProviderPlanSelection): Record<string, unknown> {
  return {
    id: selection.id,
    user_id: selection.user_id,
    provider_id: selection.provider_id,
    tariff_plan_id: selection.tariff_plan_id,
    valid_from: selection.valid_from,
    valid_to: selection.valid_to ?? null,
    price_snapshot: selection.price_snapshot,
    created_at: selection.created_at,
    updated_at: selection.updated_at,
    deleted_at: selection.deleted_at ?? null,
  };
}

export function areCompatibleRemoteSessions(
  localSessions: readonly Extract<ChargingSession, { session_mode: 'plan' }>[],
  remoteSessions: readonly Extract<ChargingSession, { session_mode: 'plan' }>[],
  canonicalProviderId: string,
  coveredLocalIds: ReadonlySet<string> = new Set(),
): boolean {
  return areCompatibleRemoteRows(
    localSessions,
    remoteSessions,
    canonicalProviderId,
    coveredLocalIds,
    toCanonicalRemoteSessionShape,
  );
}

function areCompatibleRemoteRows<T extends { id: string; provider_id: string }>(
  localRows: readonly T[],
  remoteRows: readonly T[],
  canonicalProviderId: string,
  coveredLocalIds: ReadonlySet<string>,
  toCanonicalShape: (row: T) => Record<string, unknown>,
): boolean {
  const localById = new Map(localRows.map((row) => [row.id, row]));
  const remoteById = new Map<string, T>();
  for (const remote of remoteRows) {
    if (remoteById.has(remote.id)) return false;
    remoteById.set(remote.id, remote);
  }

  const compatibleRemoteRows = remoteRows.every((remote) => {
    const local = localById.get(remote.id);
    return local !== undefined
      && remote.provider_id === canonicalProviderId
      && createCanonicalSerialization(toCanonicalShape({
        ...local,
        provider_id: canonicalProviderId,
      })) === createCanonicalSerialization(toCanonicalShape(remote));
  });
  if (!compatibleRemoteRows) return false;

  return localRows.every((local) => remoteById.has(local.id) || coveredLocalIds.has(local.id));
}

function toCanonicalRemoteSessionShape(
  session: Extract<ChargingSession, { session_mode: 'plan' }>,
): Record<string, unknown> {
  return {
    id: session.id,
    user_id: session.user_id,
    session_timestamp: session.session_timestamp,
    provider_id: session.provider_id,
    provider_name_snapshot: session.provider_name_snapshot,
    charging_plan_name_snapshot: session.charging_plan_name_snapshot ?? null,
    charging_type: session.charging_type,
    kwh_billed: session.kwh_billed,
    kwh_added: session.kwh_added ?? null,
    total_cost: session.total_cost,
    session_mode: session.session_mode,
    tariff_plan_id: session.tariff_plan_id,
    ad_hoc_pricing: null,
    plan_selection_id: session.plan_selection_id ?? null,
    price_snapshot: session.price_snapshot ?? null,
    odometer_km: session.odometer_km ?? null,
    start_soc_percentage: session.start_soc_percentage ?? null,
    end_soc_percentage: session.end_soc_percentage ?? null,
    notes: session.notes ?? null,
    applied_price_per_kwh: session.applied_price_per_kwh ?? null,
    applied_ac_price_per_kwh: session.applied_ac_price_per_kwh ?? null,
    applied_dc_price_per_kwh: session.applied_dc_price_per_kwh ?? null,
    applied_roaming_ac_price_per_kwh: session.applied_roaming_ac_price_per_kwh ?? null,
    applied_roaming_dc_price_per_kwh: session.applied_roaming_dc_price_per_kwh ?? null,
    applied_monthly_base_fee: session.applied_monthly_base_fee ?? null,
    applied_session_fee: session.applied_session_fee,
    created_at: session.created_at,
    updated_at: session.updated_at,
    deleted_at: session.deleted_at ?? null,
  };
}
