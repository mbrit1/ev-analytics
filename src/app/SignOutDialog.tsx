import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { isolateDialogBackground } from '../shared/ui/isolateDialogBackground'
import type { SignOutView } from './useSignOutFlow'

/** Shared mobile sheet and desktop dialog for the initiating control. */
interface SignOutDialogProps {
  view: SignOutView
  trigger: HTMLButtonElement
  dismiss: () => void
  recover: (action: 'check' | 'retry' | 'provider') => void
}

function subscribeOnline(listener: () => void) {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

function describe(view: SignOutView, online: boolean) {
  switch (view.kind) {
    case 'checking': return ['Checking your changes…', 'You can stop this check and keep working.']
    case 'executing': return ['Signing out…', 'Please wait while sign-out finishes.']
    case 'empty': return ['No changes waiting to sync', 'You’re still signed in. Choose Sign Out again when you’re ready.']
    case 'requested': return ['Sync requested', 'You’re still signed in. Check again to see if any changes are waiting.']
    case 'uncertain': return [
      'Unable to check your changes',
      'We stopped sign-out because we couldn’t verify your changes. '
        // An expired session cannot be verified without a connection.
        + (online ? 'Keep your browser data and check again.' : 'Keep your browser data, reconnect, then check again.'),
    ]
    case 'pending': {
      const guidance = {
        provider: online ? 'Review the provider conflict before signing out.' : 'Reconnect to review the provider conflict.',
        overlap: 'Some tariff dates overlap. Review the affected dates in Tariffs.',
        delayed: online ? 'An upload is delayed. Check again later.' : 'Reconnect and check again after the upload delay.',
        blocked: 'An upload is blocked. Keep your browser data until sync finishes.',
        missing: 'A receipt is missing from this device. Keep your browser data.',
        retry: online ? 'You can request another sync.' : 'Reconnect to sync your changes.',
      }[view.guidance.kind]
      return ['You have unsynced changes', 'Signing out could erase changes saved only on this device. ' + guidance]
    }
  }
}

const actionClass = 'min-h-[44px] min-w-[44px] rounded-xl px-[12px] py-[8px] font-bold leading-tight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

/** Keep the decision visible and keyboard accessible even on a scrolled page. */
export function SignOutDialog({ view, trigger, dismiss, recover }: SignOutDialogProps) {
  const [portal] = useState(() => document.createElement('div'))
  const keep = useRef<HTMLButtonElement>(null)
  const copy = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine)
  const [title, detail] = describe(view, online)
  const guidance = view.kind === 'pending' ? view.guidance.kind : undefined
  const canCheck = view.kind === 'uncertain' || view.kind === 'requested' || view.kind === 'pending'

  const secondary = guidance === 'provider' && online
    ? { action: 'provider', label: 'Review provider conflict' } as const
    : guidance === 'retry' && online
      ? { action: 'retry', label: 'Retry sync' } as const
      : { action: 'check', label: 'Check again' } as const

  const latestDismiss = useRef(dismiss)
  useLayoutEffect(() => { latestDismiss.current = dismiss }, [dismiss])

  // Listen on the document, because a backdrop click moves focus out of the panel.
  useLayoutEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        // Capture phase: the background's document-level Escape handlers stay quiet.
        event.stopPropagation()
        latestDismiss.current()
      }
      const element = panel.current
      if (event.key !== 'Tab' || !element) return
      const targets = element.querySelectorAll<HTMLElement>('button, [tabindex="0"]')
      const first = targets[0]
      const last = targets[targets.length - 1]
      const focused = document.activeElement
      const outside = focused === element || !element.contains(focused)
      if (!first || outside || focused === (event.shiftKey ? first : last)) {
        event.preventDefault()
        if (first) (event.shiftKey ? last : first).focus()
        else element.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown, true)
    return () => document.removeEventListener('keydown', handleKeyDown, true)
  }, [])

  useLayoutEffect(() => {
    document.body.appendChild(portal)
    const restore = isolateDialogBackground(portal)
    return () => {
      restore()
      portal.remove()
      const visible = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-sign-out]'))
        .find(button => button.getClientRects().length > 0)
      const destination = visible ?? trigger
      destination.focus({ preventScroll: true })
    }
  }, [portal, trigger])

  useLayoutEffect(() => {
    const element = keep.current ?? panel.current
    element?.focus({ preventScroll: true })
    if (copy.current) copy.current.scrollTop = 0
  }, [view])

  useLayoutEffect(() => {
    const text = copy.current
    if (!text) return
    // Allow keyboard scrolling of enlarged guidance while keeping actions visible.
    const update = () => { text.tabIndex = text.scrollHeight > text.clientHeight ? 0 : -1 }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(text)
    return () => observer.disconnect()
  }, [title, detail])

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/45 px-[12px] pt-[max(12px,env(safe-area-inset-top))] pb-[var(--mobile-content-clearance-dock-only)] md:items-center md:p-[24px]">
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sign-out-title"
        aria-describedby="sign-out-detail"
        tabIndex={-1}
        className="flex max-h-full w-full max-w-[28rem] flex-col overflow-y-auto overscroll-contain rounded-slab border border-slab-border bg-surface p-[min(5vw,20px)] text-primary shadow-slab [overflow-wrap:anywhere] md:p-[24px]"
      >
        <div
          ref={copy}
          aria-live="polite"
          aria-atomic="true"
          className="min-h-[min(4rem,20dvh)] overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-accent"
        >
          <h2 id="sign-out-title" className="text-xl font-bold leading-tight">{title}</h2>
          <p id="sign-out-detail" className="mt-2 leading-normal text-slab-secondary">{detail}</p>
        </div>
        {view.kind !== 'executing' && (
          <div className="mt-[20px] flex shrink-0 flex-col gap-[12px] md:flex-row md:flex-wrap">
            <button type="button" ref={keep} className={actionClass + ' grow bg-accent text-white text-[1.1875rem]'} onClick={dismiss}>
              Keep working
            </button>
            {canCheck && (
              <button type="button" className={actionClass + ' grow bg-secondary/10'} onClick={() => recover(secondary.action)}>
                {secondary.label}
              </button>
            )}
          </div>
        )}
      </div>
    </div>,
    portal,
  )
}
