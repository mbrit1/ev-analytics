import { CarZap, Loader2, LogOut } from 'lucide-react'
import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react'
import { UploadRecoveryBanner } from './UploadRecoveryBanner'
import { SignOutDialog } from './SignOutDialog'
import { useSignOutFlow } from './useSignOutFlow'
import { visibleSignOutControl } from './visibleSignOutControl'
import { useAuth, LoginForm } from '../features/auth'
import { TariffList } from '../features/charging-plans'
import {
  ChargingHistory,
  SessionForm,
  saveSession,
  type SaveSessionRequest,
} from '../features/charging-sessions'
import {
  retryActiveSyncRuntime,
  startSyncRuntime,
  ProviderConflictRecoveryDialog,
  SyncStatusIndicator,
  useProviderConflictRecovery,
  useSyncStatus,
} from '../features/offline-sync'
import { type ChargingSession } from '../infra/db'
import { isOrdinaryLinkActivation } from '../shared/lib'
import { Navigation, PageActionSlab } from '../shared/ui'
import { retainDialogBackground } from '../shared/ui/isolateDialogBackground'
import { type NavigationTab } from '../shared/ui/Navigation/types'
import { AnalyticsPage } from '../features/analytics'
import { useTariffLocation } from './useTariffLocation'
import { tariffEditHref } from './tariffLocation'

type SessionFormState =
  | { mode: 'closed' }
  | { mode: 'create' }
  | { mode: 'edit'; session: ChargingSession }

type HistoryRestoreRequest =
  | { type: 'position'; scrollY: number; focusSessionId?: string | null }
  | { type: 'session'; sessionId: string }

type TariffModalState = {
  isOpen: boolean;
  isPending: boolean;
}

/**
 * Root application shell for the authenticated EV Analytics experience.
 *
 * Coordinates auth gating, initial remote-to-local sync after login, top-level
 * navigation, and create-session flow while keeping data entry available from
 * the local Dexie-backed feature services.
 */
