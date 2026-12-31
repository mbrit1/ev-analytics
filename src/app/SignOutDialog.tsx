import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { ModalDialog } from '../shared/ui'
import type { SignOutView } from './useSignOutFlow'
import { visibleSignOutControl } from './visibleSignOutControl'

/** Shared mobile sheet and desktop dialog for the initiating control. */
interface SignOutDialogProps {
  view: SignOutView
  trigger: HTMLButtonElement
  dismiss: () => void
  recover: (action: 'check' | 'retry' | 'provider' | 'restart') => void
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
    case 'failed': return ['Sign-out failed', 'You’re still signed in. Check your connection and try again.']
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
  const keep = useRef<HTMLButtonElement>(null)
  const copy = useRef<HTMLDivElement>(null)
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine)
  const [title, detail] = describe(view, online)
  const guidance = view.kind === 'pending' ? view.guidance.kind : undefined
  const hasSecondary = view.kind === 'uncertain' || view.kind === 'requested' || view.kind === 'pending'
    || view.kind === 'failed'

  const secondary = view.kind === 'failed'
    ? { action: 'restart', label: 'Try again' } as const
    : guidance === 'provider' && online
    ? { action: 'provider', label: 'Review provider conflict' } as const
    : guidance === 'retry' && online
      ? { action: 'retry', label: 'Retry sync' } as const
      : { action: 'check', label: 'Check again' } as const

  // Each new message starts at the top, with focus on the safe action. A layout
  // effect, so that focus never rests on the panel first. On opening, and while
  // there is no action, ModalDialog places focus instead.
  useLayoutEffect(() => {
    keep.current?.focus({ preventScroll: true })
    if (copy.current) copy.current.scrollTop = 0
  }, [view, detail])

  // Not a layout effect: on opening, the text has no size until ModalDialog has attached it.
  useEffect(() => {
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

  return (
    <ModalDialog
      headingId="sign-out-title"
      descriptionId="sign-out-detail"
      initialFocusRef={keep}
      onDismiss={view.kind === 'executing' ? undefined : dismiss}
      returnFocus={() => visibleSignOutControl(trigger)}
      placement="bottom-sheet"
      panelClassName="flex max-w-[28rem] flex-col rounded-slab border border-slab-border bg-surface p-[min(5vw,20px)] text-primary shadow-slab [overflow-wrap:anywhere] md:p-[24px]"
    >
      <div
        ref={copy}
        aria-live="polite"
        aria-atomic="true"
        className="min-h-[min(4rem,20dvh)] overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-accent"
      >
        <h2
          id="sign-out-title"
          className={'text-xl font-bold leading-tight' + (view.kind === 'failed' ? ' text-(--feedback-error-foreground)' : '')}
        >
          {title}
        </h2>
        <p id="sign-out-detail" className="mt-2 leading-normal text-slab-secondary">{detail}</p>
      </div>
      {view.kind !== 'executing' && (
        <div className="mt-[20px] flex shrink-0 flex-col gap-[12px] md:flex-row md:flex-wrap">
          <button type="button" ref={keep} className={actionClass + ' grow bg-accent text-white text-[1.1875rem]'} onClick={dismiss}>
            Keep working
          </button>
          {hasSecondary && (
            <button type="button" className={actionClass + ' grow bg-secondary/10'} onClick={() => recover(secondary.action)}>
              {secondary.label}
            </button>
          )}
        </div>
      )}
    </ModalDialog>
  )
}
