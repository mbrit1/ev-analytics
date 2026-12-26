import { useLayoutEffect, useRef, useState } from 'react'
import type { SignOutCheck, useAuth } from '../features/auth'
import { retryActiveSyncRuntime, type ProviderConflictRecoveryOpenInput } from '../features/offline-sync'

/** One shared presentation for both responsive header controls. */
export type SignOutView = SignOutCheck | { kind: 'checking' | 'executing' | 'requested' }

interface Attempt {
  controller: AbortController
  trigger: HTMLButtonElement
  checkAgain?: () => Promise<SignOutCheck>
  executing: boolean
}

/** Keep all secondary actions separate from the explicit sign-out entry point. */
export function useSignOutFlow(
  userId: string | undefined,
  signOut: ReturnType<typeof useAuth>['signOut'],
  openReview: (input: ProviderConflictRecoveryOpenInput) => void,
  onSuccess: () => void,
) {
  const active = useRef<Attempt | null>(null)
  const [dialog, setDialog] = useState<{ view: SignOutView; trigger: HTMLButtonElement } | null>(null)
  const [failed, setFailed] = useState(false)

  useLayoutEffect(() => () => {
    active.current?.controller.abort()
    active.current = null
    setDialog(null)
  }, [userId])

  function dismiss() {
    if (active.current?.executing) return
    active.current?.controller.abort()
    active.current = null
    setDialog(null)
  }

  async function begin(trigger: HTMLButtonElement) {
    if (active.current) return
    const attempt: Attempt = { controller: new AbortController(), trigger, executing: false }
    active.current = attempt
    // Safari does not focus a clicked button. The dialogs return focus to where it was on opening.
    trigger.focus({ preventScroll: true })
    setFailed(false)
    setDialog({ trigger, view: { kind: 'checking' } })
    try {
      const result = await signOut({
        signal: attempt.controller.signal,
        onExecuting: () => {
          attempt.executing = true
          setDialog({ trigger, view: { kind: 'executing' } })
        },
      })
      if (result.error && !result.blocked) throw result.error
      if (active.current !== attempt) return
      if (result.blocked) {
        attempt.checkAgain = result.checkAgain
        const view: SignOutCheck = result.guidance
          ? { kind: 'pending', guidance: result.guidance }
          : { kind: 'uncertain' }
        setDialog({ trigger, view })
        return
      }
      onSuccess()
    } catch {
      // The SDK can emit SIGNED_OUT before local cleanup finishes.
      console.error('Sign-out failed.')
      // A dismissed check stays silent. Once execution started, the failure is
      // reported even if the owner changed, until the next explicit attempt.
      if (!attempt.executing && active.current !== attempt) return
      setFailed(true)
      if (active.current !== attempt) return
    }
    active.current = null
    setDialog(null)
  }

  async function recover(action: 'check' | 'retry' | 'provider') {
    const attempt = active.current
    if (!attempt?.checkAgain || dialog?.view.kind === 'checking') return
    const { trigger } = attempt
    setDialog({ trigger, view: { kind: 'checking' } })
    const view = await attempt.checkAgain()
    if (active.current !== attempt) return
    // Revalidate the action against the current owner and queue. A conflict
    // that changed while the sheet was open needs a fresh review decision.
    if (view.kind === 'pending') {
      const next = view.guidance
      const prior = dialog?.view.kind === 'pending' ? dialog.view.guidance : null
      if (action === 'provider' && next.kind === 'provider' && prior?.kind === 'provider'
        && prior.terminalOutboxId === next.terminalOutboxId && prior.stagedProviderId === next.stagedProviderId) {
        dismiss()
        openReview({ terminalOutboxId: next.terminalOutboxId, stagedProviderId: next.stagedProviderId })
        return
      }
      if (action === 'retry' && next.kind === 'retry' && navigator.onLine) {
        retryActiveSyncRuntime()
        setDialog({ trigger, view: { kind: 'requested' } })
        return
      }
    }
    setDialog({ trigger, view })
  }

  return { begin, dialog, dismiss, recover, failed }
}
