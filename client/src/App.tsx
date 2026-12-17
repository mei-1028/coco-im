import { useCallback, useEffect, useState } from 'react';
import { AuthScreen } from './components/AuthScreen';
import { MainApp } from './components/MainApp';
import { ApiClient, ApiError } from './lib/api';
import type { AuthResult, UserMe } from './types';

const SESSION_KEY = 'coco.session';
const SERVER_KEY = 'coco.serverUrl';
const DEFAULT_SERVER = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() || 'http://127.0.0.1:28080';

interface Session {
  baseUrl: string;
  token: string;
  expiresAt: string;
  user: UserMe;
}

function readSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Session;
    if (!parsed.baseUrl || !parsed.token || !parsed.user?.id) return null;
    if (new Date(parsed.expiresAt).getTime() <= Date.now() + 5000) { sessionStorage.removeItem(SESSION_KEY); return null; }
    return parsed;
  } catch { return null; }
}

function readServerUrl(): string {
  try { return localStorage.getItem(SERVER_KEY) || DEFAULT_SERVER; } catch { return DEFAULT_SERVER; }
}

export default function App() {
  const [session, setSession] = useState<Session | null>(() => readSession());
  const [initialServerUrl, setInitialServerUrl] = useState(readServerUrl);
  const [restoring, setRestoring] = useState(() => session !== null);

  const clearSession = useCallback(() => {
    try { sessionStorage.removeItem(SESSION_KEY); } catch { /* storage unavailable */ }
    setSession(null);
  }, []);

  // Restoring from sessionStorage is never trusted blindly: verify with /me.
  useEffect(() => {
    if (!restoring || !session) { setRestoring(false); return; }
    let cancelled = false;
    new ApiClient(session.baseUrl, session.token).me()
      .then((user) => {
        if (cancelled) return;
        const next = { ...session, user };
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
        setSession(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // A network outage is not proof that the token is invalid; keep it for reconnect.
        if (err instanceof ApiError && err.status === 401) clearSession();
      })
      .finally(() => { if (!cancelled) setRestoring(false); });
    return () => { cancelled = true; };
    // Run only once for the session restored at startup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function authenticate(serverUrl: string, mode: 'login' | 'register', input: { username: string; display_name?: string; password: string }): Promise<AuthResult> {
    const api = new ApiClient(serverUrl);
    if (mode === 'register') {
      return api.register({ username: input.username, display_name: input.display_name ?? '', password: input.password });
    }
    return api.login({ username: input.username, password: input.password });
  }

  function onAuthenticated(serverUrl: string, result: AuthResult) {
    const next: Session = { baseUrl: serverUrl, token: result.token, expiresAt: result.expires_at, user: result.user };
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
      localStorage.setItem(SERVER_KEY, serverUrl);
    } catch { /* private mode can deny storage; in-memory session still works */ }
    setInitialServerUrl(serverUrl);
    setSession(next);
  }

  function updateUser(user: UserMe) {
    setSession((current) => {
      if (!current) return current;
      const next = { ...current, user };
      try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }

  if (restoring) {
    return <div className="boot-screen" role="status"><span className="brand-mark">C</span><p>正在恢复会话…</p></div>;
  }
  if (!session) {
    return <AuthScreen initialServerUrl={initialServerUrl} authenticate={authenticate} onAuthenticated={onAuthenticated} />;
  }
  return <MainApp session={session} onLogout={clearSession} onUserUpdated={updateUser} />;
}
