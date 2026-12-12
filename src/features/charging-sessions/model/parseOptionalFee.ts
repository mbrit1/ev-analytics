/** Upper bound for nonnegative cents stored in a PostgreSQL INTEGER. */
export const MAX_SESSION_CENTS = 2_147_483_647;

type ParsedFee =
  | { cents: number | undefined; error?: never }
  | { error: string; cents?: never };

const invalidFee = 'Enter an amount like 5,00 or leave this field blank.';

/** Parse a complete optional receipt amount without rounding or guessing a locale. */
export function parseOptionalFee(input = ''): ParsedFee {
  if (input.includes('↵')) return { error: 'Remove line breaks (↵) and enter one amount, for example 5,00.' };
  // Restrict whitespace before trimming so tabs and line breaks stay invalid.
  if (/[^\d€., \u00a0\u202f]/.test(input)) return { error: invalidFee };
  let amount = input.trim();
  if (!amount) return { cents: undefined };

  if (amount.startsWith('€')) amount = amount.slice(1).trimStart();
  else if (amount.endsWith('€')) amount = amount.slice(0, -1).trimEnd();

  // Grouping is unambiguous only when the opposite decimal separator is present.
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(amount)
    ?? /^(\d{1,3}(?:\.\d{3})+),(\d{1,2})$/.exec(amount)
    ?? /^(\d{1,3}(?:,\d{3})+)\.(\d{1,2})$/.exec(amount);
  if (!match) return { error: invalidFee };

  const [, whole, fraction = ''] = match;
  const cents = Number(whole.replace(/[.,]/g, '') + fraction.padEnd(2, '0'));
  if (cents > MAX_SESSION_CENTS) {
    return { error: 'Enter a smaller fee, for example 5,00. The maximum is 21.474.836,47 €.' };
  }
  return { cents };
}
