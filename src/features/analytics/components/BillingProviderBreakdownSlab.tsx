import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, X } from 'lucide-react'
import { Slab } from '../../../shared/ui'
import { formatCurrency, formatKwh } from '../../../shared/lib'
import type { AnalyticsLayoutMode } from '../hooks/useAnalyticsLayoutMode'
import { groupBillingProviders, type BillingProviderSort, type ProviderColor } from '../model/billingProviderGrouping'
import { getObservedProviderRateCtPerKwh, getProviderPriceInclBaseFeeCtPerKwh, type BaseFeeProblem, type BillingProviderBreakdown, type BillingProviderGroup } from '../model/billingProviderBreakdown'
import { AnalyticsInfoDisclosure } from './AnalyticsInfoDisclosure'
import { formatConflictMonth } from './analyticsPeriodLabels'

/** Props for the selected-period provider breakdown. */
export interface BillingProviderBreakdownSlabProps {
  breakdown: BillingProviderBreakdown
  isLoading: boolean
  error?: unknown | null
  layoutMode?: AnalyticsLayoutMode
}

type ProviderColorStyle = CSSProperties & {
  '--provider-color': string
}

function providerColorStyle(color: ProviderColor): ProviderColorStyle {
  return {
    '--provider-color': color,
  }
}

function ObservedProviderRate({ group, className = '', unavailableLabel = 'Unavailable' }: { group: BillingProviderGroup; className?: string; unavailableLabel?: string }) {
  const rate = getObservedProviderRateCtPerKwh(group)
  return (
    <span className={className}>
      <span className="sr-only">Observed session rate </span>
      {rate === null ? (
        <><span>{unavailableLabel}</span><span className="sr-only">Observed session rate unavailable: incomplete cost or energy data.</span></>
      ) : `${formatCurrency(rate)}/kWh`}
    </span>
  )
}

/** A second price needs a base fee and an observed session rate to compare with. */
function hasSecondPrice(group: BillingProviderGroup): boolean {
  return group.baseFee !== undefined && getObservedProviderRateCtPerKwh(group) !== null
}

function PriceInclBaseFee({ group, className = '' }: { group: BillingProviderGroup; className?: string }) {
  if (!hasSecondPrice(group)) return null

  const price = getProviderPriceInclBaseFeeCtPerKwh(group)
  const textClasses = 'text-xs font-normal tabular-nums text-slab-secondary'
  // The label follows the value; above it, it would read as a caption of the observed rate.
  return price === null ? (
    <span className={`block ${textClasses} ${className}`}>Price incl. base fee unavailable</span>
  ) : (
    <span className={`flex flex-wrap justify-end gap-x-1 ${textClasses} ${className}`}>
      <span className="whitespace-nowrap"><span className="sr-only">Price incl. base fee </span>{formatCurrency(price)}/kWh</span>
      {' '}
      <span aria-hidden="true" className="whitespace-nowrap">incl. base fee</span>
    </span>
  )
}

function formatBaseFeeProblem(providerName: string, problem: BaseFeeProblem): string {
  if (problem.reason === 'unreadable_tariff_history') return 'Tariff history could not be read.'
  if (problem.reason === 'missing_tariff_history') {
    return `${providerName}: Tariff history for one or more sessions is incomplete.`
  }

  const [conflict, ...furtherConflicts] = problem.conflicts
  const further = furtherConflicts.length > 0 ? ` and ${furtherConflicts.length} more` : ''
  return `${providerName}: Tariff dates overlap for ${conflict.tariffNames[0]} and ${conflict.tariffNames[1]} in ${formatConflictMonth(conflict.month)}${further}.`
}

/** Explains each unavailable second price once, including those inside Others. */
function getBaseFeeWarnings(providers: readonly BillingProviderGroup[]): string[] {
  return [...new Set(providers.flatMap((provider) => (
    hasSecondPrice(provider) && provider.baseFee?.status === 'unavailable'
      ? provider.baseFee.problems.map((problem) => formatBaseFeeProblem(provider.name, problem))
      : []
  )))]
}

