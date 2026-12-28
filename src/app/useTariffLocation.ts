import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { createTariffLocation } from './tariffLocation'

/** Resolve the browser location only once authentication has settled. */
export function useTariffLocation(loading: boolean, userId?: string, ownerSignal?: AbortSignal) {
  const [controller] = useState(createTariffLocation)
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useLayoutEffect(() => {
    if (!loading) controller.principalChanged(userId ?? null, ownerSignal)
  }, [controller, loading, userId, ownerSignal])
  return { controller, ...snapshot }
}
