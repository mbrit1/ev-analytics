import { describe, expect, it } from 'vitest';
import { parseOptionalFee } from './parseOptionalFee';

/** Optional ad-hoc receipt amounts must consume the entire pasted string. */
describe('parseOptionalFee', () => {
  it.each([
    [undefined, undefined], ['', undefined], [' \u00a0\u202f', undefined],
    ['0', 0], ['€0.00', 0], ['0,00 €', 0], ['0.01', 1], ['5', 500], ['5,0', 500],
    ['€5,00', 500], ['5.00 €', 500], ['  €\u00a05,00\u202f', 500],
    ['1.234,56\u202f€', 123456], ['€1,234.56', 123456], ['01.234.567,8', 123456780],
    ['21,474,836.47', 2147483647],
  ] as const)('converts %j to %s cents', (input, cents) => {
    // Arrange and Act
    const result = parseOptionalFee(input);

    // Assert
    expect(result).toStrictEqual({ cents });
  });

  it.each([
    '1.234', '1,234', '1,23,4', '12.34,56', '1.234.56', '1234,567.89', '1,234,567',
    '€', '€ €', '€5€', '5€5', '1,2x', '5.0000', '1e2', '+5', '-5', '.50', '5,',
    '5 00', '1\u00a0234,50', '1\u202f234.50', '5\t', '\n5', '５', '1,234.567',
    '21474836,48', '9'.repeat(400),
  ])('rejects invalid or unsupported input %j', input => {
    // Arrange and Act
    const result = parseOptionalFee(input);

    // Assert
    expect(result.error).toBeTruthy();
    expect(result.cents).toBeUndefined();
  });
});
