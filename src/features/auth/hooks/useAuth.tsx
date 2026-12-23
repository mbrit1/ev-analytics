/* eslint-disable react-refresh/only-export-components */
import React, { createContext, useContext, useEffect, useState } from 'react';
import type { User, Session, AuthError } from '@supabase/supabase-js';
import { supabase } from '../../../infra/supabase';
import { isMockMode } from '../../../infra/mocks';
import { MOCK_AUTH_CREDENTIALS, MOCK_AUTH_SESSION, MOCK_AUTH_USER } from '../../../infra/mocks/mockAuth';
import { clearLocalUserData } from '../../../infra/db';
import { disposeActiveSyncRuntime } from '../../offline-sync';

interface AuthContextType {
  /** The current Supabase user, or the local mock user when mock mode is active. */
  user: User | null;
  /** The current Supabase session, including tokens needed by Supabase clients. */
  session: Session | null;
  /** True while the initial Supabase session lookup is still unresolved. */
  loading: boolean;
  /** Signs a user in via email/password; mock mode accepts any credentials. */
  signIn: (email: string, password: string) => Promise<{ error: AuthError | null }>;
  /** Signs the current user out and clears their local data. */
  signOut: () => Promise<{ error: AuthError | null }>;
}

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

  const signIn = async (email: string, password: string): Promise<{ error: AuthError | null }> => {
    if (import.meta.env.DEV && isMockMode()) {
      // Setting the user starts sync work that relies on the client's identity.
      const { error } = await supabase.auth.setSession(MOCK_AUTH_CREDENTIALS);
      if (error) {
        return { error };
      }
      setSession(MOCK_AUTH_SESSION);
      setUser(MOCK_AUTH_USER);
      return { error: null };
    }

    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return { error };
  };

  const signOut = async (): Promise<{ error: AuthError | null }> => {
    if (isMockMode()) {
      try {
        await disposeActiveSyncRuntime();
        await clearLocalUserData();
        // Last, so a failed cleanup leaves the mock user signed in everywhere.
        const { error } = await supabase.auth.signOut();
        if (error) {
          return { error };
        }
        setSession(null);
        setUser(null);
        return { error: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to clear local user data during sign-out';
        return { error: { message } as AuthError };
      }
    }

    const { error } = await supabase.auth.signOut();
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

  useEffect(() => {
    if (import.meta.env.DEV && isMockMode()) {
      // Security-sensitive mock-mode flows use getUser(), so mirror the local
      // context identity into the shared client rather than only React state.
      void supabase.auth.setSession(MOCK_AUTH_CREDENTIALS);
      return;
    }

    // Hydrate persisted auth state before rendering protected application
    // content. Supabase may restore this from browser storage.
    supabase.auth.getSession()
      .then(({ data: { session: hydratedSession } }) => {
        setSession(hydratedSession);
        setUser(hydratedSession?.user ?? null);
      })
      .catch(() => {
        setSession(null);
        setUser(null);
      })
      .finally(() => {
        setLoading(false);
      });

    // Keep React context aligned with Supabase events such as sign-in, sign-out,
    // token refresh, and password recovery.
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setSession(session);
      setUser(session?.user ?? null);
      setLoading(false);
    });

    return () => subscription.unsubscribe();
  }, []);

  return (
    <AuthContext.Provider value={{ user, session, loading, signIn, signOut }}>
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
