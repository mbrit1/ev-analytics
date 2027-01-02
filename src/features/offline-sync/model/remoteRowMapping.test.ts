import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ChargingSession } from '../../../infra/db';
import {
  decodeChargingSessions, encodeChargingSession,
  decodeProvider, decodeChargingPlans, decodeProviderPlanSelections,
  encodeProvider, encodeChargingPlan, encodeProviderPlanSelection,
} from './remoteRowMapping';

const timestamp = '2026-08-25T10:00:00.000Z';
const date = new Date(timestamp);
const identity = { id: 'provider', user_id: 'owner', name: 'Ionity' };
const wire = { ...identity, created_at: timestamp, updated_at: timestamp };

/** Provider reads and writes preserve dates and omit absent deletion markers on upload. */
describe('provider mapping', () => {
  it.each([
    ['missing', {}, undefined, {}],
    ['null', { deleted_at: null }, undefined, {}],
    ['deleted', { deleted_at: timestamp }, date, { deleted_at: timestamp }],
  ] as const)('round-trips a %s deletion marker through the writable columns', (_label, marker, deletedAt, sent) => {
    // Arrange
    const local = { ...identity, created_at: date, updated_at: date, deleted_at: deletedAt };
    const remote = { ...wire, ...marker, unexpected: 'discard' };

    // Act
    const decoded = decodeProvider(remote);
    const roundTrip = decodeProvider(encodeProvider(local));

    // Assert
    expect(decoded).toStrictEqual({ status: 'decoded', value: local });
    expect(roundTrip).toStrictEqual(decoded);
    if (decoded.status !== 'decoded') throw new Error('Expected a valid provider');
    expect(JSON.parse(JSON.stringify(encodeProvider(decoded.value)))).toStrictEqual({ ...wire, ...sent });
  });

  it('accepts a leap day with an offset across a UTC day boundary', () => {
    // Arrange
    const row = { ...wire, created_at: '2024-02-29T23:30:00.123456-02:00' };

    // Act
    const result = decodeProvider(row);

    // Assert
    expect(result).toMatchObject({ status: 'decoded', value: { created_at: new Date('2024-03-01T01:30:00.123Z') } });
  });

  it.each([
    ['id', ' padded', 'invalid-id'],
    ['id', '', 'invalid-id'],
    ['user_id', undefined, 'invalid-id'],
    ['user_id', 'owner ', 'invalid-id'],
    ['name', ' ', 'invalid-name'],
    ['name', 'private\nname', 'invalid-name'],
    ['name', 'x'.repeat(121), 'invalid-name'],
    ['name', 7, 'invalid-name'],
    ['created_at', '2026-02-30T00:00:00Z', 'invalid-date'],
    ['updated_at', '2025-02-29T23:30:00.123456-02:00', 'invalid-date'],
    ['deleted_at', '2026-04-31', 'invalid-date'],
    ['created_at', new Date(NaN), 'invalid-date'],
    ['updated_at', 'invalid timestamp', 'invalid-date'],
    ['deleted_at', 0, 'invalid-date'],
    ['created_at', '2026/02/30', 'invalid-date'],
    ['updated_at', 'Feb 30 2026', 'invalid-date'],
    ['deleted_at', '2026-2-30', 'invalid-date'],
  ] as const)('reports only safe metadata for invalid %s (%#)', (field, input, category) => {
    // Arrange
    const row = { ...wire, [field]: input };

    // Act
    const result = decodeProvider(row);

    // Assert
    expect(result).toStrictEqual({ status: 'malformed', entity: 'providers', field, category });
  });
});

