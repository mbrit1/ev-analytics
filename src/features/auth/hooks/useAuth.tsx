/* eslint-disable react-refresh/only-export-components */
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { User, Session, AuthError } from '@supabase/supabase-js';
import { supabase } from '../../../infra/supabase';
import { isMockMode } from '../../../infra/mocks';
import { MOCK_AUTH_CREDENTIALS, MOCK_AUTH_SESSION, MOCK_AUTH_USER } from '../../../infra/mocks/mockAuth';
import { clearLocalUserData } from '../../../infra/db';
import { disposeActiveSyncRuntime } from '../../offline-sync';
import { guardSignOut, uncertainSignOut, type SignOutOptions, type SignOutResult } from '../services/signOutGuard';

interface AuthContextType {
  /** The current Supabase user, or the local mock user when mock mode is active. */
  user: User | null;
  /** The current Supabase session, including tokens needed by Supabase clients. */
  session: Session | null;
  /** True while the initial Supabase session lookup is still unresolved. */
  loading: boolean;
  /** Aborted when this identity ends, even if a pending operation outlives its screen. */
  ownerSignal?: AbortSignal;
  /** Signs a user in via email/password; mock mode accepts any credentials. */
  signIn: (email: string, password: string) => Promise<{ error: AuthError | null }>;
  /** Checks for unsynced changes before signing out and clearing local data. */
  signOut: (options?: SignOutOptions) => Promise<SignOutResult>;
}

/** How long the SDK sign-out may block the app before the owner gets it back. */
const SDK_SIGN_OUT_TIMEOUT_MS = 10_000;

const AuthContext = createContext<AuthContextType | undefined>(undefined);

/**
 * Provides authenticated user and session state to the application.
 *
 * In mock mode, the provider seeds a deterministic local user/session so the
 * app can render authenticated flows without contacting Supabase. Otherwise it
 * hydrates the current Supabase session and keeps context in sync with future
 * auth events.
 */
export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(() => {
    // Mock mode represents a signed-in user from the first render, avoiding a
    // loading flash in local/offline development. The direct DEV checks here and
    // below let production builds drop the mock identity.
    if (import.meta.env.DEV && isMockMode()) {
      return MOCK_AUTH_USER;
    }
    return null;
  });

  const [session, setSession] = useState<Session | null>(() => {
    // Supabase's Session shape is preserved here so downstream code can rely on
    // the same fields in mock and live modes.
    if (import.meta.env.DEV && isMockMode()) {
      return MOCK_AUTH_SESSION;
    }
    return null;
  });

  const [loading, setLoading] = useState(!isMockMode());

  // Invalidate even a change away and back during one read, before React rerenders.
  const [owner, setOwner] = useState(() => ({ id: user?.id, controller: new AbortController() }));
  const identity = useRef(owner);
  const activeSignOut = useRef<{
    owner: typeof identity.current;
    promise: Promise<SignOutResult>;
    cancelled: () => boolean;
  } | null>(null);

  function observeIdentity(id: string | undefined) {
    if (identity.current.id === id) return;
    const previous = identity.current;
    identity.current = { id, controller: new AbortController() };
    previous.controller.abort();
    setOwner(identity.current);
  }

  const signIn = async (email: string, password: string): Promise<{ error: AuthError | null }> => {
    if (import.meta.env.DEV && isMockMode()) {
      // Setting the user starts sync work that relies on the client's identity.
      const { error } = await supabase.auth.setSession(MOCK_AUTH_CREDENTIALS);
      if (error) {
        return { error };
      }
      observeIdentity(MOCK_AUTH_USER.id);
      setSession(MOCK_AUTH_SESSION);
      setUser(MOCK_AUTH_USER);
      return { error: null };
    }

    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return { error };
  };

  const executeSignOut = async (): Promise<{ error: AuthError | null }> => {
    if (isMockMode()) {
      try {
        await disposeActiveSyncRuntime();
        await clearLocalUserData();
        // Last, so a failed cleanup leaves the mock user signed in everywhere.
        const { error } = await supabase.auth.signOut();
        if (error) {
          return { error };
        }
        observeIdentity(undefined);
        setSession(null);
        setUser(null);
        return { error: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to clear local user data during sign-out';
        return { error: { message } as AuthError };
      }
    }

    // Only an SDK success within the limit may reach disposal and cleanup. After a
    // timeout the owner may keep working and record receipts, so a late result from
    // this attempt must never remove local data (a late success may still end the session).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<{ error: AuthError }>((resolve) => {
      timer = setTimeout(
        () => resolve({ error: { message: 'Sign-out timed out' } as AuthError }),
        SDK_SIGN_OUT_TIMEOUT_MS,
      );
    });
    const { error } = await Promise.race([supabase.auth.signOut(), timedOut])
      .finally(() => clearTimeout(timer));
    if (error) {
      return { error };
    }

    try {
      await disposeActiveSyncRuntime();
      await clearLocalUserData();
      return { error: null };
    } catch (clearError) {
      const message = clearError instanceof Error
        ? clearError.message
        : 'Failed to clear local user data during sign-out';
      return { error: { message } as AuthError };
    }
  };

  const signOut = (options?: SignOutOptions): Promise<SignOutResult> => {
    const owner = identity.current;
    if (
      loading || typeof owner.id !== 'string' || !owner.id.trim()
      || user?.id !== owner.id || session?.user?.id !== owner.id
    ) {
      return Promise.resolve(uncertainSignOut());
    }

    const active = activeSignOut.current;
    if (active && active.owner !== owner) return Promise.resolve(uncertainSignOut());
    if (active && !active.cancelled()) return active.promise;

    // A dismissed check may still be reading Dexie. Queue the new explicit
    // request behind it without inheriting the cancelled check or its signal.
    const userId = owner.id;
    let executing = false;
    const run = () => guardSignOut(userId, () => identity.current === owner, () => {
      executing = true;
      return executeSignOut();
    }, options);
    const promise = (active ? active.promise.then(run) : run()).finally(() => {
      if (activeSignOut.current?.promise === promise) activeSignOut.current = null;
    });
    activeSignOut.current = { owner, promise, cancelled: () => !executing && !!options?.signal.aborted };
    return promise;
  };

  useEffect(() => {
    let hydrating = true;
    const mock = import.meta.env.DEV && isMockMode();

    function applySession(next: Session | null) {
      observeIdentity(next?.user?.id);
      // Mock UI state still changes only after its explicit sign-in/out completes.
      if (mock) return;
      setSession(next);
      setUser(next?.user ?? null);
      setLoading(false);
    }

    if (import.meta.env.DEV && mock) {
      observeIdentity(MOCK_AUTH_USER.id);
      void supabase.auth.setSession(MOCK_AUTH_CREDENTIALS);
    } else {
      // A late hydration result must not supersede a newer auth event.
      void supabase.auth.getSession()
        .then(({ data }) => { if (hydrating) applySession(data.session); })
        .catch(() => { if (hydrating) applySession(null); });
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, next) => {
      // Mock mode is already signed in when the client reports its empty storage.
      if (mock && event === 'INITIAL_SESSION') return;
      hydrating = false;
      applySession(next);
    });

    return () => {
      hydrating = false;
      observeIdentity(undefined);
      subscription.unsubscribe();
    };
  }, []);

  return (
    <AuthContext.Provider value={{ user, session, loading, ownerSignal: owner.controller.signal, signIn, signOut }}>
      {children}
    </AuthContext.Provider>
  );
};

/**
 * Reads authentication state from {@link AuthProvider}.
 *
 * @throws When used outside an AuthProvider tree.
 */
export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
