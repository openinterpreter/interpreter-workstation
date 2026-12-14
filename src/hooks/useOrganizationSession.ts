import { useEffect, useState } from 'react';
import { boundedAuditText } from '../components/settings/EnterpriseAdminDashboard';

export type Access = { name: string; displayName: string; role: 'admin' | 'member'; expiresAt: number;
  workspaces: { name: string; actions: string[] }[] };
type Session = { organizationId: string; accountDomain: string; access: Access | null };

async function currentSession(signal: AbortSignal): Promise<Session> {
  const response = await fetch('/api/enterprise/session', {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { 'X-Interpreter-CSRF': '1' }, signal,
  });
  const session: Session = JSON.parse(await boundedAuditText(response, 65536));
  const access = session.access;
  if (typeof session.organizationId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(session.organizationId) ||
      typeof session.accountDomain !== 'string' || !session.accountDomain ||
      (access !== null && (!access || !['admin', 'member'].includes(access.role) ||
        typeof access.name !== 'string' || typeof access.displayName !== 'string' ||
        !Number.isSafeInteger(access.expiresAt) || access.expiresAt <= Date.now() ||
        !Array.isArray(access.workspaces) || access.workspaces.some(workspace =>
          typeof workspace.name !== 'string' || !Array.isArray(workspace.actions) ||
          workspace.actions.some(action => typeof action !== 'string'))))) throw new Error('Invalid session');
  return session;
}

/** Clear tenant state on hide and revalidate on return, including bfcache. */
export function useOrganizationSession() {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let controller: AbortController | undefined;
    let timer = 0;
    function hide() {
      controller?.abort();
      clearTimeout(timer);
      setSession(null);
    }
    function refresh() {
      hide();
      if (document.hidden) return;
      const current = new AbortController();
      controller = current;
      setError(false);
      timer = window.setTimeout(() => { current.abort(); setError(true); }, 15000);
      currentSession(current.signal).then(value => {
        if (current.signal.aborted) return;
        clearTimeout(timer);
        setSession(value);
        if (value.access) timer = window.setTimeout(refresh, Math.min(28800000, value.access.expiresAt - Date.now()));
      }).catch(() => { if (!current.signal.aborted) { clearTimeout(timer); setError(true); } });
    }
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('pagehide', hide);
    function restored(event: PageTransitionEvent) { if (event.persisted) refresh(); }
    window.addEventListener('pageshow', restored);
    return () => {
      hide();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restored);
    };
  }, []);
  return { session, error };
}