/** Round trips distinguish the writable representation from raw review evidence. */
describe('tariff mapping', () => {
  const base = { id: 'row', user_id: 'owner', provider_id: 'provider', valid_from: timestamp,
    created_at: timestamp, updated_at: timestamp };
  const wrapper = { $ev_analytics: 'affiliation-text', version: 1, text: 'Club' };
  const plan = { ...base, name: 'Drive', monthly_base_fee: 0, session_fee: 0, ac_price_per_kwh: 0,
    dc_price_per_kwh: null, roaming_ac_price_per_kwh: null, roaming_dc_price_per_kwh: null, notes: null };
  const selection = { ...base, tariff_plan_id: 'plan', price_snapshot: {
    label: 'Drive', kWhPrice: 0, sessionFee: 0, nested: { retained: null },
  } };

  const markerCases = [
    [{}, { valid_to: null }, null, undefined],
    [{ valid_to: null, deleted_at: null }, { valid_to: null }, null, undefined],
    [{ valid_to: timestamp, deleted_at: timestamp }, { valid_to: timestamp, deleted_at: timestamp }, date, date],
  ] as const;

  it('omits absent end dates on upload even though recovery treats them as null', () => {
    // Arrange
    const local = { id: 'row', user_id: 'owner', provider_id: 'provider', valid_from: date,
      created_at: date, updated_at: date };

    // Act
    const version = encodeChargingPlan({ ...local, name: 'Drive', monthly_base_fee: 0, session_fee: 0 });
    const chosen = encodeProviderPlanSelection({ ...local, tariff_plan_id: 'plan', price_snapshot: selection.price_snapshot });

    // Assert
    for (const upload of [version, chosen]) {
      expect(JSON.parse(JSON.stringify(upload))).not.toHaveProperty('valid_to');
    }
  });

  it.each([
    [wrapper, 'Club'],
    [{ ...wrapper, extra: null }, { ...wrapper, extra: null }],
    [null, undefined],
  ] as const)('round-trips affiliation %j and cleared prices', (affiliation, local) => {
    // Arrange
    const input = { ...plan, affiliation, deleted_at: null };

    // Act
    const result = decodeChargingPlans([{ ...input, valid_period: 'generated', extra: true }]);

    // Assert
    if (result.status !== 'decoded') throw new Error('Expected a tariff');
    const [{ row, fields }] = result.value;
    expect(fields).toStrictEqual(input);
    expect(row).toStrictEqual({
      ...plan, valid_from: date, created_at: date, updated_at: date, valid_to: null, deleted_at: undefined,
      dc_price_per_kwh: undefined, roaming_ac_price_per_kwh: undefined, roaming_dc_price_per_kwh: undefined,
      notes: undefined, affiliation: local,
    });
    const upload = encodeChargingPlan(row);
    expect(JSON.parse(JSON.stringify(upload))).toStrictEqual({ ...plan, affiliation, valid_to: null });
    expect(decodeChargingPlans([upload])).toMatchObject({ value: [{ row }] });
  });

  it.each(['', '   '])('round-trips an unnamed tariff version called %j', (name) => {
    // Arrange
    const input = { ...plan, name };

    // Act
    const result = decodeChargingPlans([input]);

    // Assert
    if (result.status !== 'decoded') throw new Error('Expected an unnamed tariff');
    const [{ row }] = result.value;
    expect(row.name).toBe(name);
    expect(decodeChargingPlans([encodeChargingPlan(row)])).toMatchObject({ value: [{ row }] });
  });

  it.each(markerCases)('normalizes tariff version markers %j', (markers, sent, validTo, deletedAt) => {
    // Arrange
    const input = { ...plan, ...markers };

    // Act
    const result = decodeChargingPlans([input]);

    // Assert
    if (result.status !== 'decoded') throw new Error('Expected a tariff');
    const [{ row }] = result.value;
    expect(row.valid_to).toStrictEqual(validTo);
    expect(row.deleted_at).toStrictEqual(deletedAt);
    const upload = encodeChargingPlan(row);
    expect(JSON.parse(JSON.stringify(upload))).toMatchObject(sent);
    expect('deleted_at' in JSON.parse(JSON.stringify(upload))).toBe('deleted_at' in sent);
    expect(decodeChargingPlans([upload])).toMatchObject({ value: [{ row }] });
  });

  it.each([Infinity, NaN, undefined])('rejects a tariff version with a monthly base fee of %s', (fee) => {
    // Arrange
    const input = { ...plan, monthly_base_fee: fee };

    // Act
    const result = decodeChargingPlans([input]);

    // Assert
    expect(result).toStrictEqual({
      status: 'malformed', entity: 'charging_plans', field: 'monthly_base_fee', category: 'invalid-number',
    });
  });

  it.each(markerCases)('preserves selection pricing and normalizes %j', (markers, sent, validTo, deletedAt) => {
    // Arrange
    const input = { ...selection, ...markers };

    // Act
    const result = decodeProviderPlanSelections([{ ...input, valid_period: 'generated', extra: true }]);

    // Assert
    if (result.status !== 'decoded') throw new Error('Expected a selection');
    const [{ row, fields }] = result.value;
    expect(fields).toStrictEqual(input);
    expect(row).toStrictEqual({ ...selection, valid_from: date, created_at: date, updated_at: date,
      valid_to: validTo, deleted_at: deletedAt });
    const upload = encodeProviderPlanSelection(row);
    expect(JSON.parse(JSON.stringify(upload))).toStrictEqual({ ...selection, ...sent });
    expect(decodeProviderPlanSelections([upload])).toMatchObject({ value: [{ row }] });
  });

  it.each([
    ['tariff_plan_id', ' padded', 'invalid-id'],
    ['valid_to', '2026-02-30', 'invalid-date'],
    ['price_snapshot', { kWhPrice: 0 }, 'invalid-snapshot'],
    ['price_snapshot', { label: 'Drive', kWhPrice: Infinity }, 'invalid-snapshot'],
    ['price_snapshot', { label: 'Drive', kWhPrice: 0, sessionFee: '0' }, 'invalid-snapshot'],
  ])('rejects invalid selection %s without logging values', (field, value, category) => {
    // Arrange
    const input = { ...selection, [field]: value };

    // Act
    const result = decodeProviderPlanSelections([input]);

    // Assert
    expect(result).toStrictEqual({ status: 'malformed', entity: 'provider_plan_selections', field, category });
  });
});

