/*
 * The one place that names the remote tables and columns and turns local rows
 * into upload payloads. Pure: queries, ownership and errors stay with the callers.
 * See ADR 015.
 */
import type {
  ChargingPlan,
  ChargingSession,
  Provider,
  ProviderPlanSelection,
  SyncOutbox,
} from '../../../infra/db';
import { toRemoteAffiliation } from './affiliationWire';

/** Remote table of each locally queued table. */
export const REMOTE_TABLES = {
  providers: 'providers',
  charging_plans: 'charging_plans',
  provider_plan_selections: 'provider_plan_selections',
  sessions: 'charging_sessions',
} as const satisfies Record<SyncOutbox['table_name'], string>;

const PROVIDER_COLUMNS = [
  'id',
  'user_id',
  'name',
  'created_at',
  'updated_at',
  'deleted_at',
] as const satisfies readonly (keyof Provider)[];
const CHARGING_PLAN_COLUMNS = [
  'id',
  'user_id',
  'provider_id',
  'name',
  'valid_from',
  'valid_to',
  'ac_price_per_kwh',
  'dc_price_per_kwh',
  'roaming_ac_price_per_kwh',
  'roaming_dc_price_per_kwh',
  'monthly_base_fee',
  'session_fee',
  'affiliation',
  'notes',
  'created_at',
  'updated_at',
  'deleted_at',
] as const satisfies readonly (keyof ChargingPlan)[];
const PROVIDER_PLAN_SELECTION_COLUMNS = [
  'id',
  'user_id',
  'provider_id',
  'tariff_plan_id',
  'valid_from',
  'valid_to',
  'price_snapshot',
  'created_at',
  'updated_at',
  'deleted_at',
] as const satisfies readonly (keyof ProviderPlanSelection)[];
const CHARGING_SESSION_COLUMNS = [
  'id',
  'user_id',
  'session_timestamp',
  'provider_id',
  'provider_name_snapshot',
  'charging_plan_name_snapshot',
  'charging_type',
  'kwh_billed',
  'kwh_added',
  'total_cost',
  'session_mode',
  'tariff_plan_id',
  'ad_hoc_pricing',
  'plan_selection_id',
  'price_snapshot',
  'odometer_km',
  'start_soc_percentage',
  'end_soc_percentage',
  'notes',
  'applied_price_per_kwh',
  'applied_ac_price_per_kwh',
  'applied_dc_price_per_kwh',
  'applied_roaming_ac_price_per_kwh',
  'applied_roaming_dc_price_per_kwh',
  'applied_monthly_base_fee',
  'applied_session_fee',
  'created_at',
  'updated_at',
  'deleted_at',
] as const satisfies readonly (keyof ChargingSession)[];

const REMOTE_COLUMNS = {
  providers: PROVIDER_COLUMNS,
  charging_plans: CHARGING_PLAN_COLUMNS,
  provider_plan_selections: PROVIDER_PLAN_SELECTION_COLUMNS,
  sessions: CHARGING_SESSION_COLUMNS,
} as const satisfies Record<SyncOutbox['table_name'], readonly string[]>;

/** Columns requested when reading each table, keyed by local table name. */
export const REMOTE_SELECTS: Record<SyncOutbox['table_name'], string> = {
  providers: REMOTE_COLUMNS.providers.join(', '),
  charging_plans: REMOTE_COLUMNS.charging_plans.join(', '),
  provider_plan_selections: REMOTE_COLUMNS.provider_plan_selections.join(', '),
  sessions: REMOTE_COLUMNS.sessions.join(', '),
};

/** Preserve original values and absent keys for the columns in the SELECT. */
export function selectRemoteFields(table: SyncOutbox['table_name'], row: object): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of REMOTE_COLUMNS[table]) {
    if (Object.hasOwn(row, key)) fields[key] = (row as Record<string, unknown>)[key];
  }
  return fields;
}

/** Provider as returned by the remote catalog. */
export interface RemoteProvider {
  id: string;
  user_id: string;
  name: string;
  created_at: string | Date;
  updated_at: string | Date;
  deleted_at?: string | Date | null;
}

function isDateLike(value: unknown): value is string | Date {
  return (typeof value === 'string' && !Number.isNaN(Date.parse(value))) || value instanceof Date;
}