function BaseFeeList({ providers }: { providers: readonly BillingProviderGroup[] }) {
  const headingId = useId()
  const fees = providers.flatMap(({ normalizedName, name, baseFee }) => (
    baseFee?.status === 'ready' ? [{ normalizedName, name, feeCents: baseFee.feeCents }] : []
  ))
  if (fees.length === 0) return null

  return (
    <div className="mt-3 space-y-1">
      <p id={headingId} className="font-semibold text-primary">Base fees counted in this period</p>
      <ul aria-labelledby={headingId} className="text-slab-secondary">
        {fees.map(({ normalizedName, name, feeCents }) => (
          <li key={normalizedName} className="tabular-nums wrap-anywhere">{name}: {formatCurrency(feeCents)}</li>
        ))}
      </ul>
    </div>
  )
}

const providerPriceExplanation = "Observed session rate is session spend divided by billed energy. Price incl. base fee adds the provider's base fees. A calendar month counts in full, even while it is in progress. Rolling ranges and tariffs that applied for only part of a month count by days. A base fee counts only in months with at least one session on that tariff. Both prices describe past sessions and need a valid cost and billed energy for every session."

const mobileProviderColumns = 'flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1'

// Sidebar rows become a table only when the card itself is wide enough. The threshold is in rem, so
// enlarged text keeps the stacked rows even in a wide window. Header, rows and member rows share it.
const sidebarColumns = '@min-[34rem]/providers:grid @min-[34rem]/providers:grid-cols-[minmax(0,1fr)_minmax(4rem,6rem)_minmax(5rem,7rem)_minmax(4rem,6rem)]'

function MobileProviderValues({ group, color, name = group.name }: {
  group: BillingProviderGroup
  color: ProviderColor
  name?: ReactNode
}) {
  return (
    <>
      <span className="flex min-w-0 flex-[1_1_6.5rem] items-start gap-[12px]">
        <span aria-hidden="true" className="mt-1.5 size-[12px] shrink-0 rounded-full bg-[var(--provider-color)]" style={providerColorStyle(color)} />
        <span className="min-w-0 space-y-1 wrap-anywhere">
          <span className="block text-sm font-medium text-primary">{name}</span>
          <span className="block text-xs tabular-nums text-slab-secondary">
            {group.billedEnergyKwh === null
              ? 'Energy unavailable'
              : <><span className="sr-only">Billed energy </span>{formatKwh(group.billedEnergyKwh)} kWh</>}
            {group.validBilledEnergySessionCount < group.sessionCount && ` · ${group.validBilledEnergySessionCount}/${group.sessionCount} measured`}
          </span>
        </span>
      </span>
      <span className="ml-auto flex min-w-0 flex-[0_1_6.5rem] flex-col items-end text-right wrap-anywhere">
        <ObservedProviderRate group={group} unavailableLabel="Rate unavailable" className="max-w-full text-sm font-semibold tabular-nums text-primary" />
        <PriceInclBaseFee group={group} className="mb-1 max-w-full" />
        <span className="max-w-full text-xs tabular-nums text-slab-secondary">
          {group.totalCostCents === null ? 'Spend unavailable' : <><span className="sr-only">Session spend </span>{formatCurrency(group.totalCostCents)}</>}
        </span>
        {group.totalCostCents === 0 && <span className="text-xs text-slab-secondary">Free</span>}
      </span>
    </>
  )
}