const receipt = {
  id: 'receipt', user_id: 'owner', provider_name_snapshot: 'Original provider',
  charging_type: 'DC', kwh_billed: 1.5, total_cost: 90, applied_session_fee: 0,
  kwh_added: 0, start_soc_percentage: 0, applied_dc_price_per_kwh: 60,
} as const;
const plan = {
  session_mode: 'plan', provider_id: 'provider', tariff_plan_id: 'tariff',
  plan_selection_id: 'selection', charging_plan_name_snapshot: 'Old tariff',
  price_snapshot: { label: 'Old tariff', kWhPrice: 60, sessionFee: 0 },
} as const;
const adHoc = {
  session_mode: 'ad_hoc' as const, provider_id: null, tariff_plan_id: null, plan_selection_id: null,
  charging_plan_name_snapshot: null,
  ad_hoc_pricing: { pricePerKwh: null, pricePerSession: 0, otherFees: [{ label: 'Parking', amount: 90 }] },
};
const wireReceipt = {
  ...receipt, session_timestamp: timestamp, created_at: timestamp, updated_at: timestamp,
  odometer_km: null, end_soc_percentage: null, notes: null, applied_price_per_kwh: null,
  applied_ac_price_per_kwh: null, applied_roaming_ac_price_per_kwh: null,
  applied_roaming_dc_price_per_kwh: null, applied_monthly_base_fee: null,
};
const localReceipt = { ...receipt, session_timestamp: date, created_at: date, updated_at: date };