/** Parse date metadata for recovery. */
export function asDate(value: unknown): Date | null {
  if (!isDateLike(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Require a parseable date during hydration. */
export function parseRemoteDate(value: unknown, fieldName: string, recordName = 'charging session'): Date {
  if (!(typeof value === 'string' || value instanceof Date)) {
    throw new Error(`Invalid ${recordName} ${fieldName}`);
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ${recordName} ${fieldName}`);
  }

  return parsed;
}

/** Normalize provider timestamps during hydration. */
export function normalizeRemoteProvider(provider: RemoteProvider): Provider {
  return {
    ...provider,
    created_at: parseRemoteDate(provider.created_at, 'created_at', 'provider'),
    updated_at: parseRemoteDate(provider.updated_at, 'updated_at', 'provider'),
    deleted_at: provider.deleted_at == null
      ? undefined
      : parseRemoteDate(provider.deleted_at, 'deleted_at', 'provider'),
  } as Provider;
}

/** Check the provider shape during recovery. */
export function isRemoteProvider(value: unknown): value is RemoteProvider {
  if (!value || typeof value !== 'object') return false;
  const provider = value as Record<string, unknown>;
  return typeof provider.id === 'string'
    && typeof provider.user_id === 'string'
    && typeof provider.name === 'string'
    && asDate(provider.created_at) !== null
    && asDate(provider.updated_at) !== null
    && (provider.deleted_at === undefined || provider.deleted_at === null || asDate(provider.deleted_at) !== null);
}

/** Project a verified canonical provider before writing it locally. */
export function toLocalProvider(remote: RemoteProvider): Provider {
  const createdAt = asDate(remote.created_at);
  const updatedAt = asDate(remote.updated_at);
  const deletedAt = remote.deleted_at == null ? undefined : asDate(remote.deleted_at);
  if (!createdAt || !updatedAt || (remote.deleted_at != null && !deletedAt)) {
    throw new Error('Canonical provider has invalid date metadata');
  }
  return {
    id: remote.id,
    user_id: remote.user_id,
    name: remote.name,
    created_at: createdAt,
    updated_at: updatedAt,
    deleted_at: deletedAt ?? undefined,
  };
}

type RemoteProviderPayload = Pick<
  Provider,
  'id' | 'user_id' | 'name' | 'created_at' | 'updated_at' | 'deleted_at'
>;
type RemoteProviderPlanSelectionPayload = Pick<
  ProviderPlanSelection,
  | 'id'
  | 'user_id'
  | 'provider_id'
  | 'tariff_plan_id'
  | 'valid_from'
  | 'valid_to'
  | 'price_snapshot'
  | 'created_at'
  | 'updated_at'
  | 'deleted_at'
>;
type OptionalKeys<T> = T extends unknown
  ? { [Key in keyof T]-?: undefined extends T[Key] ? Key : never }[keyof T]
  : never;
// Derived, so a new optional session field cannot be left out of the upload.
type ClearableChargingSessionField = Exclude<
  OptionalKeys<ChargingSession>,
  'deleted_at' | 'price_snapshot' | 'pricing_context'
>;
type RemoteChargingSessionPayload = Omit<ChargingSession, 'pricing_context' | ClearableChargingSessionField>
  & { [Field in ClearableChargingSessionField]: NonNullable<ChargingSession[Field]> | null };
type ClearableChargingPlanField =
  | 'ac_price_per_kwh'
  | 'dc_price_per_kwh'
  | 'roaming_ac_price_per_kwh'
  | 'roaming_dc_price_per_kwh'
  | 'notes';
type RemoteChargingPlanPayload = Pick<
  ChargingPlan,
  | 'id'
  | 'user_id'
  | 'provider_id'
  | 'name'
  | 'valid_from'
  | 'valid_to'
  | 'monthly_base_fee'
  | 'session_fee'
  | 'created_at'
  | 'updated_at'
  | 'deleted_at'
> & { [Field in ClearableChargingPlanField]: NonNullable<ChargingPlan[Field]> | null }
  & { affiliation: object | null };

/** Upload payload of a provider. */
export function encodeProvider(provider: Provider): RemoteProviderPayload {
  return {
    id: provider.id,
    user_id: provider.user_id,
    name: provider.name,
    created_at: provider.created_at,
    updated_at: provider.updated_at,
    deleted_at: provider.deleted_at,
  };
}

/** Upload payload of a tariff selection. */
export function encodeProviderPlanSelection(
  selection: ProviderPlanSelection
): RemoteProviderPlanSelectionPayload {
  return {
    id: selection.id,
    user_id: selection.user_id,
    provider_id: selection.provider_id,
    tariff_plan_id: selection.tariff_plan_id,
    valid_from: selection.valid_from,
    valid_to: selection.valid_to,
    price_snapshot: selection.price_snapshot,
    created_at: selection.created_at,
    updated_at: selection.updated_at,
    deleted_at: selection.deleted_at,
  };
}

// An upsert leaves omitted columns as they are, so every cleared field is sent as null.
// deleted_at stays omitted: a null would revive a tariff deleted elsewhere.
/** Upload payload of a tariff version. */
export function encodeChargingPlan(plan: ChargingPlan): RemoteChargingPlanPayload {
  return {
    id: plan.id,
    user_id: plan.user_id,
    provider_id: plan.provider_id,
    name: plan.name,
    valid_from: plan.valid_from,
    valid_to: plan.valid_to,
    ac_price_per_kwh: plan.ac_price_per_kwh ?? null,
    dc_price_per_kwh: plan.dc_price_per_kwh ?? null,
    roaming_ac_price_per_kwh: plan.roaming_ac_price_per_kwh ?? null,
    roaming_dc_price_per_kwh: plan.roaming_dc_price_per_kwh ?? null,
    monthly_base_fee: plan.monthly_base_fee,
    session_fee: plan.session_fee,
    affiliation: toRemoteAffiliation(plan.affiliation),
    notes: plan.notes ?? null,
    created_at: plan.created_at,
    updated_at: plan.updated_at,
    deleted_at: plan.deleted_at,
  };
}

// Like tariffs, cleared values are sent as null and deleted_at stays omitted.
// price_snapshot is never null: the column requires an object.
/** Upload payload of a charging session, stored remotely in `charging_sessions`. */
export function encodeChargingSession(session: ChargingSession): RemoteChargingSessionPayload {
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
    ad_hoc_pricing: session.ad_hoc_pricing ?? null,
    plan_selection_id: session.plan_selection_id ?? null,
    price_snapshot: session.price_snapshot,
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
    deleted_at: session.deleted_at,
  };
}
