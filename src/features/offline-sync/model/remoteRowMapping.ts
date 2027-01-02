/*
 * Pure: remote fields for reads, uploads and recovery comparisons.
 * Callers handle queries, ownership policy and error reporting.
 * See ADR 015.
 */
import type {
  AdHocPricingSnapshot,
  ChargingPlan,
  ChargingSession,
  Provider,
  ProviderPlanSelection,
  SyncOutbox,
} from '../../../infra/db';
import { getProviderNameValidationError } from '../../../shared/lib/providerName';
import { fromRemoteAffiliation, toRemoteAffiliation } from './affiliationWire';

/** Remote table of each locally queued table. */
export const REMOTE_TABLES = {
  providers: 'providers',
  charging_plans: 'charging_plans',
  provider_plan_selections: 'provider_plan_selections',
  sessions: 'charging_sessions',
} as const satisfies Record<SyncOutbox['table_name'], string>;

// Distribute over the session union so a field unique to either mode is required too.
type RowKeys<Row> = Row extends unknown ? keyof Row : never;
type FieldPolicy = {
  decode: 'selected';
  upload: 'value' | 'clear' | 'affiliation';
  compare: 'exact' | 'nullish';
} | {
  decode: 'local' | 'generated';
  upload: 'exclude';
  compare: 'exclude';
};
type Fields<Row> = Record<RowKeys<Row>, FieldPolicy>;

const stored = { decode: 'selected', upload: 'value', compare: 'exact' } as const;
// Missing and null compare alike even when the upload must distinguish them.
const optional = { ...stored, compare: 'nullish' } as const;
const clearable = { ...optional, upload: 'clear' } as const;
const auditFields = { created_at: stored, updated_at: stored, deleted_at: optional };

// A field optional in either mode must clear stale server values on upsert.
// Deletion markers and price snapshots allow omission. Pricing context stays local.
type OptionalKeys<Row> = Row extends unknown
  ? { [Key in keyof Row]-?: undefined extends Row[Key] ? Key : never }[keyof Row]
  : never;
type ClearableSessionKey = Exclude<
  OptionalKeys<ChargingSession>,
  'deleted_at' | 'price_snapshot' | 'pricing_context'
>;
type SessionFields = Fields<ChargingSession> & Record<ClearableSessionKey, typeof clearable>;

const fieldDefinitions = {
  providers: {
    id: stored,
    user_id: stored,
    name: stored,
    ...auditFields,
  } satisfies Fields<Provider>,
  charging_plans: {
    id: stored,
    user_id: stored,
    provider_id: stored,
    name: stored,
    valid_from: stored,
    valid_to: optional,
    ac_price_per_kwh: clearable,
    dc_price_per_kwh: clearable,
    roaming_ac_price_per_kwh: clearable,
    roaming_dc_price_per_kwh: clearable,
    monthly_base_fee: stored,
    session_fee: stored,
    affiliation: { ...optional, upload: 'affiliation' },
    notes: clearable,
    ...auditFields,
    valid_period: { decode: 'generated', upload: 'exclude', compare: 'exclude' },
  } satisfies Fields<ChargingPlan & { valid_period: unknown }>,
  provider_plan_selections: {
    id: stored,
    user_id: stored,
    provider_id: stored,
    tariff_plan_id: stored,
    valid_from: stored,
    valid_to: optional,
    price_snapshot: stored,
    ...auditFields,
  } satisfies Fields<ProviderPlanSelection>,
  sessions: {
    id: stored,
    user_id: stored,
    session_timestamp: stored,
    provider_id: stored,
    provider_name_snapshot: stored,
    charging_plan_name_snapshot: clearable,
    charging_type: stored,
    kwh_billed: stored,
    kwh_added: clearable,
    total_cost: stored,
    session_mode: stored,
    tariff_plan_id: stored,
    ad_hoc_pricing: clearable,
    plan_selection_id: clearable,
    price_snapshot: optional,
    odometer_km: clearable,
    start_soc_percentage: clearable,
    end_soc_percentage: clearable,
    notes: clearable,
    applied_price_per_kwh: clearable,
    applied_ac_price_per_kwh: clearable,
    applied_dc_price_per_kwh: clearable,
    applied_roaming_ac_price_per_kwh: clearable,
    applied_roaming_dc_price_per_kwh: clearable,
    applied_monthly_base_fee: clearable,
    applied_session_fee: stored,
    ...auditFields,
    pricing_context: { decode: 'local', upload: 'exclude', compare: 'exclude' },
  } satisfies SessionFields,
};

