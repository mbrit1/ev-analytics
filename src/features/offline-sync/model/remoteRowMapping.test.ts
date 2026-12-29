import { describe, expect, it } from 'vitest';
import {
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

  it.each([
    [{}, { valid_to: null }, null, undefined],
    [{ valid_to: null, deleted_at: null }, { valid_to: null }, null, undefined],
    [{ valid_to: timestamp, deleted_at: timestamp }, { valid_to: timestamp, deleted_at: timestamp }, date, date],
  ] as const)('normalizes tariff version markers %j', (markers, sent, validTo, deletedAt) => {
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

  it.each([
    [{}, { valid_to: null }, null, undefined],
    [{ valid_to: null, deleted_at: null }, { valid_to: null }, null, undefined],
    [{ valid_to: timestamp, deleted_at: timestamp }, { valid_to: timestamp, deleted_at: timestamp }, date, date],
  ] as const)('preserves selection pricing and normalizes %j', (markers, sent, validTo, deletedAt) => {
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
