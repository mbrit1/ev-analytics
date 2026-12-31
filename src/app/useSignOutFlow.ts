import { useLayoutEffect, useRef, useState } from 'react'
import type { SignOutCheck, useAuth } from '../features/auth'
import type { SignOutHold } from '../features/charging-plans'
import { retryActiveSyncRuntime, type ProviderConflictRecoveryOpenInput } from '../features/offline-sync'

/** One shared presentation for both responsive header controls. */
export type SignOutView = SignOutCheck | { kind: 'checking' | 'executing' | 'requested' | 'failed' }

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
  ownerSignal?: AbortSignal,
) {
  const active = useRef<Attempt | null>(null)
  const runningSaves = useRef(new Set<Promise<void>>())
  const [dialog, setDialog] = useState<{ view: SignOutView; trigger: HTMLButtonElement } | null>(null)
  // The sign-in screen reports every failure. The signed-in page only reports
  // those the dialog could not show.
  const [failure, setFailure] = useState<'in-dialog' | 'unshown' | null>(null)

  useLayoutEffect(() => () => {
    active.current?.controller.abort()
    active.current = null
    setDialog(null)
    // The next sign-in has not seen a failure that this owner's dialog reported.
    setFailure(current => current && 'unshown')
    // The signal also changes when the same account signs out and in before React rerenders.
  }, [userId, ownerSignal])

  function dismiss() {
    if (active.current?.executing) return
    active.current?.controller.abort()
    active.current = null
    setDialog(null)
  }

  /** Makes sign-out wait for a save that starts now. A save that needs the driver can stop it. */
  function holdSignOut(): SignOutHold {
    let settle = () => {}
    const save = new Promise<void>((resolve) => { settle = resolve })
    runningSaves.current.add(save)
    return {
      stopSignOut: () => {
        if (!active.current || active.current.executing) return false
        dismiss()
        return true
      },
      release: () => {
        runningSaves.current.delete(save)
        settle()
      },
    }
  }

  async function begin(trigger: HTMLButtonElement) {
    if (active.current) return
    const attempt: Attempt = { controller: new AbortController(), trigger, executing: false }
    active.current = attempt
    // Safari does not focus a clicked button. The dialogs return focus to where it was on opening.
    trigger.focus({ preventScroll: true })
    setFailure(null)
    setDialog({ trigger, view: { kind: 'checking' } })
    // A running save is not in the queue yet, so the checks could not see it.
    while (runningSaves.current.size > 0) await Promise.all(runningSaves.current)
    // Only now does signOut bind to a session, so make sure that it is still the one that asked.
    if (active.current !== attempt || ownerSignal?.aborted) return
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
    } catch {
      // The SDK can emit SIGNED_OUT before local cleanup finishes.
      console.error('Sign-out failed.')
      // A dismissed check stays silent. Once execution started, the failure is
      // reported even if the owner changed, until the next explicit attempt.
      if (!attempt.executing && active.current !== attempt) return
      // The owner signal aborts before React rerenders for the next identity.
      if (active.current === attempt && !ownerSignal?.aborted) {
        attempt.executing = false
        setFailure('in-dialog')
        setDialog({ trigger, view: { kind: 'failed' } })
        return
      }
      setFailure('unshown')
      if (active.current !== attempt) return
    }
    active.current = null
    setDialog(null)
  }

  async function recover(action: 'check' | 'retry' | 'provider' | 'restart') {
    const attempt = active.current
    // A failed sign-out starts over, including every check.
    if (action === 'restart') {
      if (!attempt || dialog?.view.kind !== 'failed') return
      active.current = null
      return begin(attempt.trigger)
    }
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

  return { begin, dialog, dismiss, recover, holdSignOut, failed: failure !== null, failedUnshown: failure === 'unshown' }
}