function deriveFields<Key extends string>(definition: Record<Key, FieldPolicy>) {
  const columns: Key[] = [];
  const comparisons = [];
  for (const key of Object.keys(definition) as Key[]) {
    const { decode, compare } = definition[key];
    if (decode === 'selected') columns.push(key);
    if (compare !== 'exclude') comparisons.push({ key, compare });
  }
  return { columns, comparisons };
}

/** Recovery uses the comparison rules on decoded values, never on raw review evidence. */
export const REMOTE_FIELDS = {
  providers: deriveFields(fieldDefinitions.providers),
  charging_plans: deriveFields(fieldDefinitions.charging_plans),
  provider_plan_selections: deriveFields(fieldDefinitions.provider_plan_selections),
  sessions: deriveFields(fieldDefinitions.sessions),
};

/** Columns requested when reading each table, keyed by local table name. */
export const REMOTE_SELECTS: Record<SyncOutbox['table_name'], string> = {
  providers: REMOTE_FIELDS.providers.columns.join(', '),
  charging_plans: REMOTE_FIELDS.charging_plans.columns.join(', '),
  provider_plan_selections: REMOTE_FIELDS.provider_plan_selections.columns.join(', '),
  sessions: REMOTE_FIELDS.sessions.columns.join(', '),
};

/** Preserve original values and absent keys for the columns in the SELECT. */
function selectRemoteFields(table: SyncOutbox['table_name'], row: object): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of REMOTE_FIELDS[table].columns) {
    if (Object.hasOwn(row, key)) fields[key] = (row as Record<string, unknown>)[key];
  }
  return fields;
}

/**
 * Parse remote date metadata without coercing numbers or null. Does not reject
 * impossible calendar days, which JavaScript rolls into the next month.
 */
function asDate(value: unknown): Date | null {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Accept a calendar date or an ISO/Postgres timestamp with an explicit zone.
// Never let the runtime apply the device timezone, or reinterpret trailing
// text or extra day digits as another date.
const remoteDatePattern = /^(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?))?$/i;

function decodeDate(value: unknown): Date | null {
  if (typeof value !== 'string') return asDate(value);
  const match = remoteDatePattern.exec(value);
  if (!match) return null;
  const [, day, time, offset] = match;

  // Check for calendar rollover before the offset can shift the UTC day.
  const date = asDate(day);
  if (!date || date.toISOString().slice(0, 10) !== day) return null;
  if (!time) return date;

  // Normalize Postgres hour-only offsets for the standard ISO parser.
  const zone = offset.length === 3 ? offset + ':00' : offset;
  return asDate(day + 'T' + time + zone);
}

type RemoteTable = keyof typeof REMOTE_FIELDS;
type RemoteField = (typeof REMOTE_FIELDS)[RemoteTable]['columns'][number];
type Malformed = {
  status: 'malformed';
  entity: RemoteTable;
  category: 'invalid-batch' | 'duplicate-id' | 'invalid-row' | 'invalid-id' | 'invalid-name' | 'invalid-date' | 'invalid-number' | 'invalid-snapshot';
  field?: RemoteField;
};
/** Result of validating a remote row or batch. */
export type Decoded<T> = { status: 'decoded'; value: T } | Malformed;

