import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatUtcDate } from '../model/logicalTariffs';
import { useUtcToday } from './useUtcToday';

/**
 * Test suite for the UTC calendar-day hook.
 *
 * Verifies date-derived tariff state refreshes without requiring a plan write.
 */
describe('useUtcToday', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('updates after UTC midnight', () => {
    // Arrange: Freeze time just before UTC midnight before mounting the hook.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T23:59:59.000Z'));

    // Act: Render the hook and advance past the next UTC day boundary.
    const { result } = renderHook(() => useUtcToday());
    expect(formatUtcDate(result.current)).toBe('2026-08-14');

    act(() => {
      vi.advanceTimersByTime(1_100);
    });

    // Assert: The hook rolls forward to the next UTC calendar day.
    expect(formatUtcDate(result.current)).toBe('2026-08-15');
  });

  it.each([
    ['visibilitychange', document],
    ['pageshow', window],
    ['focus', window],
  ] as const)('refreshes on %s after a suspended app misses midnight', (type, target) => {
    // Arrange: Mount before midnight, then move the clock without running timers.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T22:00:00.000Z'));
    const { result } = renderHook(() => useUtcToday());
    vi.setSystemTime(new Date('2026-08-15T06:00:00.000Z'));

    // Act: Resume the app.
    act(() => {
      target.dispatchEvent(new Event(type));
    });

    // Assert: The hook reflects the current UTC calendar day.
    expect(formatUtcDate(result.current)).toBe('2026-08-15');
  });

  it('schedules another rollover when the timer fires before midnight', () => {
    // Arrange: Mount shortly before midnight, then set the wall clock back.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T23:59:59.000Z'));
    const { result } = renderHook(() => useUtcToday());
    vi.setSystemTime(new Date('2026-08-14T23:59:57.000Z'));

    // Act: Let the now-early timer fire, then let the real midnight pass.
    act(() => {
      vi.advanceTimersByTime(1_100);
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });

    // Assert: The hook still rolls forward.
    expect(formatUtcDate(result.current)).toBe('2026-08-15');
  });
});
