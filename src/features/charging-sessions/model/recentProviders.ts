import type { ChargingSession, Provider } from '../../../infra/db';

/** A plan-priced session, the only kind that can be repeated as a shortcut. */
export type PlanSession = Extract<ChargingSession, { session_mode: 'plan' }>;

const MAX_RECENT_PROVIDERS = 4;

/**
 * Picks the latest plan session of each selectable provider.
 * Sessions must be ordered newest first.
 */
export function getRecentProviders(
  sessions: readonly ChargingSession[],
  selectableProviders: readonly Provider[],
): Array<{ provider: Provider; session: PlanSession }> {
  const available = new Map(selectableProviders.map(provider => [provider.id, provider]));
  const recent: Array<{ provider: Provider; session: PlanSession }> = [];
  for (const session of sessions) {
    if (session.session_mode !== 'plan') continue;
    const provider = available.get(session.provider_id);
    if (!provider) continue;

    recent.push({ provider, session });
    if (recent.length === MAX_RECENT_PROVIDERS) break;
    available.delete(provider.id);
  }
  return recent;
}
