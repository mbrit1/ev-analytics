import { useRef, useState, useSyncExternalStore } from 'react'
import { retryPendingUploads, type ProviderConflictRecoveryOpenInput, type SyncStatus } from '../features/offline-sync'

/** In-flow guidance shared by the authenticated pages. */
interface UploadRecoveryBannerProps {
  userId: string
  status: SyncStatus
  openReview: (input: ProviderConflictRecoveryOpenInput) => void
}

function subscribeOnline(listener: () => void) {
  window.addEventListener('online', listener)
  window.addEventListener('offline', listener)
  return () => {
    window.removeEventListener('online', listener)
    window.removeEventListener('offline', listener)
  }
}

const action = 'min-h-[44px] min-w-[44px] rounded-xl border border-slab-border px-4 py-2 font-bold text-accent-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

// Acknowledgement can remove the focused action before the next layout effect.
// Leave focus alone if the user moved on or opened a dialog in the meantime.
function retainFocus(button: HTMLButtonElement | null) {
  if (!button) return
  const main = button.closest('main')
  return () => {
    if (document.activeElement !== button) return
    queueMicrotask(() => {
      if (!main?.isConnected || document.activeElement !== document.body) return
      const target = main.querySelector<HTMLElement>('#upload-heading') ?? main
      target.focus()
    })
  }
}

/** Only a fresh queue observation can clear a warning. A request is not an acknowledgement. */
export function UploadRecoveryBanner({ userId, status, openReview }: UploadRecoveryBannerProps) {
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine)
  const [request, setRequest] = useState<'idle' | 'pending' | 'failed'>('idle')
  const busy = useRef(false)
  const unknown = status.recovery === 'unknown'
  const facts = status.recovery === 'unknown' ? undefined : status.recovery
  const provider = facts?.provider
  const terminal = !!provider || facts?.legacy || facts?.blocked || facts?.overlap
  const delayed = facts?.delayedUntil
  // Being offline explains a first failure, so it needs no warning until reconnect.
  const showRetry = facts?.retry && (online || status.hasBlockingSyncError)
  const show = unknown || terminal || delayed != null || showRetry || facts?.missing
  const canRetry = facts?.retry && online && !!navigator.locks
  const pending = request === 'pending'
  const warningColor = unknown || terminal
    ? 'text-(--feedback-error-foreground)'
    : 'text-(--feedback-warning-foreground)'

  async function retry() {
    if (busy.current || !canRetry) return
    busy.current = true
    setRequest('pending')
    try {
      const requested = await retryPendingUploads(userId)
      setRequest(requested ? 'idle' : 'failed')
    } catch {
      setRequest('failed')
    } finally {
      busy.current = false
      status.recheck?.()
    }
  }

  const heading = unknown ? 'Unable to check uploads'
    : terminal ? 'Some uploads failed'
      : delayed != null && !facts?.retry ? 'Upload delayed' : 'Uploads pending'

  return (
    <>
      {!show && !online && status.hasPendingSync && (
        <p className="mb-4 text-sm text-primary">Offline. Changes saved on this device may still be unsent. In private browsing, keep this tab open until sync finishes.</p>
      )}
      <section
        aria-label={show ? 'Upload recovery' : undefined}
        className={show ? 'mb-4 max-w-2xl rounded-slab border border-slab-border bg-surface p-4 text-sm text-primary shadow-slab wrap-anywhere' : undefined}
      >
        <div aria-live="polite" aria-atomic="true">
          {show && <div className="space-y-1">
            <h2
              id="upload-heading"
              tabIndex={-1}
              className={`scroll-mt-32 text-base font-bold focus-visible:outline-accent ${warningColor}`}
            >
              {heading}
            </h2>
            {unknown && (
              <p>{status.isRechecking ? 'Checking uploads…' : 'We couldn’t verify which changes are waiting to upload.'}</p>
            )}
            {provider && <p>A provider name is already in use. Related changes may have to wait.</p>}
            {facts?.legacy && <p>A provider upload failed. Related changes may be blocked.</p>}
            {facts?.overlap && <p>Tariff dates overlap. Check the dates in Tariffs. If you can edit the affected version, correct its dates and save again.</p>}
            {facts?.blocked && <p>An upload can’t be retried. It may hold up later uploads.</p>}
            {facts?.missing && <p>A receipt is missing from this device. Its upload is blocked.</p>}
            {delayed != null && (
              <p>The earliest retry for a delayed upload is {new Date(Math.ceil(delayed / 1000) * 1000).toLocaleTimeString('de-DE')}. Waiting alone won’t start it.</p>
            )}
            {facts?.retry && <p>Some uploads are unconfirmed.{canRetry && ' Retry requests an upload only for changes that are ready.'}</p>}
            {!online && (provider || facts?.retry || delayed != null) && <p>Reconnect to continue.</p>}
            {online && (provider || facts?.retry) && !navigator.locks && <p>This browser can’t lock the upload queue for sync.</p>}
            {pending && <p>Requesting sync…</p>}
            {request === 'failed' && canRetry && <p>Couldn’t request sync. Uploads are still unconfirmed.</p>}
          </div>}
        </div>
        {show && <>
          <p className="mt-2 text-slab-secondary">
            Unsent changes may exist only on this device. Clearing browser data could erase them. In private browsing, keep this tab open until sync finishes.
          </p>
          <div className="mt-3 flex flex-col gap-2 empty:hidden sm:flex-row sm:flex-wrap">
            {unknown && (
              <button
                ref={retainFocus}
                type="button"
                className={action}
                aria-disabled={status.isRechecking}
                onClick={status.isRechecking ? undefined : status.recheck}
              >
                Check again
              </button>
            )}
            {provider && online && !!navigator.locks && (
              <button ref={retainFocus} type="button" className={action} onClick={() => openReview(provider)}>Review provider conflict</button>
            )}
            {canRetry && <button ref={retainFocus} type="button" className={action} aria-disabled={pending} onClick={retry}>Retry sync</button>}
          </div>
        </>}
      </section>
    </>
  )
}
