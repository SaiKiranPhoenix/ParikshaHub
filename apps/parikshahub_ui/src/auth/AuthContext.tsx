import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { Role } from '@parikshahub/contracts';
import { ParikshaApiClient, type TokenPairResponse } from '../api/client.js';

export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    role: Role;
    displayName: string;
  };
}

interface AuthContextValue {
  session: AuthSession | null;
  api: ParikshaApiClient;
  setSession: (tokens: TokenPairResponse | null) => void;
  logout: () => void;
}

const STORAGE_KEY = 'parikshahub_session_v1';

function readStoredSession(): AuthSession | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as AuthSession;
  } catch {
    return null;
  }
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSessionState] = useState<AuthSession | null>(() => readStoredSession());

  const setSession = useCallback((tokens: TokenPairResponse | null) => {
    if (!tokens) {
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem(STORAGE_KEY);
      }
      setSessionState(null);
      return;
    }
    const next: AuthSession = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: tokens.user
    };
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    }
    setSessionState(next);
  }, []);

  const logout = useCallback(() => {
    setSession(null);
  }, [setSession]);

  const api = useMemo(() => {
    return new ParikshaApiClient({
      getToken: () => session?.accessToken ?? null,
      onRefreshToken: async () => {
        if (!session?.refreshToken) return null;
        try {
          const anonClient = new ParikshaApiClient();
          const refreshed = await anonClient.refreshSession(session.refreshToken);
          setSession(refreshed);
          return refreshed.accessToken;
        } catch {
          setSession(null);
          return null;
        }
      }
    });
  }, [session, setSession]);

  const value = useMemo(
    () => ({ session, api, setSession, logout }),
    [session, api, setSession, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
