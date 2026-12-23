import type { AuthError } from '@supabase/supabase-js';
import { db } from '../../../infra/db';
import { supabase } from '../../../infra/supabase';

/** Blocked attempts must also be errors for consumers that only check `error`. */
export type SignOutResult =
  | { error: AuthError | null; blocked?: never }
  | { error: { message: string }; blocked: 'pending' | 'uncertain' };

/** No owner, payload or underlying exception is safe to show for an uncertain check. */
export function uncertainSignOut(): SignOutResult {
  return {
    blocked: 'uncertain',
    error: { message: 'Unable to check your changes. Sign-out was stopped to protect your data.' },
  };
}

/** Recheck both the client session and the entire local queue before the first side effect. */
export async function guardSignOut(
  userId: string,
  isCurrent: () => boolean,
  execute: () => Promise<{ error: AuthError | null }>,
): Promise<SignOutResult> {
  try {
    for (let check = 0; check < 2; check++) {
      const { data: { session }, error } = await supabase.auth.getSession();
      if (error !== null || session?.user?.id !== userId || !isCurrent()) return uncertainSignOut();

      // A filtered or still-loading sync indicator cannot authorize local deletion.
      const rows = await db.sync_outbox.toArray();
      const expiry = session.expires_at;
      if (!isCurrent() || !Array.isArray(rows)) return uncertainSignOut();
      if (expiry !== undefined && (!Number.isFinite(expiry) || expiry * 1000 <= Date.now())) {
        return uncertainSignOut();
      }

      if (rows.length > 0) {
        if (rows.some((row) => row.payload?.user_id !== userId)) return uncertainSignOut();
        return {
          blocked: 'pending',
          error: { message: 'You have unsynced changes. Signing out could permanently delete them.' },
        };
      }
    }
  } catch {
    return uncertainSignOut();
  }

  // Keep SDK rejection and cleanup handling specific to the existing sign-out path.
  return execute();
}
