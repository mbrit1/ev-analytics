/*
 * The app holds affiliation as typed text, but the server column only accepts a JSON
 * object. Text therefore travels inside a wrapper. See ADR 014.
 */

const WRAPPER_KIND = 'affiliation-text';

function isTextWrapper(value: object): value is { text: string } {
  const { $ev_analytics: kind, version, text } = value as Record<string, unknown>;
  return Object.keys(value).length === 3 && kind === WRAPPER_KIND && version === 1 && typeof text === 'string';
}

/** Returns the server value of a local affiliation; a cleared one is null. */
export function toRemoteAffiliation(affiliation: unknown): object | null {
  if (affiliation == null) return null;
  return typeof affiliation === 'string'
    ? { $ev_analytics: WRAPPER_KIND, version: 1, text: affiliation }
    : affiliation as object;
}

/** Returns the local value of a server affiliation. Objects other than the text wrapper pass through. */
export function fromRemoteAffiliation<T>(affiliation: T): T | string {
  return affiliation != null && typeof affiliation === 'object' && isTextWrapper(affiliation)
    ? affiliation.text
    : affiliation;
}
