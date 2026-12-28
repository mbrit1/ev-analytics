import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTariffLocation, tariffEditHref } from './tariffLocation'

let controller: ReturnType<typeof createTariffLocation>
let unsubscribe: () => void

function start(hash = '#tariffs', state: unknown = { host: true }) {
  history.replaceState(state, '', '/app?q=1' + hash)
  controller.principalChanged('driver')
}

function traverse(action: () => void) {
  return new Promise<void>(resolve => {
    window.addEventListener('popstate', () => resolve(), { once: true })
    action()
  })
}

/** Exercises the app's public location snapshot and actual browser history entries. */
describe('Tariffs location', () => {
  beforeEach(() => {
    controller = createTariffLocation()
    unsubscribe = controller.subscribe(() => {})
  })

  afterEach(() => {
    unsubscribe()
    vi.unstubAllGlobals()
  })

  it('returns from switched prices to the exact list entry in one step', async () => {
    // Arrange
    start()
    const list = history.state
    controller.openEditor('one/two')
    const editor = history.state

    // Act
    controller.switchPrices('one/two', { kind: 'new' })

    // Assert
    expect(location.hash).toBe('#tariffs/edit/one%2Ftwo/new')
    expect(history.state).toEqual(editor)
    expect(editor.host).toBe(true)
    expect(editor.evAnalytics.tab).toBe('tariffs')
    expect(editor.evAnalytics.tariffListPredecessorId).toBe(list.evAnalytics.entryId)
    await traverse(controller.close)
    expect(history.state).toEqual(list)
    expect(controller.getSnapshot().restoreRequest?.focusTariffKey).toBe('one/two')
  })

  it.each([
    ['the default editor', { kind: 'default' }, '#tariffs/edit/provider%2F1%3A%3Alidl'],
    ['upcoming prices', { kind: 'upcoming', versionId: 'version/2' }, '#tariffs/edit/provider%2F1%3A%3Alidl/scheduled/version%2F2'],
    ['new prices', { kind: 'new' }, '#tariffs/edit/provider%2F1%3A%3Alidl/new'],
  ] as const)('round-trips the location of %s', (_label, target, href) => {
    // Arrange
    const key = 'provider/1::lidl'

    // Act
    start(tariffEditHref(key, target))

    // Assert
    expect(location.hash).toBe(href)
    expect(controller.getSnapshot().form).toEqual({ mode: 'edit', logicalTariffKey: 'provider/1::lidl', target })
  })

  it.each(['key/scheduled', 'key/scheduled/', 'key/scheduled/id/extra', 'key/other/id', 'key/other', 'key/new/', 'key/new/id', '/new'])(
    'rejects the malformed editor location %s',
    (suffix) => {
      // Arrange
      const hash = `#tariffs/edit/${suffix}`

      // Act
      start(hash)

      // Assert
      expect(location.hash).toBe('#tariffs')
    },
  )

  it('ignores a late acknowledgement of the first Cancel restoration after Back', async () => {
    // Arrange
    start()
    controller.openEditor('one')
    const back = traverse(controller.close)
    const first = controller.getSnapshot().restoreRequest
    await back
    const current = controller.getSnapshot().restoreRequest

    // Act
    controller.restored(first)

    // Assert
    expect(current).toMatchObject({ focusTariffKey: 'one' })
    expect(controller.getSnapshot().restoreRequest).toBe(current)
    controller.restored(current)
    expect(controller.getSnapshot().restoreRequest).toBeNull()
  })

  it.each(['Cancel', 'Back'])('captures scrolling after %s for the next Forward and Cancel', async (action) => {
    // Arrange
    start()
    vi.stubGlobal('scrollY', 480)
    controller.openEditor('one')
    await traverse(action === 'Cancel' ? controller.close : () => history.back())
    expect(controller.getSnapshot().restoreRequest?.scrollY).toBe(480)

    // Act
    vi.stubGlobal('scrollY', 777)
    window.dispatchEvent(new Event('scroll'))
    await traverse(() => history.forward())
    expect(controller.getSnapshot().form).toMatchObject({ mode: 'edit', logicalTariffKey: 'one' })
    await traverse(controller.close)

    // Assert
    expect(controller.getSnapshot().restoreRequest).toMatchObject({ scrollY: 777, focusTariffKey: 'one' })
    expect(history.state.evAnalytics.tariffListScrollY).toBe(777)
  })

  it.each(['cancel', 'save', 'cancel copy'])('keeps the original list entry and Forward history on create %s', async (action) => {
    // Arrange
    start()
    vi.stubGlobal('scrollY', 410)
    controller.openEditor('one')
    await traverse(() => history.back())
    const list = history.state
    const length = history.length

    // Act
    controller.openCreate()
    vi.stubGlobal('scrollY', 0)
    window.dispatchEvent(new Event('scroll'))
    if (action === 'save') controller.saved('two', controller.getSnapshot().form)
    else controller.close(action === 'cancel' ? 'create-cancel' : undefined)

    // Assert
    expect(history.state).toEqual(list)
    expect(history.length).toBe(length)
    expect(controller.getSnapshot().restoreRequest).toEqual({
      scrollY: 410, focusTariffKey: action === 'save' ? 'two' : null,
      ...(action === 'save' ? { revealFocus: true } : {}),
      ...(action === 'cancel' ? { focusAction: 'add-tariff' } : {}),
    })
    await traverse(() => history.forward())
    expect(location.hash).toBe('#tariffs/edit/one')
    await traverse(controller.close)
    expect(history.state).toEqual(list)
  })

  it('marks each new history entry with a distinct random UUID', () => {
    // Arrange
    start()
    const listId = history.state.evAnalytics.entryId

    // Act
    controller.openEditor('one')

    // Assert
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    expect(listId).toMatch(uuid)
    expect(history.state.evAnalytics.entryId).toMatch(uuid)
    expect(history.state.evAnalytics.entryId).not.toBe(listId)
  })

  it.each(['#tariffs', '#tariffs/edit/one', '#tariffs/edit/', '#tariffs/edit/%E0%A4%A'])(
    'adopts or repairs %s in place while preserving the host state and URL',
    hash => {
      // Arrange
      const length = history.length

      // Act
      start(hash, { host: true, evAnalytics: { tab: 'analytics', entryId: 'stale', tariffListScrollY: 640 } })

      // Assert
      expect(history.length).toBe(length)
      expect(location.pathname + location.search).toBe('/app?q=1')
      expect(location.hash).toBe(hash === '#tariffs/edit/one' ? hash : '#tariffs')
      expect(controller.getSnapshot().activeTab).toBe('tariffs')
      expect(history.state).toMatchObject({ host: true, evAnalytics: { tab: 'tariffs', tariffListScrollY: 0 } })
      expect(history.state.evAnalytics.entryId).not.toBe('stale')
      expect(history.state.evAnalytics.tariffListPredecessorId ?? null).toBeNull()
    },
  )

  it('opens the top of the list for a broken address reached from a scrolled list', async () => {
    // Arrange
    start()
    history.pushState(null, '', '#tariffs/edit/')
    await traverse(() => history.back())
    vi.stubGlobal('scrollY', 640)
    window.dispatchEvent(new Event('scroll'))

    // Act
    await traverse(() => history.forward())

    // Assert
    expect(location.hash).toBe('#tariffs')
    expect(history.state.evAnalytics.tariffListScrollY).toBe(0)
    expect(controller.getSnapshot()).toEqual({ activeTab: 'tariffs', form: { mode: 'closed' }, restoreRequest: null })
  })

  it('decodes key data exactly once and replaces a direct editor on Cancel', () => {
    // Arrange
    start('#tariffs/edit/a%2Fb%23c%3Fd%2525')
    expect(controller.getSnapshot().form).toMatchObject({ logicalTariffKey: 'a/b#c?d%25' })
    const length = history.length

    // Act
    controller.close()

    // Assert
    expect(location.hash).toBe('#tariffs')
    expect(history.length).toBe(length)
    expect(history.state.host).toBe(true)
  })

  it('leaves a foreign address alone even with a stale Tariffs marker', () => {
    // Arrange
    const state = { evAnalytics: { tab: 'tariffs', entryId: 'old' } }

    // Act
    start('#external/view', state)

    // Assert
    expect(controller.getSnapshot().activeTab).toBe('sessions')
    expect(location.hash).toBe('#external/view')
    expect(history.state).toEqual(state)
  })

  it('traverses marked hashless tabs without extra steps from reselecting a tab', async () => {
    // Arrange
    start('')
    controller.selectTab('analytics')
    controller.selectTab('sessions')
    controller.selectTab('sessions')

    // Act
    await traverse(() => history.back())

    // Assert
    expect(controller.getSnapshot().activeTab).toBe('analytics')
    await traverse(() => history.forward())
    expect(controller.getSnapshot().activeTab).toBe('sessions')
  })

  it('replaces an editor whose predecessor differs from the observed list', async () => {
    // Arrange
    start()
    history.pushState({
      evAnalytics: { tab: 'tariffs', entryId: 'edit', ownerId: 'driver', tariffListPredecessorId: 'other' },
    }, '', '#tariffs/edit/one')
    await traverse(() => history.back())
    await traverse(() => history.forward())

    // Act
    controller.close()

    // Assert
    expect(location.hash).toBe('#tariffs')
    expect(history.state.evAnalytics.entryId).not.toBe('edit')
  })

  it('replaces the edit address on save and focuses the new key even on Back', async () => {
    // Arrange
    start()
    controller.openEditor('one')

    // Act
    controller.saved('renamed', controller.getSnapshot().form)

    // Assert
    expect(location.hash).toBe('#tariffs')
    expect(controller.getSnapshot().restoreRequest).toMatchObject({ focusTariffKey: 'renamed', revealFocus: true })
    await traverse(() => history.back())
    expect(controller.getSnapshot().restoreRequest?.focusTariffKey).toBe('renamed')
    await traverse(() => history.forward())
    expect(location.hash).toBe('#tariffs')
  })

  it('keeps a form across token refresh and forgets the previous list when the user changes', () => {
    // Arrange
    start()
    vi.stubGlobal('scrollY', 640)
    controller.openEditor('one')
    const editor = controller.getSnapshot()
    controller.principalChanged('driver')
    expect(controller.getSnapshot()).toBe(editor)

    // Act
    controller.principalChanged('another')

    // Assert
    expect(controller.getSnapshot().form).toMatchObject({ mode: 'edit', logicalTariffKey: 'one' })
    expect(history.state.evAnalytics).toMatchObject({ tariffListPredecessorId: null, tariffListScrollY: 0 })
    controller.close()
    expect(location.hash).toBe('#tariffs')
    expect(controller.getSnapshot().restoreRequest?.scrollY).toBe(0)
  })

  it('treats a disposed owner with the same account as a sign-out', () => {
    // Arrange
    history.replaceState(null, '', '#tariffs/edit/one')
    const owner = new AbortController()
    controller.principalChanged('driver', owner.signal)

    // Act: Sign-out and re-entry can reach the controller as one change.
    owner.abort()
    controller.principalChanged('driver', new AbortController().signal)

    // Assert
    expect(location.hash).toBe('')
    expect(controller.getSnapshot()).toEqual({ activeTab: 'sessions', form: { mode: 'closed' }, restoreRequest: null })
  })

  it('keeps the form when a disposed owner is reported again before its replacement', () => {
    // Arrange
    history.replaceState(null, '', '#tariffs/edit/one')
    const owner = new AbortController()
    controller.principalChanged('driver', owner.signal)
    const editor = controller.getSnapshot()

    // Act: Strict Mode replays setup with the signal that its cleanup disposed.
    owner.abort()
    controller.principalChanged('driver', owner.signal)
    controller.principalChanged('driver', new AbortController().signal)

    // Assert
    expect(controller.getSnapshot()).toBe(editor)
    expect(location.hash).toBe('#tariffs/edit/one')
  })

  it('clears the address, form and restoration on sign-out', () => {
    // Arrange
    start('#tariffs/edit/one')

    // Act
    controller.principalChanged(null)

    // Assert
    expect(location.hash).toBe('')
    expect(history.state).toEqual({ host: true })
    expect(controller.getSnapshot()).toEqual({ activeTab: 'sessions', form: { mode: 'closed' }, restoreRequest: null })
  })

  it('ignores a create save that finishes after Forward opens another form', async () => {
    // Arrange
    start()
    controller.openEditor('one')
    await traverse(() => history.back())
    controller.openCreate()
    const creating = controller.getSnapshot().form
    await traverse(() => history.forward())
    const editor = controller.getSnapshot()

    // Act
    controller.saved('two', creating)

    // Assert
    expect(controller.getSnapshot()).toBe(editor)
    expect(location.hash).toBe('#tariffs/edit/one')
  })

  it('restores a scrolled list on Back from another tab without a focus target', async () => {
    // Arrange
    start()
    vi.stubGlobal('scrollY', 300)
    window.dispatchEvent(new Event('scroll'))
    controller.selectTab('analytics')

    // Act
    await traverse(() => history.back())

    // Assert
    expect(controller.getSnapshot().restoreRequest?.scrollY).toBe(300)
  })

  it('does not restore the list position of a previous user on Back', async () => {
    // Arrange
    start()
    vi.stubGlobal('scrollY', 640)
    window.dispatchEvent(new Event('scroll'))
    controller.selectTab('analytics')
    controller.principalChanged(null)
    controller.principalChanged('another')

    // Act
    await traverse(() => history.back())

    // Assert
    expect(controller.getSnapshot()).toEqual({ activeTab: 'tariffs', form: { mode: 'closed' }, restoreRequest: null })
    expect(history.state.evAnalytics.tariffListScrollY).toBe(0)
  })

  it('opens an editor entry of a previous user without their list position', async () => {
    // Arrange
    start()
    vi.stubGlobal('scrollY', 640)
    controller.openEditor('one')
    controller.selectTab('analytics')
    controller.principalChanged(null)
    controller.principalChanged('another')

    // Act
    await traverse(() => history.back())
    expect(controller.getSnapshot().form).toMatchObject({ mode: 'edit', logicalTariffKey: 'one' })
    controller.close()

    // Assert
    expect(location.hash).toBe('#tariffs')
    expect(controller.getSnapshot().restoreRequest?.scrollY).toBe(0)
  })

  it('drops a focus request collected while signed out', async () => {
    // Arrange
    start()
    controller.openEditor('one')
    controller.selectTab('analytics')
    controller.principalChanged(null)
    await traverse(() => history.back())
    await traverse(() => history.back())

    // Act
    controller.principalChanged('another')

    // Assert
    expect(controller.getSnapshot()).toEqual({ activeTab: 'tariffs', form: { mode: 'closed' }, restoreRequest: null })
  })

  it('leaves history alone on Back until authentication has settled', async () => {
    // Arrange: A reload starts a new controller on entries that already exist.
    start()
    vi.stubGlobal('scrollY', 300)
    window.dispatchEvent(new Event('scroll'))
    const list = history.state
    controller.selectTab('analytics')
    unsubscribe()
    controller = createTariffLocation()
    unsubscribe = controller.subscribe(() => {})

    // Act
    await traverse(() => history.back())

    // Assert
    expect(history.state).toEqual(list)
    controller.principalChanged('driver')
    expect(controller.getSnapshot().restoreRequest?.scrollY).toBe(300)
  })

  it('uses the editor snapshot after reload without trusting its predecessor', () => {
    // Arrange
    start('#tariffs/edit/one', {
      evAnalytics: {
        tab: 'tariffs', entryId: 'old', ownerId: 'driver', tariffListPredecessorId: 'list', tariffListScrollY: 640,
      },
    })

    // Act
    controller.close()

    // Assert
    expect(location.hash).toBe('#tariffs')
    expect(controller.getSnapshot().restoreRequest?.scrollY).toBe(640)
  })
})
