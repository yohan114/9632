import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { workshopRequest } from '../../api/workshopClient';

export type ShellRole = 'admin' | 'store' | 'asst' | 'transport' | 'ops' | 'mech' | 'viewer';
export interface WorkshopMe {
  id: number;
  username: string;
  full_name?: string;
  roles: string[];
  permissions: string[];
  caps?: string[];
}
interface UnifiedAuthValue {
  me: WorkshopMe | null;
  loading: boolean;
  error: string | null;
  role: ShellRole;
  signOut: () => Promise<void>;
}
const Context = createContext<UnifiedAuthValue | null>(null);

function roleFor(me: WorkshopMe | null): ShellRole {
  if (!me) return 'viewer';
  if (me.roles.includes('admin')) return 'admin';
  const caps = me.caps || [];
  const roles = me.roles.map((role) => role.toLowerCase());
  if (caps.some((cap) => cap.startsWith('stores.') || cap.startsWith('oil.')) || roles.some((r) => r.includes('store'))) return 'store';
  if (roles.some((r) => r.includes('assistant') || r === 'asst')) return 'asst';
  if (roles.some((r) => r.includes('transport'))) return 'transport';
  if (roles.some((r) => r.includes('operation') || r.includes('manager'))) return 'ops';
  if (roles.some((r) => r.includes('mechanic') || r.includes('workshop'))) return 'mech';
  return 'viewer';
}

export const UnifiedAuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [me, setMe] = useState<WorkshopMe | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    workshopRequest<WorkshopMe>('/api/auth/me')
      .then((user) => { if (active) setMe(user); })
      .catch((reason: unknown) => {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : 'Could not load your WorkshopOne session');
      })
      .finally(() => { if (active) setLoading(false); });
    const clearSession = () => setMe(null);
    window.addEventListener('auth:revoked', clearSession);
    window.addEventListener('wo:logout', clearSession);
    return () => { active = false; window.removeEventListener('auth:revoked', clearSession); window.removeEventListener('wo:logout', clearSession); };
  }, []);
  const value = useMemo<UnifiedAuthValue>(() => ({
    me, loading, error, role: roleFor(me),
    async signOut() { try { await workshopRequest('/api/auth/logout', { method: 'POST' }); } finally { setMe(null); window.location.assign('/'); } },
  }), [me, loading, error]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
};
export function useUnifiedAuth(): UnifiedAuthValue {
  const value = useContext(Context);
  if (!value) throw new Error('useUnifiedAuth must be used inside UnifiedAuthProvider');
  return value;
}
