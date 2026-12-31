import type { ChargingPlan, ChargingSession, Provider, ProviderPlanSelection } from '../../../infra/db';
import { createCanonicalSerialization } from '../model/canonicalSerialization';
import { REMOTE_FIELDS } from '../model/remoteRowMapping';

/** Selected fields before date conversion or other domain normalization. */
export type RemoteReviewRow = Record<string, unknown> & { id: string };

/** Domain rows for compatibility checks, with the selected values they were decoded from. */
export interface ReviewedRows<T> {
  decodedRows: T[];
  reviewRows: RemoteReviewRow[];
}

/** Compare the existing canonical copy strictly, even when both names match after normalization. */
export function matchesRemoteProvider(local: Provider, remote: Provider, userId: string): boolean {
  return local.user_id === userId && REMOTE_FIELDS.providers.comparisons.every(({ key, compare }) => {
    if (compare === 'nullish' && local[key] == null) return remote[key] == null;
    if (key === 'deleted_at') return local[key]?.getTime() === remote[key]?.getTime();
    if (key === 'created_at' || key === 'updated_at') return local[key].getTime() === remote[key].getTime();
    return local[key] === remote[key];
  });
}

function serializeComparison<Key extends string>(
  row: Partial<Record<Key, unknown>>,
  fields: readonly { key: Key; compare: 'exact' | 'nullish' }[],
): string {
  const values: Record<string, unknown> = {};
  for (const { key, compare } of fields) {
    const value = row[key];
    values[key] = compare === 'nullish' ? value ?? null : value;
  }
  return createCanonicalSerialization(values);
}

/** Compare decoded versions after the caller has resolved the provider ID. */
export function matchesRemoteChargingPlan(local: ChargingPlan, remote: ChargingPlan): boolean {
  const { comparisons } = REMOTE_FIELDS.charging_plans;
  return serializeComparison(local, comparisons) === serializeComparison(remote, comparisons);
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
    (row) => serializeComparison(row, REMOTE_FIELDS.provider_plan_selections.comparisons),
  );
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
    // Recovery only rebinds plan sessions. Their canonical ad-hoc pricing is always null.
    (row) => serializeComparison({ ...row, ad_hoc_pricing: null }, REMOTE_FIELDS.sessions.comparisons),
  );
}

function areCompatibleRemoteRows<T extends { id: string; provider_id: string }>(
  localRows: readonly T[],
  remoteRows: readonly T[],
  canonicalProviderId: string,
  coveredLocalIds: ReadonlySet<string>,
  serialize: (row: T) => string,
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
      && serialize({
        ...local,
        provider_id: canonicalProviderId,
      }) === serialize(remote);
  });
  if (!compatibleRemoteRows) return false;

  return localRows.every((local) => remoteById.has(local.id) || coveredLocalIds.has(local.id));
}
