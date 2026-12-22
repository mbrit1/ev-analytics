import { useEffect, useState } from 'react';

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate()
  ));
}

/**
 * Returns the current UTC calendar day, the date boundary for tariff versions.
 *
 * The midnight timer does not advance reliably while the app is suspended, so
 * the day is also re-read on resume.
 */
export function useUtcToday(): Date {
  const [today, setToday] = useState(() => startOfUtcDay(new Date()));

  useEffect(() => {
    const now = new Date();
    const nextMidnight = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1
    ));
    // Always set a new reference here so an early-firing timer is rescheduled.
    const timer = window.setTimeout(
      () => setToday(startOfUtcDay(new Date())),
      nextMidnight.getTime() - now.getTime() + 50
    );

    return () => window.clearTimeout(timer);
  }, [today]);

  useEffect(() => {
    const refresh = () => {
      const next = startOfUtcDay(new Date());
      // Keep the same reference within a day so memoized consumers stay stable.
      setToday((previous) => previous.getTime() === next.getTime() ? previous : next);
    };

    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);

    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  return today;
}
