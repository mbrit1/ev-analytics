import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createTariffLocation } from './tariffNavigation'

/** Resolve the browser location only once authentication has settled. */
export function useTariffLocation(loading: boolean, userId?: string, ownerSignal?: AbortSignal) {
  const [controller] = useState(createTariffLocation)
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const previous = useRef<{ userId?: string; signal?: AbortSignal } | null>(null)
  useLayoutEffect(() => {
    if (loading) return
    // Strict Mode can replay setup with the provider's already disposed signal.
    if (ownerSignal?.aborted) {
      previous.current = null
      return
    }
    // Sign-out and re-entry can be batched into a single render with the same ID.
    if (userId && previous.current?.userId === userId && previous.current.signal?.aborted) {
      controller.principalChanged(null)
    }
    previous.current = { userId, signal: ownerSignal }
    controller.principalChanged(userId ?? null)
  }, [controller, loading, userId, ownerSignal])
  return { controller, ...snapshot }
}