function malformed(entity: RemoteTable, category: Malformed['category'], field?: RemoteField): Malformed {
  return { status: 'malformed', entity, category, field };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTrimmedNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

// Audit columns are shared by every remote record; a missing deletion marker stays undefined.
function decodeAuditDates(entity: RemoteTable, row: Record<string, unknown>) {
  const createdAt = decodeDate(row.created_at);
  const updatedAt = decodeDate(row.updated_at);
  const deletedAt = row.deleted_at == null ? undefined : decodeDate(row.deleted_at);
  if (!createdAt) return malformed(entity, 'invalid-date', 'created_at');
  if (!updatedAt) return malformed(entity, 'invalid-date', 'updated_at');
  if (deletedAt === null) return malformed(entity, 'invalid-date', 'deleted_at');
  return {
    status: 'decoded' as const,
    value: { created_at: createdAt, updated_at: updatedAt, deleted_at: deletedAt },
  };
}

// Decoders must populate optional keys even when their value is undefined.
// A forbidden key (ad_hoc_pricing?: never on plan sessions) stays absent.
type DecodedFields<Row> = Row extends unknown ? {
  [Key in keyof Row & string as Row[Key] extends undefined ? never : Key]: Row[Key];
} : never;

/** Decode selected provider fields without carrying extra columns into Dexie. */
export function decodeProvider(row: unknown): Decoded<Provider> {
  if (!isRecord(row)) return malformed('providers', 'invalid-row');
  if (!isTrimmedNonBlankString(row.user_id)) return malformed('providers', 'invalid-id', 'user_id');
  if (!isTrimmedNonBlankString(row.id)) return malformed('providers', 'invalid-id', 'id');
  if (typeof row.name !== 'string' || getProviderNameValidationError(row.name)) {
    return malformed('providers', 'invalid-name', 'name');
  }
  const audit = decodeAuditDates('providers', row);
  if (audit.status === 'malformed') return audit;
  return {
    status: 'decoded',
    value: {
      id: row.id,
      user_id: row.user_id,
      name: row.name,
      ...audit.value,
    } satisfies DecodedFields<Provider>,
  };
}

// Validate ownership before caller-directed filtering. IDs must be unique
// across the entire response, even when a foreign row will be skipped.
function decodeBatch<T>(
  entity: RemoteTable,
  data: unknown,
  decode: (fields: Record<string, unknown>) => Decoded<T>,
  includeOwner: (owner: string) => boolean,
): Decoded<Array<{ row: T; fields: Record<string, unknown> }>> {
  if (!Array.isArray(data)) return malformed(entity, 'invalid-batch');
  const seen = new Set<string>();
  const rows = [];
  for (const raw of data) {
    if (!isRecord(raw)) return malformed(entity, 'invalid-row');
    const fields = selectRemoteFields(entity, raw);
    if (!isTrimmedNonBlankString(fields.user_id)) return malformed(entity, 'invalid-id', 'user_id');
    if (typeof fields.id === 'string') {
      if (seen.has(fields.id)) return malformed(entity, 'duplicate-id', 'id');
      seen.add(fields.id);
    }
    if (!includeOwner(fields.user_id)) continue;
    const result = decode(fields);
    if (result.status === 'malformed') return result;
    rows.push({ row: result.value, fields });
  }
  return { status: 'decoded', value: rows };
}

/** Keep original selected fields alongside each row for recovery review. */
export function decodeProviders(data: unknown, includeOwner: (owner: string) => boolean = () => true) {
  return decodeBatch('providers', data, decodeProvider, includeOwner);
}

function decodeTariffFields(entity: 'charging_plans' | 'provider_plan_selections', row: Record<string, unknown>) {
  if (!isTrimmedNonBlankString(row.id)) return malformed(entity, 'invalid-id', 'id');
  if (!isTrimmedNonBlankString(row.user_id)) return malformed(entity, 'invalid-id', 'user_id');
  if (!isTrimmedNonBlankString(row.provider_id)) return malformed(entity, 'invalid-id', 'provider_id');
  const validFrom = decodeDate(row.valid_from);
  const validTo = row.valid_to == null ? null : decodeDate(row.valid_to);
  if (!validFrom) return malformed(entity, 'invalid-date', 'valid_from');
  if (row.valid_to != null && !validTo) return malformed(entity, 'invalid-date', 'valid_to');
  const audit = decodeAuditDates(entity, row);
  if (audit.status === 'malformed') return audit;
  return {
    status: 'decoded' as const,
    value: {
      id: row.id, user_id: row.user_id, provider_id: row.provider_id,
      valid_from: validFrom, valid_to: validTo,
      ...audit.value,
    },
  };
}

function decodeChargingPlan(row: Record<string, unknown>): Decoded<ChargingPlan> {
  const common = decodeTariffFields('charging_plans', row);
  if (common.status === 'malformed') return common;
  // The tariff name is optional in the form, so an empty one is a valid row.
  if (typeof row.name !== 'string') return malformed('charging_plans', 'invalid-name', 'name');
  if (typeof row.monthly_base_fee !== 'number' || !Number.isFinite(row.monthly_base_fee)) {
    return malformed('charging_plans', 'invalid-number', 'monthly_base_fee');
  }
  if (typeof row.session_fee !== 'number' || !Number.isFinite(row.session_fee)) {
    return malformed('charging_plans', 'invalid-number', 'session_fee');
  }
  // Historical optional fields retain their original values apart from top-level nulls.
  const optional = row as Partial<ChargingPlan>;
  return {
    status: 'decoded',
    value: {
      ...common.value,
      name: row.name,
      monthly_base_fee: row.monthly_base_fee,
      session_fee: row.session_fee,
      ac_price_per_kwh: optional.ac_price_per_kwh ?? undefined,
      dc_price_per_kwh: optional.dc_price_per_kwh ?? undefined,
      roaming_ac_price_per_kwh: optional.roaming_ac_price_per_kwh ?? undefined,
      roaming_dc_price_per_kwh: optional.roaming_dc_price_per_kwh ?? undefined,
      notes: optional.notes ?? undefined,
      affiliation: fromRemoteAffiliation(optional.affiliation ?? undefined),
    } satisfies DecodedFields<ChargingPlan>,
  };
}

/** Decode the complete tariff response before applying any owned versions. */
export function decodeChargingPlans(data: unknown, includeOwner: (owner: string) => boolean = () => true) {
  return decodeBatch('charging_plans', data, decodeChargingPlan, includeOwner);
}

function isTariffPriceSnapshot(value: unknown): value is ProviderPlanSelection['price_snapshot'] {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Record<string, unknown>;
  return typeof snapshot.label === 'string'
    && Number.isFinite(snapshot.kWhPrice)
    && (snapshot.sessionFee === undefined || typeof snapshot.sessionFee === 'number')
    && (snapshot.blockingFee === undefined || typeof snapshot.blockingFee === 'number');
}

function decodeProviderPlanSelection(row: Record<string, unknown>): Decoded<ProviderPlanSelection> {
  const common = decodeTariffFields('provider_plan_selections', row);
  if (common.status === 'malformed') return common;
  if (!isTrimmedNonBlankString(row.tariff_plan_id)) {
    return malformed('provider_plan_selections', 'invalid-id', 'tariff_plan_id');
  }
  if (!isTariffPriceSnapshot(row.price_snapshot)) {
    return malformed('provider_plan_selections', 'invalid-snapshot', 'price_snapshot');
  }
  return {
    status: 'decoded',
    value: {
      ...common.value,
      tariff_plan_id: row.tariff_plan_id,
      price_snapshot: row.price_snapshot,
    } satisfies DecodedFields<ProviderPlanSelection>,
  };
}

/** Recovery requires all selections, including their original review fields. */
export function decodeProviderPlanSelections(data: unknown) {
  return decodeBatch('provider_plan_selections', data, decodeProviderPlanSelection, () => true);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isIntegerCents(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value == null || typeof value === 'string';
}

function isAdHocOtherFee(value: unknown): boolean {
  return isRecord(value)
    && isTrimmedNonBlankString(value.label)
    && isIntegerCents(value.amount)
    && (value.notes === undefined || typeof value.notes === 'string');
}

function isAdHocPricing(value: unknown): value is AdHocPricingSnapshot {
  return isRecord(value)
    && (value.pricePerKwh === null || isIntegerCents(value.pricePerKwh))
    && (value.pricePerMinute == null || isIntegerCents(value.pricePerMinute))
    && (value.pricePerSession == null || isIntegerCents(value.pricePerSession))
    && (value.cpoName == null || isTrimmedNonBlankString(value.cpoName))
    && (value.otherFees === undefined || (Array.isArray(value.otherFees) && value.otherFees.every(isAdHocOtherFee)))
    && isOptionalNullableString(value.receiptUrl)
    && isOptionalNullableString(value.notes);
}

/**
 * The domestic/roaming choice is not uploaded, so read it from the recorded prices.
 * Only a price that matches exactly one of the two settles it. See ADR 015.
 */
function inferPricingContext(
  session: Pick<ChargingSession, 'charging_type' | 'applied_price_per_kwh'
    | 'applied_ac_price_per_kwh' | 'applied_dc_price_per_kwh'
    | 'applied_roaming_ac_price_per_kwh' | 'applied_roaming_dc_price_per_kwh'>,
): Extract<ChargingSession, { session_mode: 'plan' }>['pricing_context'] {
  const price = session.applied_price_per_kwh;
  if (price === undefined) return undefined;
  const isAc = session.charging_type === 'AC';
  const domestic = price === (isAc ? session.applied_ac_price_per_kwh : session.applied_dc_price_per_kwh);
  const roaming = price
    === (isAc ? session.applied_roaming_ac_price_per_kwh : session.applied_roaming_dc_price_per_kwh);
  if (domestic === roaming) return undefined;
  return roaming ? 'roaming' : 'standard';
}

/** Validate every session before callers apply owner and mode policy. */
export function decodeChargingSessions(data: unknown) {
  return decodeBatch('sessions', data, decodeSessionFields, () => true);
}

function decodeSessionFields(row: Record<string, unknown>): Decoded<ChargingSession> {
  if (!isTrimmedNonBlankString(row.id)) return malformed('sessions', 'invalid-id', 'id');
  if (!isTrimmedNonBlankString(row.user_id)) return malformed('sessions', 'invalid-id', 'user_id');
  if (!isTrimmedNonBlankString(row.provider_name_snapshot)) return malformed('sessions', 'invalid-name', 'provider_name_snapshot');
  if (!isOptionalNullableString(row.charging_plan_name_snapshot)) {
    return malformed('sessions', 'invalid-name', 'charging_plan_name_snapshot');
  }
  if (row.charging_type !== 'AC' && row.charging_type !== 'DC') {
    return malformed('sessions', 'invalid-row', 'charging_type');
  }
  if (!isFiniteNumber(row.kwh_billed)) return malformed('sessions', 'invalid-number', 'kwh_billed');
  if (!isFiniteNumber(row.total_cost)) return malformed('sessions', 'invalid-number', 'total_cost');
  if (!isFiniteNumber(row.applied_session_fee)) return malformed('sessions', 'invalid-number', 'applied_session_fee');

  // Older receipts can carry the database default {}, without selection pricing fields.
  if (row.price_snapshot != null && !isRecord(row.price_snapshot)) {
    return malformed('sessions', 'invalid-snapshot', 'price_snapshot');
  }
  const timestamp = decodeDate(row.session_timestamp);
  if (!timestamp) return malformed('sessions', 'invalid-date', 'session_timestamp');
  const audit = decodeAuditDates('sessions', row);
  if (audit.status === 'malformed') return audit;

  // Keep optional historical values as recorded and leave the review fields untouched.
  const optional = row as Partial<ChargingSession>;
  const common = {
    id: row.id,
    user_id: row.user_id,
    ...audit.value,
    session_timestamp: timestamp,
    provider_name_snapshot: row.provider_name_snapshot,
    charging_plan_name_snapshot: row.charging_plan_name_snapshot,
    charging_type: row.charging_type,
    kwh_billed: row.kwh_billed,
    total_cost: row.total_cost,
    applied_session_fee: row.applied_session_fee,
    price_snapshot: optional.price_snapshot ?? undefined,
    kwh_added: optional.kwh_added ?? undefined,
    odometer_km: optional.odometer_km ?? undefined,
    start_soc_percentage: optional.start_soc_percentage ?? undefined,
    end_soc_percentage: optional.end_soc_percentage ?? undefined,
    notes: optional.notes ?? undefined,
    applied_price_per_kwh: optional.applied_price_per_kwh ?? undefined,
    applied_ac_price_per_kwh: optional.applied_ac_price_per_kwh ?? undefined,
    applied_dc_price_per_kwh: optional.applied_dc_price_per_kwh ?? undefined,
    applied_roaming_ac_price_per_kwh: optional.applied_roaming_ac_price_per_kwh ?? undefined,
    applied_roaming_dc_price_per_kwh: optional.applied_roaming_dc_price_per_kwh ?? undefined,
    applied_monthly_base_fee: optional.applied_monthly_base_fee ?? undefined,
  } as const;

  if (row.session_mode === 'plan') {
    if (!isTrimmedNonBlankString(row.provider_id)) return malformed('sessions', 'invalid-id', 'provider_id');
    if (!isTrimmedNonBlankString(row.tariff_plan_id)) return malformed('sessions', 'invalid-id', 'tariff_plan_id');
    if (row.plan_selection_id != null && !isTrimmedNonBlankString(row.plan_selection_id)) {
      return malformed('sessions', 'invalid-id', 'plan_selection_id');
    }
    if (row.ad_hoc_pricing != null) return malformed('sessions', 'invalid-snapshot', 'ad_hoc_pricing');
    return {
      status: 'decoded',
      value: {
        ...common,
        session_mode: 'plan',
        provider_id: row.provider_id,
        tariff_plan_id: row.tariff_plan_id,
        plan_selection_id: row.plan_selection_id,
        pricing_context: inferPricingContext(common),
      } satisfies DecodedFields<ChargingSession>,
    };
  }
  if (row.session_mode !== 'ad_hoc') return malformed('sessions', 'invalid-row', 'session_mode');
  for (const key of ['provider_id', 'tariff_plan_id', 'plan_selection_id'] as const) {
    if (row[key] !== null) return malformed('sessions', 'invalid-id', key);
  }
  if (!isAdHocPricing(row.ad_hoc_pricing)) return malformed('sessions', 'invalid-snapshot', 'ad_hoc_pricing');
  return {
    status: 'decoded',
    value: {
      ...common,
      session_mode: 'ad_hoc',
      provider_id: null,
      tariff_plan_id: null,
      plan_selection_id: null,
      ad_hoc_pricing: row.ad_hoc_pricing,
      pricing_context: 'ad_hoc',
    } satisfies DecodedFields<ChargingSession>,
  };
}

// Require every writable key in the explicit encoders, including keys whose
// undefined value JSON will omit. Clearable fields must supply a value or null.
type FieldValue<Row, Key> = Row extends unknown ? Key extends keyof Row ? Row[Key] : never : never;
type UploadPayload<Row, Definition extends Record<string, FieldPolicy>> = {
  [Key in keyof Definition as Definition[Key]['upload'] extends 'exclude' ? never : Key]:
    Definition[Key]['upload'] extends 'clear' ? NonNullable<FieldValue<Row, Key>> | null
      : Definition[Key]['upload'] extends 'affiliation' ? object | null
      : FieldValue<Row, Key>;
};

/**
 * An invalid Date serializes as null, which would undo a remote deletion.
 * Check serialized queue dates too, keeping the original precision and offset.
 */
export function deletionDateForUpload<T>(value: T): T | undefined {
  const serialized = value instanceof Date ? value.toJSON() : value;
  if (typeof serialized !== 'string') return undefined;
  const [, day, , offset] = remoteDatePattern.exec(serialized) ?? [];
  if (!day) return undefined;
  // PostgreSQL has no year zero and limits numeric offsets to 15:59.
  if (day.startsWith('0000') || (offset && Number(offset.slice(1, 3)) > 15)) return undefined;
  return decodeDate(serialized) ? value : undefined;
}

/** Upload payload of a provider. */
export function encodeProvider(provider: Provider): UploadPayload<Provider, typeof fieldDefinitions.providers> {
  return {
    id: provider.id,
    user_id: provider.user_id,
    name: provider.name,
    created_at: provider.created_at,
    updated_at: provider.updated_at,
    deleted_at: deletionDateForUpload(provider.deleted_at),
  };
}

/** Upload payload of a tariff selection. */
export function encodeProviderPlanSelection(
  selection: ProviderPlanSelection
): UploadPayload<ProviderPlanSelection, typeof fieldDefinitions.provider_plan_selections> {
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
    deleted_at: deletionDateForUpload(selection.deleted_at),
  };
}

// An upsert leaves omitted columns as they are, so every cleared field is sent as null.
// deleted_at stays omitted: a null would revive a tariff deleted elsewhere.
/** Upload payload of a tariff version. */
export function encodeChargingPlan(plan: ChargingPlan): UploadPayload<ChargingPlan, typeof fieldDefinitions.charging_plans> {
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
    deleted_at: deletionDateForUpload(plan.deleted_at),
  };
}

// Like tariffs, cleared values are sent as null and deleted_at stays omitted.
// price_snapshot is never null: the column requires an object.
/** Upload payload of a charging session, stored remotely in `charging_sessions`. */
export function encodeChargingSession(session: ChargingSession): UploadPayload<ChargingSession, typeof fieldDefinitions.sessions> {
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
    deleted_at: deletionDateForUpload(session.deleted_at),
  };
}