/** Shows selected-period spending and billed energy grouped by provider. */
export function BillingProviderBreakdownSlab({ breakdown, isLoading, error = null, layoutMode = 'bottom-dock' }: BillingProviderBreakdownSlabProps) {
  const [sortBy, setSortBy] = useState<BillingProviderSort>('energy')
  const [isOthersExpanded, setIsOthersExpanded] = useState(false)
  const [isOthersSheetOpen, setIsOthersSheetOpen] = useState(false)
  const detailsId = useId()
  const sheetHeadingId = useId()
  const othersButtonRef = useRef<HTMLButtonElement>(null)
  const sheetCloseRef = useRef<HTMLButtonElement>(null)
  const sheetRef = useRef<HTMLElement>(null)
  const sheetRootRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const providerListRef = useRef<HTMLUListElement>(null)
  const othersWasFocused = useRef(false)
  const restoreFocusAfterContextChange = useRef(false)
  const groupedProviders = groupBillingProviders(breakdown.groups, layoutMode, sortBy)
  const othersGroup = groupedProviders.groups.find((group) => group.isOthers)
  const membersIdentity = othersGroup?.members?.map((member) => member.normalizedName).sort().join('|') ?? ''
  const isBlocked = isLoading || error !== null
  const providers = groupedProviders.groups.flatMap((group) => group.members ?? [group])
  const baseFeeWarnings = getBaseFeeWarnings(providers)
  const previousSheetContext = useRef({ layoutMode, membersIdentity, isBlocked })
  const positiveEnergyGroups = groupedProviders.barGroups.filter((group) => (group.billedEnergyKwh ?? 0) > 0)
  const positiveEnergyTotal = positiveEnergyGroups.reduce((total, group) => total + (group.billedEnergyKwh ?? 0), 0)
  const showEnergyBar = groupedProviders.groups.length > 1 && positiveEnergyTotal > 0
  const hasPartialBilledEnergy = breakdown.validBilledEnergySessionCount < breakdown.sessionCount
  const energyBarLabel = hasPartialBilledEnergy ? 'Known billed energy by provider' : 'Billed energy by provider'
  const rateText = (group: BillingProviderGroup) => {
    const rate = getObservedProviderRateCtPerKwh(group)
    return rate === null ? 'Unavailable; incomplete cost or energy data' : `${formatCurrency(rate)}/kWh`
  }
  const priceInclBaseFeeText = (group: BillingProviderGroup) => {
    if (!hasSecondPrice(group)) return ''
    const price = getProviderPriceInclBaseFeeCtPerKwh(group)
    return `; Price incl. base fee ${price === null ? 'unavailable' : `${formatCurrency(price)}/kWh`}`
  }

  useLayoutEffect(() => {
    if (!groupedProviders.groups.some((group) => group.isOthers) && othersWasFocused.current) {
      othersWasFocused.current = false
      providerListRef.current?.focus()
    }
  }, [groupedProviders.groups])

  const dismissOthersSheet = useCallback(() => setIsOthersSheetOpen(false), [])

  useLayoutEffect(() => {
    const contextChanged = previousSheetContext.current.layoutMode !== layoutMode
      || previousSheetContext.current.membersIdentity !== membersIdentity
      || previousSheetContext.current.isBlocked !== isBlocked
    if (contextChanged) {
      restoreFocusAfterContextChange.current = isOthersSheetOpen
        || (isOthersExpanded && othersWasFocused.current)
      setIsOthersSheetOpen(false)
      setIsOthersExpanded(false)
    }
    previousSheetContext.current = { layoutMode, membersIdentity, isBlocked }
  }, [isBlocked, isOthersExpanded, isOthersSheetOpen, layoutMode, membersIdentity])

  useEffect(() => {
    const root = sheetRootRef.current
    const dialog = sheetRef.current
    if (!isOthersSheetOpen || !root || !dialog) return undefined

    const trigger = othersButtonRef.current
    const body = document.body
    const previousOverflow = body.style.overflow
    const previousPadding = body.style.paddingRight
    const viewportWidth = document.documentElement.clientWidth
    const scrollbarWidth = viewportWidth > 0 ? Math.max(0, window.innerWidth - viewportWidth) : 0
    const backgrounds = Array.from(body.children)
      .filter((element): element is HTMLElement => element instanceof HTMLElement && element !== root)
      .map((element) => ({ element, inert: element.inert, inertAttribute: element.getAttribute('inert') }))

    backgrounds.forEach(({ element }) => {
      element.inert = true
      element.setAttribute('inert', '')
    })
    body.style.overflow = 'hidden'
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `calc(${getComputedStyle(body).paddingRight} + ${scrollbarWidth}px)`
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        dismissOthersSheet()
      } else if (event.key === 'Tab') {
        const focusable = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        const first = focusable[0]
        const last = focusable.at(-1)
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last?.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first?.focus()
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    sheetCloseRef.current?.focus()

    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      body.style.overflow = previousOverflow
      body.style.paddingRight = previousPadding
      backgrounds.forEach(({ element, inert, inertAttribute }) => {
        element.inert = inert
        if (inertAttribute === null) element.removeAttribute('inert')
        else element.setAttribute('inert', inertAttribute)
      })
      if (trigger?.isConnected) {
        trigger.focus({ preventScroll: true })
      }
    }
  }, [dismissOthersSheet, isOthersSheetOpen])

  useEffect(() => {
    if (isOthersSheetOpen || !restoreFocusAfterContextChange.current) return

    restoreFocusAfterContextChange.current = false
    const liveTrigger = othersButtonRef.current
    const focusTarget = liveTrigger?.isConnected ? liveTrigger : providerListRef.current ?? headingRef.current
    focusTarget?.focus({ preventScroll: true })
  }, [isBlocked, isOthersSheetOpen, layoutMode, membersIdentity])

  return (
    <Slab padding="none" className={`@container/providers w-full space-y-5 ${layoutMode === 'bottom-dock' ? 'p-[20px]' : 'p-5 md:p-8'}`} aria-busy={isLoading && error === null}>
      <div className="space-y-1">
        <div className={`flex min-w-0 flex-wrap items-center gap-1 ${layoutMode === 'bottom-dock' ? 'gap-x-2' : ''}`}>
          <div className={`flex items-center gap-1 ${layoutMode === 'bottom-dock' ? 'min-w-0' : 'shrink-0'}`}>
          <h2 ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60">Billing providers</h2>
          <AnalyticsInfoDisclosure
            layoutMode={layoutMode}
            heading="About billing providers"
            explanation={providerPriceExplanation}
            figures={!isBlocked && <BaseFeeList providers={providers} />}
            additionalContent={layoutMode === 'bottom-dock' && othersGroup && (
              <div className="mt-2 space-y-1">
                <h3 className="font-semibold text-primary">Sorting and grouping</h3>
                <p className="text-slab-secondary">
                  The top providers are selected by billed energy. Changing the sort order rearranges these providers but does not change which providers are shown. Others contains the remaining providers.
                </p>
              </div>
            )}
            closeLabel="Close billing provider information"
            dismissLabel="Dismiss billing provider information"
            triggerKey="provider-rates"
          />
          </div>
          {!isLoading && error === null && breakdown.sessionCount > 0 && <label className={`ml-auto flex min-h-[44px] max-w-full items-center gap-2 text-sm text-primary ${layoutMode === 'bottom-dock' ? 'min-w-0' : 'flex-wrap'}`}>
            <span className={layoutMode === 'bottom-dock' ? 'sr-only' : ''}>Sort providers</span>
            <select
              aria-label="Sort providers"
              value={sortBy}
              onChange={(event) => setSortBy(event.target.value as BillingProviderSort)}
              className={`min-h-[44px] max-w-full scroll-mt-24 rounded-lg border border-slab-border bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${layoutMode === 'bottom-dock' ? 'min-w-0 px-2' : 'px-3'}`}
            >
              <option value="energy" aria-label="Billed energy, highest first">Most energy</option>
              <option value="spending" aria-label="Session spend, highest first">Most spend</option>
              <option value="price" aria-label="Price incl. base fee, lowest first">Lowest price</option>
            </select>
          </label>}
        </div>
      </div>
      {error !== null ? (
        <p className="text-sm text-slab-secondary">Billing provider data unavailable.</p>
      ) : isLoading ? (
        <div role="status">
          <span className="sr-only">Loading billing providers</span>
          <div aria-hidden="true" className="h-24 animate-pulse rounded-xl bg-secondary/10 motion-reduce:animate-none" />
        </div>
      ) : breakdown.sessionCount === 0 ? (
        <p className="text-sm text-slab-secondary">No charging sessions recorded for this period.</p>
      ) : (
        <div className="space-y-5">
          {(layoutMode === 'sidebar' || othersGroup) && <div className="space-y-1">
            {othersGroup && <p className="text-xs text-slab-secondary">{layoutMode === 'bottom-dock'
              ? 'Top providers by billed energy. Others groups the rest.'
              : 'Top providers by billed energy. Sorting changes their order; expand Others to see the remaining providers.'}</p>}
          </div>}
          <div className="space-y-1">
            <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h3 aria-hidden={showEnergyBar || undefined} className="text-xs font-medium text-slab-secondary">{energyBarLabel}</h3>
              {breakdown.billedEnergyKwh !== null && (
                <p className="text-sm font-semibold tabular-nums text-primary">
                  {formatKwh(breakdown.billedEnergyKwh)} <span className="text-xs font-normal">kWh</span>
                </p>
              )}
            </div>
            {showEnergyBar && (
              <div
                role="img"
                aria-label={`${energyBarLabel}: ${groupedProviders.barGroups.map((group) => `${group.name} ${group.billedEnergyKwh === null ? 'energy unavailable' : `${formatKwh(group.billedEnergyKwh)} kWh`}`).join(', ')}`}
                className="flex h-3 w-full overflow-hidden rounded-full bg-secondary/10"
              >
                {positiveEnergyGroups.map((group) => (
                  <span
                    key={group.isOthers ? 'group:others' : `provider:${group.normalizedName}`}
                    aria-hidden="true"
                    className="h-full min-w-0 border-l border-surface bg-[var(--provider-color)] first:border-l-0"
                    style={{ ...providerColorStyle(group.color), width: `${((group.billedEnergyKwh ?? 0) / positiveEnergyTotal) * 100}%` }}
                  />
                ))}
              </div>
            )}
            {hasPartialBilledEnergy && (
              <p className="text-xs text-slab-secondary">Available for {breakdown.validBilledEnergySessionCount} of {breakdown.sessionCount} sessions.</p>
            )}
            {positiveEnergyTotal === 0 && (
              <p className="text-xs text-slab-secondary">No provider distribution is shown because no sessions have positive known billed energy.</p>
            )}
            {breakdown.totalSessionSpendCents === null && <p className="text-xs text-slab-secondary">At least one session has an invalid recorded cost.</p>}
            {baseFeeWarnings.map((warning) => <p key={warning} className="text-xs text-slab-secondary wrap-anywhere">{warning}</p>)}
          </div>
          <div>
            {layoutMode === 'sidebar' && <div aria-hidden="true" className={`hidden gap-x-3 pb-1 text-xs font-medium text-slab-secondary ${sidebarColumns}`}>
              <span>Provider</span>
              <span className="text-right">Billed energy</span>
              <span className="text-right">Observed session rate</span>
              <span className="text-right">Session spend</span>
            </div>}
          <ul ref={providerListRef} tabIndex={-1} className="divide-y divide-slab-border border-t border-slab-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60" aria-label="Provider totals">
            {groupedProviders.groups.map((group) => {
              return (
                <li key={group.isOthers ? 'group:others' : `provider:${group.normalizedName}`} className="min-w-0 py-2">
                  {group.isOthers && layoutMode === 'bottom-dock' ? (
                    <button
                      ref={othersButtonRef}
                      type="button"
                      aria-haspopup="dialog"
                      aria-controls={isOthersSheetOpen ? `${sheetHeadingId}-dialog` : undefined}
                      aria-describedby={`${detailsId}-aggregate-description`}
                      aria-label={`Show ${group.members?.length ?? 0} other ${group.members?.length === 1 ? 'provider' : 'providers'}`}
                      onFocus={() => { othersWasFocused.current = true }}
                      onBlur={() => { othersWasFocused.current = false }}
                      onClick={() => setIsOthersSheetOpen(true)}
                      className="grid min-h-[44px] w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 rounded-lg text-left active:bg-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                    >
                      <span className={mobileProviderColumns}>
                        <MobileProviderValues group={group} color={group.color} name={(
                          <>Others <span className="text-slab-secondary">({group.members?.length ?? 0} {group.members?.length === 1 ? 'provider' : 'providers'})</span></>
                        )} />
                      </span>
                      <ChevronRight aria-hidden="true" className="size-4 text-slab-secondary" />
                      <span id={`${detailsId}-aggregate-description`} className="sr-only">
                        {group.billedEnergyKwh === null
                          ? 'Billed energy unavailable'
                          : `Billed energy ${formatKwh(group.billedEnergyKwh)} kWh`}
                        ; {group.validBilledEnergySessionCount} of {group.sessionCount} sessions measured
                        ; {group.totalCostCents === null
                          ? 'Session spend unavailable'
                          : `Session spend ${formatCurrency(group.totalCostCents)}`}
                        ; Observed session rate {rateText(group)}{priceInclBaseFeeText(group)}
                      </span>
                    </button>
                  ) : layoutMode === 'bottom-dock' ? (
                    <div className={mobileProviderColumns}>
                      <MobileProviderValues group={group} color={group.color} />
                    </div>
                  ) : (
                    <div className={`flex min-w-0 flex-wrap ${hasSecondPrice(group) ? 'items-baseline' : 'items-center'} gap-x-3 ${sidebarColumns}`}>
                      <div className="flex min-w-0 flex-[1_1_8rem] items-start gap-3">
                        <span aria-hidden="true" className="mt-1.5 size-3 shrink-0 rounded-full bg-[var(--provider-color)]" style={providerColorStyle(group.color)} />
                        <div className="min-w-0 self-baseline space-y-1">
                          {group.isOthers ? (
                            <button
                              ref={othersButtonRef}
                              type="button"
                              aria-expanded={isOthersExpanded}
                              aria-controls={detailsId}
                              onFocus={() => { othersWasFocused.current = true }}
                              onBlur={() => { othersWasFocused.current = false }}
                              onClick={() => setIsOthersExpanded((expanded) => !expanded)}
                              className="min-h-[44px] rounded-lg text-left text-sm font-medium text-primary underline decoration-secondary/50 underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                            >
                              Others <span className="text-slab-secondary">
                                ({group.members?.length ?? 0} {group.members?.length === 1 ? 'provider' : 'providers'})
                              </span>
                            </button>
                          ) : (
                            <p className="break-words text-sm font-medium text-primary">{group.name}</p>
                          )}
                          <p className="text-xs text-slab-secondary @min-[34rem]/providers:hidden">
                            {group.billedEnergyKwh === null ? 'Energy unavailable' : `${formatKwh(group.billedEnergyKwh)} kWh`}
                            {group.validBilledEnergySessionCount < group.sessionCount && ` · ${group.validBilledEnergySessionCount}/${group.sessionCount} measured`}
                          </p>
                        </div>
                      </div>
                      <p className="hidden text-right text-sm tabular-nums text-slab-secondary @min-[34rem]/providers:block">
                        {group.billedEnergyKwh === null ? <><span className="sr-only">Billed energy </span>Unavailable</> : `${formatKwh(group.billedEnergyKwh)} kWh`}
                        {group.validBilledEnergySessionCount < group.sessionCount && (
                          <span className="block text-[10px]">{group.validBilledEnergySessionCount}/{group.sessionCount} measured</span>
                        )}
                      </p>
                      <div className="hidden text-right @min-[34rem]/providers:block">
                        <ObservedProviderRate group={group} className="text-sm font-medium tabular-nums text-primary" />
                        <PriceInclBaseFee group={group} />
                      </div>
                      <p className={`ml-auto ${hasSecondPrice(group) ? 'min-w-0 flex-[0_1_8rem]' : 'shrink-0'} text-right text-sm font-semibold tabular-nums text-primary`}>
                        {group.totalCostCents === null ? <><span className="sr-only">Session spend </span>Unavailable</> : formatCurrency(group.totalCostCents)}
                        {group.totalCostCents === 0 && <span className="block text-xs font-normal text-slab-secondary">Free</span>}
                        <ObservedProviderRate group={group} className="block text-xs font-medium text-slab-secondary @min-[34rem]/providers:hidden" />
                        <PriceInclBaseFee group={group} className="@min-[34rem]/providers:hidden" />
                      </p>
                    </div>
                  )}
                  {group.isOthers && isOthersExpanded && (
                    <ul id={detailsId} className="mt-1 divide-y divide-slab-border border-t border-slab-border" aria-label="Other provider totals">
                      {group.members?.map((member) => (
                        <li key={member.normalizedName} className={`flex min-w-0 flex-wrap items-start gap-3 py-2 text-xs ${sidebarColumns}`}>
                          <span className="min-w-0 flex-[1_1_8rem] break-words pl-6 text-primary">
                            {member.name}
                            <span className="block text-slab-secondary @min-[34rem]/providers:hidden">
                              {member.billedEnergyKwh === null ? 'Energy unavailable' : `${formatKwh(member.billedEnergyKwh)} kWh`}
                              {member.validBilledEnergySessionCount < member.sessionCount && ` · ${member.validBilledEnergySessionCount}/${member.sessionCount} measured`}
                            </span>
                          </span>
                          <span className="hidden text-right tabular-nums text-slab-secondary @min-[34rem]/providers:block">
                            {member.billedEnergyKwh === null ? <><span className="sr-only">Billed energy </span>Unavailable</> : `${formatKwh(member.billedEnergyKwh)} kWh`}
                            {member.validBilledEnergySessionCount < member.sessionCount && (
                              <span className="block text-[10px]">{member.validBilledEnergySessionCount}/{member.sessionCount} measured</span>
                            )}
                          </span>
                          <span className="hidden text-right @min-[34rem]/providers:block">
                            <ObservedProviderRate group={member} className="text-sm font-medium tabular-nums text-primary" />
                            <PriceInclBaseFee group={member} />
                          </span>
                          <span className={`ml-auto ${hasSecondPrice(member) ? 'min-w-0 flex-[0_1_8rem]' : ''} text-right tabular-nums text-primary`}>
                            {member.totalCostCents === null ? <><span className="sr-only">Session spend </span>Unavailable</> : formatCurrency(member.totalCostCents)}
                            <ObservedProviderRate group={member} className="block text-xs font-medium text-slab-secondary @min-[34rem]/providers:hidden" />
                            <PriceInclBaseFee group={member} className="@min-[34rem]/providers:hidden" />
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
          </div>
        </div>
      )}
      {isOthersSheetOpen && !isBlocked && othersGroup?.members && createPortal(
        <div ref={sheetRootRef} className="fixed inset-0 z-50 flex items-end justify-center">
          <button
            type="button"
            aria-label="Dismiss other billing providers"
            onClick={dismissOthersSheet}
            className="absolute inset-0 bg-primary/30"
          />
          <section
            id={`${sheetHeadingId}-dialog`}
            ref={sheetRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={sheetHeadingId}
            aria-describedby={`${sheetHeadingId}-description`}
            className="relative z-10 flex max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-1rem)] w-full max-w-lg flex-col overflow-hidden rounded-t-[2rem] border border-slab-border bg-surface px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))] shadow-slab"
          >
            <header className="flex shrink-0 items-start justify-between gap-4">
              <div>
                <h2 id={sheetHeadingId} className="text-base font-semibold text-primary">Other billing providers</h2>
                <p id={`${sheetHeadingId}-description`} className="mt-1 text-sm text-slab-secondary">
                  {othersGroup.members.length} {othersGroup.members.length === 1 ? 'additional provider' : 'additional providers'}
                </p>
              </div>
              <button
                ref={sheetCloseRef}
                type="button"
                aria-label="Close other billing providers"
                onClick={dismissOthersSheet}
                className="flex size-11 shrink-0 items-center justify-center rounded-full text-slab-secondary active:bg-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
              >
                <X aria-hidden="true" className="size-5" />
              </button>
            </header>
            <div className="mt-3 min-h-0 overflow-y-auto overscroll-contain">
            <ul className="divide-y divide-slab-border border-t border-slab-border" aria-label="Other provider totals">
              {othersGroup.members.map((member) => {
                const color = groupedProviders.providerColors.get(member.normalizedName)
                return (
                  <li key={member.normalizedName} className={`${mobileProviderColumns} py-3`}>
                    <MobileProviderValues group={member} color={color ?? '#8E8E93'} />
                  </li>
                )
              })}
            </ul>
            </div>
          </section>
        </div>,
        document.body,
      )}
    </Slab>
  )
}
