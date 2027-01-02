import type { ChargingSession } from '../../../infra/db';

/**
 * Price per kWh in cents that a receipt was recorded with, or undefined when it
 * is unavailable. Zero is a recorded price. Older receipts only have the snapshot.
 */
export function getRecordedPricePerKwh(
  session: Pick<ChargingSession, 'applied_price_per_kwh' | 'price_snapshot'>,
): number | undefined {
  return session.applied_price_per_kwh ?? session.price_snapshot?.kWhPrice ?? undefined;
}