function App() {
  const { user, loading, signOut, ownerSignal } = useAuth()
  const syncStatus = useSyncStatus(user?.id)
  const handleRecoveryCommitted = useCallback(() => {
    retryActiveSyncRuntime()
  }, [])
  const providerConflictRecovery = useProviderConflictRecovery({
    userId: user?.id,
    onRecoveryCommitted: handleRecoveryCommitted,
  })
  const [sessionFormState, setSessionFormState] = useState<SessionFormState>({ mode: 'closed' })
  const [historyRestoreRequest, setHistoryRestoreRequest] = useState<HistoryRestoreRequest | null>(null)
  const [tariffModalState, setTariffModalState] = useState<TariffModalState>({ isOpen: false, isPending: false })
  const isSessionFormOpen = sessionFormState.mode !== 'closed'
  const historyScrollSnapshotRef = useRef(0)
  const mainRef = useRef<HTMLElement>(null)
  const addSessionButtonRef = useRef<HTMLButtonElement>(null)
  const shouldRestoreCreateFocusRef = useRef(false)
  const userId = user?.id
  const { controller, activeTab, form: tariffFormState, restoreRequest: tariffRestoreRequest } =
    useTariffLocation(loading, userId, ownerSignal)
  const [sessionStateOwner, setSessionStateOwner] = useState(ownerSignal)

  // App stays mounted behind the login form, so session state must not outlive its account.
  // The signal also changes if the same account signs out and in before React rerenders.
  // Resetting during render keeps the form from rendering for the next account.
  if (sessionStateOwner !== ownerSignal) {
    setSessionStateOwner(ownerSignal)
    setSessionFormState({ mode: 'closed' })
    setHistoryRestoreRequest(null)
  }

  // Runs before the effect that moves focus to Add Session.
  useLayoutEffect(() => {
    shouldRestoreCreateFocusRef.current = false
    historyScrollSnapshotRef.current = 0
  }, [ownerSignal])

  const visibleTariffModalState = activeTab === 'tariffs'
    ? tariffModalState
    : { isOpen: false, isPending: false }
  const providerRecoveryRequested = providerConflictRecovery.isOpen && providerConflictRecovery.state.kind !== 'closed'
  const recoveryExclusion = providerRecoveryRequested && !visibleTariffModalState.isPending
  const recoveryWaitingForTariff = providerRecoveryRequested && visibleTariffModalState.isPending
  const releaseTariffBackground = useRef<(() => void) | undefined>(undefined)

  useLayoutEffect(() => {
    if (recoveryWaitingForTariff) releaseTariffBackground.current ??= retainDialogBackground()
  }, [recoveryWaitingForTariff])

  useEffect(() => {
    if (recoveryWaitingForTariff) return
    releaseTariffBackground.current?.()
    releaseTariffBackground.current = undefined
  }, [recoveryWaitingForTariff])

  useEffect(() => () => {
    releaseTariffBackground.current?.()
    releaseTariffBackground.current = undefined
  }, [])

  useEffect(() => {
    // A token refresh can replace the user object while the same owner is syncing.
    const disposeSyncRuntime = startSyncRuntime({ userId });
    return () => {
      void disposeSyncRuntime();
    };
  }, [userId]);

  const handleTabChange = (tab: NavigationTab) => {
    if (tab === activeTab) return
    controller.selectTab(tab)
    if (tab !== 'sessions') {
      shouldRestoreCreateFocusRef.current = false
      setSessionFormState({ mode: 'closed' })
      setHistoryRestoreRequest(null)
    }
  }

  const logout = useSignOutFlow(userId, signOut, providerConflictRecovery.open, ownerSignal)

  const handleOpenCreateSession = () => {
    shouldRestoreCreateFocusRef.current = false
    historyScrollSnapshotRef.current = window.scrollY
    setHistoryRestoreRequest(null)
    setSessionFormState({ mode: 'create' })
  }

  const handleAddSessionFromAnalytics = () => {
    handleTabChange('sessions')
    handleOpenCreateSession()
  }

  const handleReviewTariffsFromAnalytics = () => {
    handleTabChange('tariffs')
  }

  const handleOpenEditSession = (session: ChargingSession) => {
    historyScrollSnapshotRef.current = window.scrollY
    setHistoryRestoreRequest(null)
    setSessionFormState({ mode: 'edit', session })
  }

  const handleCloseSessionForm = () => {
    shouldRestoreCreateFocusRef.current = sessionFormState.mode === 'create'
    const focusSessionId = sessionFormState.mode === 'edit'
      ? sessionFormState.session.id
      : null
    setSessionFormState({ mode: 'closed' })

    if (focusSessionId == null && historyScrollSnapshotRef.current <= 0) {
      setHistoryRestoreRequest(null)
      return
    }

    setHistoryRestoreRequest({
      type: 'position',
      scrollY: historyScrollSnapshotRef.current,
      focusSessionId,
    })
  }

  const handleSessionSubmit = async (request: SaveSessionRequest) => {
    // Session writes persist locally and queue remote sync, so the form can
    // close immediately after the local transaction succeeds.
    await saveSession(request)
    // A save can commit just before the account changes and report back afterwards.
    if (request.signal?.aborted) return
    shouldRestoreCreateFocusRef.current = false
    setSessionFormState({ mode: 'closed' })
    setHistoryRestoreRequest({ type: 'session', sessionId: request.session.id })
  }

  useEffect(() => {
    if (isSessionFormOpen || !shouldRestoreCreateFocusRef.current) {
      return
    }

    const addSessionButton = addSessionButtonRef.current
    if (addSessionButton == null) {
      return
    }

    addSessionButton.focus({ preventScroll: true })
    shouldRestoreCreateFocusRef.current = false
  }, [isSessionFormOpen])

  /**
   * The review button leaves the banner once the conflict is resolved or the connection is lost.
   * The opener is the body if nothing had focus, for example after recovery replaced a tariff dialog.
   */
  const returnFocusFromRecovery = (opener: HTMLElement | null, originalOpener: HTMLElement | null) => {
    if (opener?.isConnected && opener !== document.body) return opener
    // A review opened from sign-out returns to the visible sign-out control.
    if (originalOpener?.matches('[data-sign-out]')) return visibleSignOutControl(originalOpener)
    const heading = mainRef.current?.querySelector<HTMLElement>('#upload-heading')
    // Keep the driver's scroll position even when the heading is offscreen.
    const target = heading ?? mainRef.current
    target?.focus({ preventScroll: true })
    return null
  }

  const mobileMainPaddingClass = 'pb-[var(--mobile-content-clearance-dock-only)]'

  if (loading) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-environment">
        <Loader2 className="w-8 h-8 text-accent animate-spin motion-reduce:animate-none" />
      </div>
    )
  }

  if (!user) {
    // The stable wrapper keeps typed credentials when a late failure adds the notice.
    return (
      <div className="bg-environment">
        {logout.failed && (
          <div className="px-4 pt-[max(1rem,env(safe-area-inset-top))]">
            <div role="alert" className="mx-auto w-full max-w-md rounded-lg bg-red-500/10 p-3 text-sm text-red-800 dark:text-red-300 [overflow-wrap:anywhere]">
              Sign-out didn’t finish. Some data may still be on this device. Sign in, then sign out again to clear it.
            </div>
          </div>
        )}
        <LoginForm />
      </div>
    )
  }

  return (
    <div className="min-h-[100dvh] bg-environment">
      <div className="max-w-[1440px] mx-auto flex md:flex-row flex-col min-h-[100dvh]">
        {/* Navigation (Sidebar on Desktop, BottomNav on Mobile) */}
        <Navigation
          activeTab={activeTab}
          onTabChange={handleTabChange}
        />
        {/* Main Content Wrapper */}
        <div className="flex-1 flex flex-col min-w-0 bg-environment">
          {/* Mobile Header (Hidden on Desktop since Sidebar has the brand) */}
          <header className="md:hidden bg-surface/80 backdrop-blur-md border-b border-secondary/10 sticky top-0 z-10 pt-[env(safe-area-inset-top,0px)]">
            <div className="flex min-h-[64px] flex-wrap items-center justify-between gap-y-[8px] px-[16px] py-[8px]">
              <div className="flex min-w-0 items-center gap-[8px]">
                <CarZap className="h-[24px] w-[24px] shrink-0 text-accent" />
                <span className="min-w-0 font-bold leading-tight tracking-tight text-primary [overflow-wrap:anywhere]">EV Analytics</span>
              </div>
              <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-[12px]">
                <SyncStatusIndicator displayState={syncStatus.displayState} />
                <button
                  data-sign-out
                  onClick={event => void logout.begin(event.currentTarget)}
                  className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center p-[8px] text-secondary transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface motion-reduce:transition-none"
                  aria-label="Sign Out"
                >
                  <LogOut className="h-[20px] w-[20px]" />
                </button>
              </div>
            </div>
          </header>

          {/* Desktop Header (Only Logout button, right aligned) */}
          <header className="hidden md:flex bg-surface/80 backdrop-blur-md sticky top-0 z-10 border-b border-secondary/10">
             <div className="flex-1 px-8 min-h-16 py-2 flex flex-wrap items-center justify-end gap-4">
                <SyncStatusIndicator displayState={syncStatus.displayState} />
                <button
                  data-sign-out
                  onClick={event => void logout.begin(event.currentTarget)}
                  className="flex items-center gap-2 p-2 text-secondary hover:text-primary transition-colors min-h-[44px] focus-visible:outline-2 focus-visible:outline-accent"
                  aria-label="Sign Out"
                >
                  <span className="font-bold">Sign Out</span>
                  <LogOut className="w-5 h-5" />
                </button>
             </div>
          </header>

          {/* Main Content */}
          <main
            ref={mainRef}
            tabIndex={-1}
            className={`flex-1 w-full p-4 md:p-8 ${mobileMainPaddingClass} md:pb-8`}
          >
            <div
              className={activeTab === 'analytics'
                ? 'mx-auto w-full min-w-0'
                : 'mx-auto max-w-2xl'}
            >
              {logout.failedUnshown && (
                <div role="alert" className="mb-4 p-3 text-sm text-red-500 bg-red-500/10 rounded-lg">
                  Sign-out failed. Please try again.
                </div>
              )}
              {/* Its key must differ from that of TariffList beside it, or React leaves old banners on the page. */}
              <UploadRecoveryBanner
                key={`upload-recovery-${user.id}`}
                userId={user.id}
                status={syncStatus}
                openReview={providerConflictRecovery.open}
              />
              {activeTab === 'analytics' ? (
                <AnalyticsPage
                  onAddSession={handleAddSessionFromAnalytics}
                  onReviewTariffs={handleReviewTariffsFromAnalytics}
                  onReviewSession={sessionId => {
                    handleTabChange('sessions')
                    // Browser Back can leave a session form behind the Analytics tab.
                    setSessionFormState({ mode: 'closed' })
                    setHistoryRestoreRequest({ type: 'session', sessionId })
                  }}
                />
              ) : activeTab === 'tariffs' ? (
                <TariffList
                  key={userId}
                  tariffFormState={tariffFormState}
                  restorationRequest={tariffRestoreRequest ?? undefined}
                  onCreateTariff={controller.openCreate}
                  getTariffEditHref={tariffEditHref}
                  onSwitchTariffPrices={controller.switchPrices}
                  onEditTariff={(logicalTariffKey, event) => {
                    if (!isOrdinaryLinkActivation(event)) return
                    event.preventDefault()
                    controller.openEditor(logicalTariffKey)
                  }}
                  tariffLocationHydration={{
                    providers: syncStatus.hydration.providers,
                    chargingPlans: syncStatus.hydration.charging_plans,
                    onRetry: retryActiveSyncRuntime,
                  }}
                  onCloseForm={controller.close}
                  onSaveComplete={key => controller.saved(key, tariffFormState)}
                  onRestorationComplete={() => controller.restored(tariffRestoreRequest)}
                  recoveryExclusion={recoveryExclusion}
                  onModalStateChange={setTariffModalState}
                  holdSignOut={logout.holdSignOut}
                />
              ) : (
                <div className="space-y-6">
                  {isSessionFormOpen ? (
                    <SessionForm
                      onSubmit={handleSessionSubmit}
                      onCancel={handleCloseSessionForm}
                      initialValues={sessionFormState.mode === 'edit' ? sessionFormState.session : undefined}
                    />
                  ) : (
                    <>
                      <PageActionSlab
                        heading="Charging History"
                        description="Review your charging sessions and add a new session."
                        className="flex-wrap [&>div:first-child]:min-w-0 [&>div:first-child]:flex-[1_1_10rem] [&>div:last-child]:ml-auto"
                        actionLabel="Add Session"
                        onAction={handleOpenCreateSession}
                        actionRef={addSessionButtonRef}
                      />
                      <ChargingHistory
                        onSelectSession={handleOpenEditSession}
                        restorationRequest={historyRestoreRequest ?? undefined}
                        onRestorationComplete={() => setHistoryRestoreRequest(null)}
                        hydrationState={syncStatus.hydration.sessions}
                        onRetryHydration={retryActiveSyncRuntime}
                      />
                    </>
                  )}
                </div>
              )}
            </div>
          </main>
          {logout.dialog && (
            <SignOutDialog {...logout.dialog} dismiss={logout.dismiss} recover={logout.recover} />
          )}
          {recoveryExclusion && providerConflictRecovery.state.kind !== 'closed' && (
            <ProviderConflictRecoveryDialog
              state={providerConflictRecovery.state}
              isPending={providerConflictRecovery.isPending}
              returnFocus={returnFocusFromRecovery}
              onCancel={providerConflictRecovery.cancel}
              onConfirm={() => void providerConflictRecovery.confirm()}
              onAcknowledge={providerConflictRecovery.acknowledge}
            />
          )}
        </div>
      </div>
    </div>
  )
}

export default App
