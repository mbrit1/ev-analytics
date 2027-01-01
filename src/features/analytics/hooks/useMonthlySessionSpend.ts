import { useMemo } from 'react'
import { useChargingPlanHistory } from '../../charging-plans'
import { useSessions } from '../../charging-sessions'
import type { AnalyticsPeriod, PreviousAnalyticsPeriod } from '../model/analyticsPeriods'
import { getReferencedPlanIds } from '../model/baseFees'
import { calculateBillingProviderBreakdown } from '../model/billingProviderBreakdown'
import { calculateMonthlySessionSpend } from '../model/monthlySessionSpend'
import { comparePreviousPeriod } from '../model/previousPeriodComparison'
import { calculateDrivingTrends, createDrivingCalculator } from '../model/driving'
import { addProviderBaseFees, type TariffHistory } from '../model/providerBaseFees'

/**
 * Reactively aggregates spend and billed energy for the selected Analytics period.
 *
 * Driving and Billing providers share one tariff history read across period
 * changes. Summary remains independent of that read.
 */
export function useMonthlySessionSpend(period: AnalyticsPeriod, previousPeriod: PreviousAnalyticsPeriod, now = new Date()) {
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
  const planVersions = historyState.status === 'success' ? historyState.planVersions : null
  const tariffHistory = useMemo<TariffHistory>(() => planVersions
    ? { status: 'ready', planVersions }
    : { status: 'unreadable' }, [planVersions])
  const waitingForFees = isLoading || historyState.status === 'loading'
  const calculateDriving = useMemo(() => createDrivingCalculator(sessions), [sessions])
  const trends = useMemo(() => waitingForFees || error != null ? null
    : calculateDrivingTrends(calculateDriving, tariffHistory, now),
  [waitingForFees, error, calculateDriving, tariffHistory, now])
  const driving = useMemo(() => waitingForFees || error != null ? null : {
    selected: calculateDriving(period, tariffHistory),
    previous: calculateDriving(previousPeriod, tariffHistory),
  }, [waitingForFees, error, calculateDriving, period, previousPeriod, tariffHistory])
  const providerBreakdown = useMemo(
    () => addProviderBaseFees(calculateBillingProviderBreakdown(sessions, period), {
      sessions, tariffHistory, period,
    }),
    [tariffHistory, sessions, period],
  )
  return {
    result,
    previousResult,
    comparison,
    providerBreakdown,
    driving,
    trends,
    isProviderBreakdownLoading: waitingForFees,
    isLoading,
    error,
    retry,
  }
}
