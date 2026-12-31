/**
 * Serializes supported local data deterministically without JSON's lossy
 * treatment of dates and undefined values.
 */
export function createCanonicalSerialization(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/**
 * Identify an already rejected delete even if the same invalid clock value
 * appears in other fields. Never use this to acknowledge an upload.
 */
export function serializeRejectedDelete(payload: unknown): string {
  return JSON.stringify(canonicalize(payload, true));
}

function canonicalize(value: unknown, preserveInvalidDates = false): unknown {
  if (value === undefined) return ['undefined'];
  if (value === null) return ['null'];
  if (value instanceof Date) {
    if (preserveInvalidDates && Number.isNaN(value.getTime())) return ['invalid-date'];
    return ['date', value.toISOString()];
  }

  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'string':
      return [typeof value, value];
    case 'bigint':
      return ['bigint', value.toString()];
    case 'object': {
      if (Array.isArray(value)) return ['array', value.map(entry => canonicalize(entry, preserveInvalidDates))];
      return ['object', Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key], preserveInvalidDates)])];
    }
    default:
      return [typeof value];
  }
}
