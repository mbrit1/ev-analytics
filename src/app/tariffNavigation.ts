import type { NavigationTab } from '../shared/ui/Navigation/types';
import type { TariffEditTarget } from '../features/charging-plans';

/** Parsed browser location for the app-owned Tariffs namespace. */
export type TariffLocation =
  | { kind: 'unknown' }
  | { kind: 'list' }
  | { kind: 'edit'; logicalTariffKey: string; target: TariffEditTarget }
  | { kind: 'malformed' };

/** Namespaced state stored on browser history entries owned by Tariffs. */
export interface TariffHistoryMarker {
  tab: NavigationTab;
  entryId: string;
  tariffListScrollY?: number;
  tariffListPredecessorId?: string | null;
}

let entrySequence = 0;

/** Reads what follows the tariff key; undefined means that the address is not one of ours. */
function parseEditTarget(segments: readonly string[]): TariffEditTarget | undefined {
  const [kind, rawVersionId] = segments;
  if (segments.length === 0) return { kind: 'default' };
  if (segments.length === 1 && kind === 'new') return { kind: 'new' };
  if (segments.length === 2 && kind === 'scheduled' && rawVersionId) {
    return { kind: 'upcoming', versionId: decodeURIComponent(rawVersionId) };
  }
  return undefined;
}

/** Parses a Tariffs hash without claiming unrelated browser locations. */
export function parseTariffLocation(hash: string): TariffLocation {
  if (hash === '#tariffs') return { kind: 'list' };
  const prefix = '#tariffs/edit/';
  if (!hash.startsWith(prefix)) return { kind: 'unknown' };
  const [rawKey, ...targetSegments] = hash.slice(prefix.length).split('/');
  try {
    const target = parseEditTarget(targetSegments);
    return rawKey && target
      ? { kind: 'edit', logicalTariffKey: decodeURIComponent(rawKey), target }
      : { kind: 'malformed' };
  } catch {
    return { kind: 'malformed' };
  }
}

/** Produces the loadable address of a tariff editor. */
export function tariffEditHref(logicalTariffKey: string, target: TariffEditTarget = { kind: 'default' }): string {
  const href = `#tariffs/edit/${encodeURIComponent(logicalTariffKey)}`;
  switch (target.kind) {
    case 'default':
      return href;
    case 'upcoming':
      return `${href}/scheduled/${encodeURIComponent(target.versionId)}`;
    case 'new':
      return `${href}/new`;
  }
}

/** Creates a unique history marker, optionally with Tariffs-specific state. */
export function newTariffMarker(tab: NavigationTab, overrides: Partial<TariffHistoryMarker> = {}): TariffHistoryMarker {
  entrySequence += 1;
  return { tab, entryId: `tariff-${entrySequence}`, ...overrides };
}

/** Preserves foreign history state while replacing the app-owned marker. */
export function withTariffHistoryMarker(state: unknown, marker: TariffHistoryMarker): Record<string, unknown> {
  const base = state != null && typeof state === 'object' ? state as Record<string, unknown> : {};
  return { ...base, evAnalytics: marker };
}

/** Reads a structurally valid app-owned marker from arbitrary history state. */
export function readTariffHistoryMarker(state: unknown): TariffHistoryMarker | null {
  if (state == null || typeof state !== 'object') return null;
  const marker = (state as { evAnalytics?: unknown }).evAnalytics;
  if (marker == null || typeof marker !== 'object') return null;
  const value = marker as Partial<TariffHistoryMarker>;
  return typeof value.entryId === 'string'
    && (value.tab === 'sessions' || value.tab === 'tariffs' || value.tab === 'analytics')
    ? value as TariffHistoryMarker
    : null;
}

/** Removes only the app-owned marker while retaining unrelated history state. */
export function withoutTariffHistoryMarker(state: unknown): Record<string, unknown> {
  const base = state != null && typeof state === 'object' ? state as Record<string, unknown> : {};
  return Object.fromEntries(
    Object.entries(base).filter(([key]) => key !== 'evAnalytics'),
  );
}
