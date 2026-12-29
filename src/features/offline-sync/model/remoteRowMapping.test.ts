import { describe, expect, it } from 'vitest';
import { decodeProvider, encodeProvider } from './remoteRowMapping';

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
