import type { Decoded } from '../model/remoteRowMapping';

/** Log a rejected batch without any of the values it contained. */
export function reportMalformedRows({ entity, field, category }: Extract<Decoded<never>, { status: 'malformed' }>): void {
  console.error({ entity, field, category });
}
