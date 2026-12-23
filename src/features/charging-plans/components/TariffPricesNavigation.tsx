import type { MouseEvent } from 'react';
import { Check, Plus } from 'lucide-react';
import { addUtcDays, formatLongDisplayDate } from '../model/logicalTariffs';
import type { OpenedPrices, TariffEditTarget } from '../model/tariffEditTarget';

/** Keeps a date on one line, so that only whole dates wrap. */
const formatDay = (date: Date): string => formatLongDisplayDate(date).replaceAll(' ', '\u00a0');

function describePeriod({ kind, version }: OpenedPrices): string {
  const lastDay = version.valid_to ? addUtcDays(version.valid_to, -1) : null;

  if (kind === 'current') {
    return lastDay ? `until ${formatDay(lastDay)}` : 'open-ended';
  }

  if (!lastDay) {
    return `from ${formatDay(version.valid_from)}`;
  }

  const firstDay = formatDay(version.valid_from);
  const isSameYear = version.valid_from.getUTCFullYear() === lastDay.getUTCFullYear();

  return `${isSameYear ? firstDay.slice(0, -5) : firstDay} – ${formatDay(lastDay)}`;
}

const ROW_CLASS = 'flex min-h-[48px] items-center gap-3 rounded-xl px-3 py-2.5';
const LINK_CLASS = `${ROW_CLASS} transition-colors motion-reduce:transition-none active:bg-secondary/8 aria-[current=page]:bg-accent/10 [@media(hover:hover)_and_(pointer:fine)]:not-aria-[current=page]:hover:bg-secondary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-text`;

/** Props for {@link TariffPricesNavigation}. */
export interface TariffPricesNavigationProps {
  /** Current and upcoming prices in date order. */
  editable: readonly OpenedPrices[];
  opened: OpenedPrices;
  /** Whether a day is left on which new prices could start. */
  canAdd: boolean;
  /** Replaces the link for adding prices when none can be added. */
  cannotAddNote: string;
  getHref: (target: TariffEditTarget) => string;
  onActivate: (target: TariffEditTarget, isOpen: boolean, event: MouseEvent<HTMLAnchorElement>) => void;
}

/** Lists the prices of one tariff that can be edited, and the way to add more. */
export function TariffPricesNavigation({
  editable,
  opened,
  canAdd,
  cannotAddNote,
  getHref,
  onActivate,
}: TariffPricesNavigationProps): React.ReactElement {
  const isAdding = opened.kind === 'new';
  const isOpenVersion = ({ version }: OpenedPrices): boolean => !isAdding && version.id === opened.version.id;
  // The heading below already names a single version, unless new or meanwhile ended prices are open.
  const listed = editable.length === 1 && isOpenVersion(editable[0]) ? [] : editable;

  return (
    <nav aria-label="Prices" className="@container/prices -mx-3 mb-8">
      <ul className="divide-y divide-slab-border">
        {listed.map((prices) => {
          const { kind, version } = prices;
          const target: TariffEditTarget = kind === 'current' ? { kind: 'default' } : { kind: 'upcoming', versionId: version.id };
          const isOpen = isOpenVersion(prices);

          return (
            <li key={version.id}>
              <a
                href={getHref(target)}
                aria-current={isOpen ? 'page' : undefined}
                onClick={(event) => onActivate(target, isOpen, event)}
                className={`${LINK_CLASS} text-primary`}
              >
                <span className="flex min-w-0 flex-1 flex-wrap gap-x-2 @max-[28rem]/prices:flex-col">
                  <span className="font-semibold">{kind === 'current' ? 'Current' : 'Upcoming'}</span>{' '}
                  <span aria-hidden="true" className="@max-[28rem]/prices:hidden">·</span>
                  <span className={`tabular-nums @max-[28rem]/prices:text-sm ${isOpen ? '' : 'text-slab-secondary'}`}>
                    {describePeriod(prices)}
                  </span>
                </span>
                {isOpen && <Check className="h-5 w-5 shrink-0 text-accent-text" aria-hidden="true" />}
              </a>
            </li>
          );
        })}
        <li>
          {canAdd ? (
            <a
              href={getHref({ kind: 'new' })}
              aria-current={isAdding ? 'page' : undefined}
              onClick={(event) => onActivate({ kind: 'new' }, isAdding, event)}
              className={`${LINK_CLASS} font-semibold text-accent-text`}
            >
              <span className="min-w-0 flex-1">Add upcoming prices</span>
              {isAdding
                ? <Check className="h-5 w-5 shrink-0" aria-hidden="true" />
                : <Plus className="h-5 w-5 shrink-0" aria-hidden="true" />}
            </a>
          ) : (
            <p className={`${ROW_CLASS} text-sm text-slab-secondary`}>{cannotAddNote}</p>
          )}
        </li>
      </ul>
    </nav>
  );
}
