import type { NavigationTab } from '../shared/ui/Navigation/types';
import type { TariffEditTarget, TariffFormState, TariffRestoreRequest } from '../features/charging-plans';

/** Parsed browser location for the app-owned Tariffs namespace. */
type TariffLocation =
  | { kind: 'unknown' }
  | { kind: 'list' }
  | { kind: 'edit'; logicalTariffKey: string; target: TariffEditTarget }
  | { kind: 'malformed' };

/** Namespaced state stored on browser history entries owned by Tariffs. */
interface TariffHistoryMarker {
  tab: NavigationTab;
  entryId: string;
  /** Account that left the entry; its list position is not restored for another one. */
  ownerId?: string | null;
  tariffListScrollY?: number;
  tariffListPredecessorId?: string | null;
}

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
function parseTariffLocation(hash: string): TariffLocation {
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

/** Preserves foreign history state while replacing the app-owned marker. */
function withTariffHistoryMarker(state: unknown, marker: TariffHistoryMarker): Record<string, unknown> {
  const base = state != null && typeof state === 'object' ? state as Record<string, unknown> : {};
  return { ...base, evAnalytics: marker };
}

/** Reads a structurally valid app-owned marker from arbitrary history state. */
function readTariffHistoryMarker(state: unknown): TariffHistoryMarker | null {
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
function withoutTariffHistoryMarker(state: unknown): Record<string, unknown> {
  const base = state != null && typeof state === 'object' ? state as Record<string, unknown> : {};
  return Object.fromEntries(
    Object.entries(base).filter(([key]) => key !== 'evAnalytics'),
  );
}

interface Snapshot {
  activeTab: NavigationTab
  form: TariffFormState
  restoreRequest: TariffRestoreRequest | null
}

function replace(marker: TariffHistoryMarker, url = window.location.href) {
  history.replaceState(withTariffHistoryMarker(history.state, marker), '', url)
}

function push(marker: TariffHistoryMarker, url: string) {
  history.pushState(withTariffHistoryMarker(history.state, marker), '', url)
}

function hashlessUrl() {
  return location.pathname + location.search
}

/** Owns tab history and the Tariffs form for one mounted application shell. */
export function createTariffLocation() {
  let snapshot: Snapshot = { activeTab: 'sessions', form: { mode: 'closed' }, restoreRequest: null }
  let principal: string | null | undefined
  let owner: AbortSignal | undefined
  let listId: string | null = null
  let focusKey: string | null = null
  let scrollY = 0
  const listeners = new Set<() => void>()

  /** Creates a unique history marker for the current account, optionally with Tariffs-specific state. */
  function newTariffMarker(tab: NavigationTab, overrides: Partial<TariffHistoryMarker> = {}): TariffHistoryMarker {
    return { tab, entryId: crypto.randomUUID(), ownerId: principal, ...overrides }
  }

  function show(activeTab: NavigationTab, form: TariffFormState = { mode: 'closed' }, restoreRequest: Snapshot['restoreRequest'] = null) {
    snapshot = { activeTab, form, restoreRequest }
    listeners.forEach(listener => listener())
  }

  function reset() {
    focusKey = null
    listId = null
    scrollY = 0
  }

  function applyLocation() {
    // Until authentication settles, an existing entry cannot be matched to its account.
    if (principal === undefined) return
    const address = parseTariffLocation(location.hash)
    const marker = readTariffHistoryMarker(history.state)
    const ownMarker = marker?.tab === 'tariffs' && marker.ownerId === principal ? marker : null
    if (address.kind === 'malformed') {
      reset()
      replaceWithList()
      show('tariffs')
      return
    }
    if (address.kind === 'edit') {
      if (!ownMarker) {
        replace(newTariffMarker('tariffs', { tariffListPredecessorId: null, tariffListScrollY: 0 }))
        reset()
      } else {
        if (!showingList()) {
          scrollY = ownMarker.tariffListScrollY ?? 0
        } else if (ownMarker.tariffListScrollY !== scrollY) {
          replace({ ...ownMarker, tariffListScrollY: scrollY })
        }
        if (ownMarker.tariffListPredecessorId == null) listId = null
      }
      focusKey = address.logicalTariffKey
      show('tariffs', { mode: 'edit', logicalTariffKey: focusKey, target: address.target })
      return
    }
    if (address.kind === 'list') {
      const list = ownMarker && ownMarker.tariffListPredecessorId == null
        ? ownMarker : newTariffMarker('tariffs', { tariffListScrollY: 0 })
      if (list !== ownMarker) replace(list)
      scrollY = list.tariffListScrollY ?? 0
      listId = list.entryId
      show('tariffs', { mode: 'closed' }, focusKey == null && scrollY === 0 ? null : { scrollY, focusTariffKey: focusKey })
      return
    }
    reset()
    show(location.hash === '' ? marker?.tab ?? 'sessions' : 'sessions')
  }

  function showingList() {
    return snapshot.activeTab === 'tariffs' && snapshot.form.mode === 'closed'
  }

  function persistScroll() {
    // Cancel closes the form before Back finishes changing the address.
    if (!showingList() || location.hash !== '#tariffs') return
    const marker = readTariffHistoryMarker(history.state)
    if (marker?.tab !== 'tariffs' || marker.tariffListScrollY === window.scrollY) return
    scrollY = window.scrollY
    replace({ ...marker, tariffListScrollY: scrollY })
  }

  function subscribe(listener: () => void) {
    listeners.add(listener)
    window.addEventListener('popstate', applyLocation)
    window.addEventListener('scroll', persistScroll)
    return () => {
      listeners.delete(listener)
      if (listeners.size) return
      window.removeEventListener('popstate', applyLocation)
      window.removeEventListener('scroll', persistScroll)
    }
  }

  function principalChanged(user: string | null, ownerSignal?: AbortSignal) {
    // Strict Mode can replay setup with the provider's already disposed signal.
    if (ownerSignal?.aborted) {
      owner = undefined
      return
    }
    // Sign-out and re-entry can be batched into a single render with the same ID.
    const reentered = user != null && principal === user && owner?.aborted
    owner = ownerSignal
    if (reentered) setPrincipal(null)
    setPrincipal(user)
  }

  function setPrincipal(user: string | null) {
    if (principal === user) return
    if (principal) {
      history.replaceState(withoutTariffHistoryMarker(history.state), '', user ? location.href : hashlessUrl())
    }
    reset()
    principal = user
    applyLocation()
  }

  function selectTab(tab: NavigationTab) {
    if (tab === snapshot.activeTab) return
    const marker = newTariffMarker(tab, { tariffListScrollY: tab === 'tariffs' ? 0 : undefined })
    push(marker, tab === 'tariffs' ? '#tariffs' : hashlessUrl())
    reset()
    if (tab === 'tariffs') listId = marker.entryId
    show(tab)
  }

  function openCreate() {
    scrollY = window.scrollY
    show('tariffs', { mode: 'create' })
  }

  function openEditor(logicalTariffKey: string) {
    scrollY = window.scrollY
    const marker = readTariffHistoryMarker(history.state)
    const list = marker?.tab === 'tariffs' ? marker : newTariffMarker('tariffs')
    replace({ ...list, tariffListScrollY: scrollY }, '#tariffs')
    push(newTariffMarker('tariffs', {
      tariffListPredecessorId: list.entryId,
      tariffListScrollY: scrollY,
    }), tariffEditHref(logicalTariffKey))
    focusKey = logicalTariffKey
    listId = list.entryId
    show('tariffs', { mode: 'edit', logicalTariffKey, target: { kind: 'default' } })
  }

  function switchPrices(logicalTariffKey: string, target: TariffEditTarget) {
    history.replaceState(history.state, '', tariffEditHref(logicalTariffKey, target))
    show('tariffs', { mode: 'edit', logicalTariffKey, target })
  }

  function replaceWithList() {
    const list = newTariffMarker('tariffs', { tariffListScrollY: scrollY })
    replace(list, '#tariffs')
    listId = list.entryId
  }

  function close(intent?: 'create-cancel') {
    const focusTariffKey = snapshot.form.mode === 'edit' ? snapshot.form.logicalTariffKey : null
    if (snapshot.form.mode === 'edit') {
      const marker = readTariffHistoryMarker(history.state)
      if (listId != null && marker?.tariffListPredecessorId === listId) {
        history.back()
      } else {
        replaceWithList()
      }
    }
    show('tariffs', { mode: 'closed' }, {
      scrollY, focusTariffKey,
      ...(intent === 'create-cancel' ? { focusAction: 'add-tariff' } : {}),
    })
  }

  function saved(logicalTariffKey: string | null, form: TariffFormState) {
    // A local write can finish after navigation or a change of account.
    if (form !== snapshot.form || form.mode === 'closed') return
    if (logicalTariffKey == null) scrollY = 0
    if (form.mode === 'edit') replaceWithList()
    focusKey = logicalTariffKey
    show('tariffs', { mode: 'closed' }, focusKey == null
      ? { scrollY: 0, focusAction: 'add-tariff' }
      : { scrollY, focusTariffKey: focusKey, revealFocus: true })
  }

  function restored(request: Snapshot['restoreRequest']) {
    if (request && request === snapshot.restoreRequest) show(snapshot.activeTab, snapshot.form)
  }

  return {
    subscribe, getSnapshot: () => snapshot,
    principalChanged, selectTab, openCreate, openEditor, switchPrices, close, saved, restored,
  }
}
