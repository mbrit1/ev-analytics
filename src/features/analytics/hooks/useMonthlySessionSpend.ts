import { useMemo } from 'react'
import { useChargingPlanHistory } from '../../charging-plans'
import { useSessions } from '../../charging-sessions'
import type { AnalyticsPeriod, PreviousAnalyticsPeriod } from '../model/analyticsPeriods'
import { getReferencedPlanIds } from '../model/baseFees'
import { calculateBillingProviderBreakdown } from '../model/billingProviderBreakdown'
import { calculateMonthlySessionSpend } from '../model/monthlySessionSpend'
import { comparePreviousPeriod } from '../model/previousPeriodComparison'
import { addProviderBaseFees } from '../model/providerBaseFees'

/**
 * Reactively aggregates spend and billed energy for the selected Analytics period.
 *
 * Only the provider breakdown needs tariff history, so it has its own loading
 * state. The history of all sessions is read at once, which keeps it loaded
 * when the period changes.
 */
export function useMonthlySessionSpend(period: AnalyticsPeriod, previousPeriod: PreviousAnalyticsPeriod) {
  const { sessions, isLoading, error, retry } = useSessions()
  const result = useMemo(
    () => calculateMonthlySessionSpend(sessions, period),
    [sessions, period],
  )
  const previousResult = useMemo(
    () => calculateMonthlySessionSpend(sessions, {
      startUtc: previousPeriod.startUtc,
      endUtc: previousPeriod.endUtc,
      isCurrentMonth: false,
      isCompleteMonth: false,
    }),
    [sessions, previousPeriod],
  )
  const comparison = useMemo(
    () => comparePreviousPeriod(result, previousResult, period, previousPeriod),
    [period, previousPeriod, previousResult, result],
  )
  const referencedPlanIds = useMemo(() => getReferencedPlanIds(sessions), [sessions])
  const historyState = useChargingPlanHistory(referencedPlanIds)
  const providerBreakdown = useMemo(
    // While history loads, isProviderBreakdownLoading keeps this result hidden.
    () => addProviderBaseFees(calculateBillingProviderBreakdown(sessions, period), {
      sessions,
      tariffHistory: historyState.status === 'success'
        ? { status: 'ready', planVersions: historyState.planVersions }
        : { status: 'unreadable' },
      period,
    }),
    [historyState, sessions, period],
  )
  return {
    result,
    previousResult,
    comparison,
    providerBreakdown,
    isProviderBreakdownLoading: isLoading || historyState.status === 'loading',
    isLoading,
    error,
    retry,
  }
}
