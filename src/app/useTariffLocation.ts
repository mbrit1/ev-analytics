import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { createTariffLocation } from './tariffNavigation'

/** Resolve the browser location only once authentication has settled. */
export function useTariffLocation(loading: boolean, userId?: string) {
  const [controller] = useState(createTariffLocation)
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useLayoutEffect(() => {
    if (!loading) controller.principalChanged(userId ?? null)
  }, [controller, loading, userId])
  return { controller, ...snapshot }
}