/** Both pricing modes preserve the recorded prices, links and zero readings. */
describe('charging session mapping', () => {
  it('recovers a roaming choice from the recorded prices after a round trip', () => {
    // Arrange
    const local = { ...localReceipt, ...plan, charging_type: 'DC', applied_price_per_kwh: 88,
      applied_dc_price_per_kwh: 37, applied_roaming_dc_price_per_kwh: 88, pricing_context: 'roaming' } as const;

    // Act
    const decoded = decodeChargingSessions([encodeChargingSession(local)]);

    // Assert
    expect(decoded).toMatchObject({ status: 'decoded', value: [{ row: { pricing_context: 'roaming' } }] });
  });

  it.each([
    ['AC domestic', 'AC', 45, { applied_ac_price_per_kwh: 45, applied_roaming_ac_price_per_kwh: 66 }, 'standard'],
    ['AC roaming', 'AC', 66, { applied_ac_price_per_kwh: 45, applied_roaming_ac_price_per_kwh: 66 }, 'roaming'],
    ['DC domestic', 'DC', 37, { applied_dc_price_per_kwh: 37, applied_roaming_dc_price_per_kwh: 88 }, 'standard'],
    ['only roaming stored', 'DC', 88, { applied_roaming_dc_price_per_kwh: 88 }, 'roaming'],
    ['only domestic stored', 'DC', 37, { applied_dc_price_per_kwh: 37 }, 'standard'],
    ['zero domestic', 'AC', 0, { applied_ac_price_per_kwh: 0, applied_roaming_ac_price_per_kwh: 66 }, 'standard'],
    ['zero roaming', 'AC', 0, { applied_roaming_ac_price_per_kwh: 0 }, 'roaming'],
    ['equal prices', 'DC', 50, { applied_dc_price_per_kwh: 50, applied_roaming_dc_price_per_kwh: 50 }, undefined],
    ['no match', 'DC', 60, { applied_dc_price_per_kwh: 37, applied_roaming_dc_price_per_kwh: 88 }, undefined],
    ['other charging type', 'DC', 66, { applied_ac_price_per_kwh: 45, applied_roaming_ac_price_per_kwh: 66 }, undefined],
    ['no applied price', 'DC', undefined, { applied_dc_price_per_kwh: 37 }, undefined],
    ['no prices', 'DC', undefined, {}, undefined],
  ] as const)('reads the choice of a downloaded plan receipt: %s', (_label, chargingType, price, stored, expected) => {
    // Arrange: a downloaded row carries no choice.
    const row = { ...wireReceipt, ...plan, charging_type: chargingType,
      applied_price_per_kwh: price ?? null, applied_dc_price_per_kwh: null, ...stored };

    // Act
    const decoded = decodeChargingSessions([row]);

    // Assert
    if (decoded.status !== 'decoded') throw new Error('Expected a valid receipt');
    expect(decoded.value[0].row.pricing_context).toBe(expected);
    expect(encodeChargingSession(decoded.value[0].row)).not.toHaveProperty('pricing_context');
  });

  it('only allows deletion and snapshot keys to disappear from a serialized upload', () => {
    // Arrange
    const session = { ...localReceipt, ...plan, price_snapshot: undefined, kwh_added: undefined };

    // Act
    const payload = encodeChargingSession(session);
    type Omissible = {
      [Key in keyof typeof payload]: undefined extends typeof payload[Key] ? Key : never
    }[keyof typeof payload];

    // Assert
    expectTypeOf<Omissible>().toEqualTypeOf<'deleted_at' | 'price_snapshot'>();
    const sent = JSON.parse(JSON.stringify(payload));
    expect(sent).not.toHaveProperty('deleted_at');
    expect(sent).not.toHaveProperty('price_snapshot');
    expect(sent.kwh_added).toBeNull();
  });

  it.each([
    {
      mode: 'plan',
      local: { ...localReceipt, ...plan, pricing_context: 'roaming' },
      expected: { ...localReceipt, ...plan },
      sent: { ...wireReceipt, ...plan, ad_hoc_pricing: null },
    },
    {
      mode: 'ad_hoc',
      local: { ...localReceipt, ...adHoc, pricing_context: 'ad_hoc', deleted_at: date },
      expected: { ...localReceipt, ...adHoc, pricing_context: 'ad_hoc', deleted_at: date },
      sent: { ...wireReceipt, ...adHoc, deleted_at: timestamp },
    },
  ] satisfies Array<{ mode: string; local: ChargingSession; expected: ChargingSession; sent: object }>)(
    'round-trips $mode history and serializes only writable fields',
    ({ local, expected, sent }) => {
      // Arrange
      const fields = { ...{ deleted_at: null, price_snapshot: null }, ...sent };

      // Act
      const decoded = decodeChargingSessions([{ ...fields, pricing_context: 'wrong', extra: 1 }]);
      const roundTrip = decodeChargingSessions([encodeChargingSession(local)]);

      // Assert
      if (decoded.status !== 'decoded' || roundTrip.status !== 'decoded') throw new Error('Expected valid receipts');
      const [{ row }] = decoded.value;
      expect(decoded.value[0].fields).toStrictEqual(fields);
      expect(row).toEqual(expected);
      expect(roundTrip.value[0].row).toEqual(expected);
      expect(JSON.parse(JSON.stringify(encodeChargingSession(row)))).toStrictEqual(sent);
    },
  );

  it.each([
    ['2026-08-25', '2026-08-25T00:00:00.000Z'],
    ['2026-08-25T10:00Z', timestamp],
    ['2026-08-25T12:00:00.000001+02:00', timestamp],
    ['2026-08-25 10:00:00+00', timestamp],
    ['2026-08-25T09:00:00-0100', timestamp],
  ])('decodes %s without changing review evidence', (input, expected) => {
    // Arrange
    const receipt = { ...wireReceipt, ...plan, session_timestamp: input };

    // Act
    const result = decodeChargingSessions([receipt]);

    // Assert
    expect(result).toMatchObject({
      status: 'decoded', value: [{ row: { session_timestamp: new Date(expected) }, fields: receipt }],
    });
  });

  it('retains the empty database snapshot and a nullable plan selection', () => {
    // Arrange
    const row = { ...wireReceipt, ...plan, plan_selection_id: null, price_snapshot: {} };

    // Act
    const result = decodeChargingSessions([row]);

    // Assert
    expect(result).toMatchObject({ status: 'decoded', value: [{ row: { plan_selection_id: null, price_snapshot: {} } }] });
    if (result.status !== 'decoded') throw new Error('Expected a valid receipt');
    expect(encodeChargingSession(result.value[0].row).price_snapshot).toStrictEqual({});
  });

  it.each([
    ['id', ' '], ['user_id', 'owner '], ['provider_id', ' provider'], ['tariff_plan_id', ''],
    ['plan_selection_id', 'selection '], ['provider_name_snapshot', ' Ionity'],
    ['charging_plan_name_snapshot', 42], ['charging_type', 'slow'], ['session_mode', 'unknown'],
    ['total_cost', NaN], ['kwh_billed', Infinity], ['applied_session_fee', -Infinity],
    ['session_timestamp', '2026-02-29T12:00:00Z'], ['created_at', null], ['updated_at', new Date(NaN)],
    ['session_timestamp', '2026-02-28T24:00:00Z'],
    ['session_timestamp', '2026-02-01junk'], ['updated_at', '2026-02-011'],
    ['created_at', '2026-02-01 10:00:00+25:00'], ['deleted_at', '2026-02-01 (invalid)'],
    ['deleted_at', 'invalid'], ['price_snapshot', []], ['price_snapshot', 'private'],
    ['ad_hoc_pricing', { pricePerKwh: 10 }],
  ] as const)('rejects invalid plan field %s (%#)', (field, invalid) => {
    // Arrange
    const row = { ...wireReceipt, ...plan, [field]: invalid };

    // Act
    const result = decodeChargingSessions([row]);

    // Assert
    expect(result).toStrictEqual({ status: 'malformed', entity: 'sessions', field, category: expect.any(String) });
  });

  it.each(['provider_id', 'tariff_plan_id', 'plan_selection_id', 'ad_hoc_pricing'] as const)(
    'requires an explicit ad-hoc %s',
    (field) => {
      // Arrange
      const row = { ...wireReceipt, ...adHoc, [field]: undefined };

      // Act
      const result = decodeChargingSessions([row]);

      // Assert
      expect(result).toMatchObject({ status: 'malformed', field });
    },
  );
});

