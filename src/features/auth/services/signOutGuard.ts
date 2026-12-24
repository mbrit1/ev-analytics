import type { AuthError } from '@supabase/supabase-js';
import { db } from '../../../infra/db';
import { supabase } from '../../../infra/supabase';
import { describePendingSync, type PendingSyncGuidance } from '../../offline-sync';

/** A read-only observation. Even an empty result cannot authorize a later sign-out. */
export type SignOutCheck =
  | { kind: 'empty' }
  | { kind: 'uncertain' }
  | { kind: 'pending'; guidance: PendingSyncGuidance };

/** Cancellation is effective until the first sign-out side effect. */
export interface SignOutOptions {
  signal: AbortSignal;
  onExecuting: () => void;
}

/** Blocked attempts remain errors for consumers that only check `error`. */
export type SignOutResult =
  | { error: AuthError | null; blocked?: never }
  | {
    error: { message: string };
    blocked: 'pending' | 'uncertain';
    checkAgain: () => Promise<SignOutCheck>;
    guidance?: PendingSyncGuidance;
  };

/** Never carry raw failures or another owner's details into the app shell. */
export function uncertainSignOut(
  checkAgain: () => Promise<SignOutCheck> = async () => ({ kind: 'uncertain' }),
): SignOutResult {
  return {
    blocked: 'uncertain',
    error: { message: 'Unable to check your changes. Sign-out was stopped to protect your data.' },
    checkAgain,
  };
}

/** Recheck both the client session and the entire local queue before the first side effect. */
export async function guardSignOut(
  userId: string,
  isCurrent: () => boolean,
  execute: () => Promise<{ error: AuthError | null }>,
  options?: SignOutOptions,
): Promise<SignOutResult> {
  const current = () => isCurrent() && !options?.signal.aborted;

  async function checkAgain(): Promise<SignOutCheck> {
    try {
      if (!current()) return { kind: 'uncertain' };
      const { data: { session }, error } = await supabase.auth.getSession();
      if (error !== null || session?.user?.id !== userId || !current()) return { kind: 'uncertain' };

      const rows = await db.sync_outbox.toArray();
      const expiry = session.expires_at;
      if (!current() || !Array.isArray(rows) || rows.some((row) => row.payload?.user_id !== userId)) {
        return { kind: 'uncertain' };
      }
      const guidance = rows.length ? await describePendingSync(rows) : null;
      if (!current() || (expiry !== undefined && (!Number.isFinite(expiry) || expiry * 1000 <= Date.now()))) {
        return { kind: 'uncertain' };
      }
      if (!rows.length) return { kind: 'empty' };
      return guidance ? { kind: 'pending', guidance } : { kind: 'uncertain' };
    } catch {
      return { kind: 'uncertain' };
    }
  }

  for (let check = 0; check < 2; check++) {
    const result = await checkAgain();
    if (!current() || result.kind === 'uncertain') return uncertainSignOut(checkAgain);
    if (result.kind === 'pending') {
      return {
        blocked: 'pending',
        error: { message: 'You have unsynced changes. Signing out could permanently delete them.' },
        guidance: result.guidance,
        checkAgain,
      };
    }
  }

  options?.onExecuting();
  return execute();
}
