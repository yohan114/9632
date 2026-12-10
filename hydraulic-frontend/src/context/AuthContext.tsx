import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { UserRole, UserSession, AuthStatusResponse, LoginResponse } from '../types/auth';
import { apiRequest } from '../api/client';

interface AuthContextType {
  username: string | null;
  fullName: string | null;
  role: UserRole | null;
  permissions: string[];
  hasHydraulicAccess: boolean;
  embeddedInWorkshopOne: boolean;
  canManageUsers: boolean;
  isAuthenticated: boolean;
  isLoading: boolean;
  sessions: UserSession[];
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  revokeSession: (sessionId: string) => Promise<void>;
  revokeOthers: () => Promise<void>;
  hasPermission: (perm: string) => boolean;
  isAdmin: boolean;
  isManager: boolean;
  isCashier: boolean;
  canWrite: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [username, setUsername] = useState<string | null>(null);
  const [fullName, setFullName] = useState<string | null>(null);
  const [role, setRole] = useState<UserRole | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [hasHydraulicAccess, setHasHydraulicAccess] = useState<boolean>(true);
  const [embeddedInWorkshopOne, setEmbeddedInWorkshopOne] = useState<boolean>(true);
  const [canManageUsers, setCanManageUsers] = useState<boolean>(false);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [sessions, setSessions] = useState<UserSession[]>([]);

  const checkAuthStatus = useCallback(async () => {
    try {
      const res = await apiRequest<AuthStatusResponse>('/auth/status');
      if (res.authenticated && res.username) {
        setUsername(res.username);
        setFullName(res.fullName || res.username);
        setRole(res.role || 'viewer');
        setPermissions(Array.isArray(res.permissions) ? res.permissions : []);
        setHasHydraulicAccess(res.hasHydraulicAccess !== false);
        setEmbeddedInWorkshopOne(res.embeddedInWorkshopOne !== false);
        setCanManageUsers(Boolean(res.canManageUsers || res.role === 'admin'));
        setIsAuthenticated(true);
      } else {
        setUsername(null);
        setFullName(null);
        setRole(null);
        setPermissions([]);
        setHasHydraulicAccess(false);
        setIsAuthenticated(false);
      }
    } catch {
      setIsAuthenticated(false);
      setHasHydraulicAccess(false);
      setUsername(null);
      setFullName(null);
      setRole(null);
      setPermissions([]);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const data = await apiRequest<UserSession[]>('/auth/sessions');
      setSessions(Array.isArray(data) ? data : []);
    } catch {
      setSessions([]);
    }
  }, []);

  useEffect(() => {
    checkAuthStatus();
  }, [checkAuthStatus]);

  useEffect(() => {
    const handleRevoked = () => {
      setUsername(null);
      setFullName(null);
      setRole(null);
      setPermissions([]);
      setHasHydraulicAccess(false);
      setIsAuthenticated(false);
      setSessions([]);
    };
    window.addEventListener('auth:revoked', handleRevoked);
    window.addEventListener('wo:logout', handleRevoked);
    return () => {
      window.removeEventListener('auth:revoked', handleRevoked);
      window.removeEventListener('wo:logout', handleRevoked);
    };
  }, []);

  useEffect(() => {
    if (isAuthenticated && hasHydraulicAccess) {
      refreshSessions();
    }
  }, [isAuthenticated, hasHydraulicAccess, refreshSessions]);

  const login = async (user: string, pass: string) => {
    const res = await apiRequest<LoginResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: user, password: pass }),
    });
    setUsername(res.username);
    setRole(res.role);
    setIsAuthenticated(true);
    await checkAuthStatus();
  };

  const logout = async () => {
    try {
      await apiRequest('/auth/logout', { method: 'POST' });
    } catch (_) {}
    setUsername(null);
    setFullName(null);
    setRole(null);
    setPermissions([]);
    setIsAuthenticated(false);
    setSessions([]);
    if (typeof window !== 'undefined') {
      (window.top || window).location.href = '/';
    }
  };

  const revokeSession = async (sessionId: string) => {
    await apiRequest(`/auth/sessions/${sessionId}/revoke`, { method: 'POST' });
    await refreshSessions();
  };

  const revokeOthers = async () => {
    await apiRequest('/auth/sessions/revoke-others', { method: 'POST' });
    await refreshSessions();
  };

  const hasPermission = useCallback((perm: string) => {
    if (role === 'admin') return true;
    return permissions.includes(perm);
  }, [role, permissions]);

  const isAdmin = role === 'admin';
  const isManager = role === 'admin' || role === 'manager';
  const isCashier = role === 'cashier';
  const canWrite = isAdmin || permissions.some((p) =>
    p.endsWith('.create') || p.endsWith('.adjust') || p.endsWith('.manage') || p.endsWith('.finalize') || p.endsWith('.certify') || p.endsWith('.pay')
  ) || (permissions.length === 0 && role !== 'viewer' && role !== 'dgm' && role !== 'chairman');

  return (
    <AuthContext.Provider
      value={{
        username,
        fullName,
        role,
        permissions,
        hasHydraulicAccess,
        embeddedInWorkshopOne,
        canManageUsers,
        isAuthenticated,
        isLoading,
        sessions,
        login,
        logout,
        refreshSessions,
        revokeSession,
        revokeOthers,
        hasPermission,
        isAdmin,
        isManager,
        isCashier,
        canWrite,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const useOptionalAuth = (): AuthContextType | null => {
  return useContext(AuthContext) ?? null;
};