/** A timestamp must name its zone so that every device decodes the same instant. */
describe.each(['UTC', 'America/Los_Angeles'])('remote dates on a device in %s', (timeZone) => {
  beforeEach(() => { vi.stubEnv('TZ', timeZone); });
  afterEach(() => { vi.unstubAllEnvs(); });

  const base = { id: 'row', user_id: 'owner', provider_id: 'provider', valid_from: timestamp,
    created_at: timestamp, updated_at: timestamp };
  const tariff = { ...base, name: 'Drive', monthly_base_fee: 0, session_fee: 0 };
  const selection = { ...base, tariff_plan_id: 'plan', price_snapshot: { label: 'Drive', kWhPrice: 0 } };
  const session = { ...wireReceipt, ...plan };
  const auditFields = ['created_at', 'updated_at', 'deleted_at'] as const;
  const validityFields = ['valid_from', 'valid_to'] as const;
  const targets = [
    ...auditFields.map((field) => ['providers', field, (value: unknown) => {
      const result = decodeProvider({ ...wire, [field]: value });
      return result.status === 'decoded' ? { ...result, value: result.value[field] } : result;
    }] as const),
    ...([
      ['charging_plans', tariff, decodeChargingPlans],
      ['provider_plan_selections', selection, decodeProviderPlanSelections],
      ['sessions', session, decodeChargingSessions],
    ] as const).flatMap(([entity, row, decode]) => [
      ...auditFields,
      ...(entity === 'sessions' ? ['session_timestamp'] as const : validityFields),
    ].map((field) => [entity, field, (value: unknown) => {
      const result = decode([{ ...row, [field]: value }]);
      if (result.status !== 'decoded') return result;
      const decoded = result.value[0].row as unknown as Record<string, unknown>;
      return { status: result.status, value: decoded[field] };
    }] as const)),
  ];

  it.each([
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
    [new Date('2026-08-25T10:00:00.000Z'), '2026-08-25T10:00:00.000Z'],
    ['2026-08-25T10:00Z', '2026-08-25T10:00:00.000Z'],
    ['2026-08-25 10:00:00z', '2026-08-25T10:00:00.000Z'],
    ['2026-08-25T12:00:00.000001+02:00', '2026-08-25T10:00:00.000Z'],
    ['2026-08-25 10:00:00.5+00', '2026-08-25T10:00:00.500Z'],
    ['2026-08-25T09:00:00-0100', '2026-08-25T10:00:00.000Z'],
    ['2024-02-29 23:30:00-02', '2024-03-01T01:30:00.000Z'],
    ['2026-01-01T00:30+01:00', '2025-12-31T23:30:00.000Z'],
  ])('decodes %s to the same instant in every date field', (input, expected) => {
    // Arrange
    const instant = new Date(expected);

    // Act
    const results = targets.map(([, , decode]) => decode(input));

    // Assert
    expect(results).toStrictEqual(targets.map(() => ({ status: 'decoded', value: instant })));
  });

  it.each([
    '2026-08-25T10:00', '2026-08-25 10:00', '2026-08-25T10:00:00', '2026-08-25 10:00:00',
    '2026-08-25T10:00:00.000001', '2026-08-25 10:00:00.5',
    '2026-02-29T10:00:00Z', '2026-08-25T24:00:00Z', '2026-08-25T10:60Z',
    '2026-08-25T10:00:00+25:00', '2026-08-25T10:00:00+02:60', '2026-08-25T10:00:00+2',
    '2026-08-25T10:00:00Zjunk', '2026-08-25T10:00:00 +02:00', '2026-08-25Z',
  ])('rejects %s in every date field without reporting the value', (input) => {
    // Arrange
    const expected = targets.map(([entity, field]) => (
      { status: 'malformed', entity, field, category: 'invalid-date' }));

    // Act
    const results = targets.map(([, , decode]) => decode(input));

    // Assert
    expect(results).toStrictEqual(expected);
  });
});
