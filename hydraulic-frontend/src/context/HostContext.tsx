import React, { createContext, useContext } from 'react';
import type { WorkshopMe } from '../components/shell/UnifiedAuthContext';
import { NotifyKind, notify as globalNotify } from '../utils/notify';

export interface HydraulicHostProps {
  section: string;
  query: string;
  me?: WorkshopMe | null;
  navigate: (hash: string) => void;
  onSectionChange: (section: string, query?: string, replace?: boolean) => void;
  toast: (msg: string, kind?: NotifyKind) => void;
  openMachineLinks?: () => void;
  openSessions?: () => void;
}

interface HostContextValue extends HydraulicHostProps {
  getQueryParam: (key: string) => string | null;
  setQueryParam: (key: string, value: string | null) => void;
  notify: (msg: string, kind?: NotifyKind) => void;
}

const defaultHost: HydraulicHostProps = {
  section: 'dashboard',
  query: '',
  me: null,
  navigate: (hash: string) => {
    if (typeof window !== 'undefined') {
      window.location.hash = hash.startsWith('#') ? hash : `#/${hash.replace(/^\/+/, '')}`;
    }
  },
  onSectionChange: (section: string, query?: string) => {
    if (typeof window !== 'undefined') {
      const routeMap: Record<string, string> = {
        dashboard: 'hydraulic-dashboard',
        invoices: 'hydraulic-invoices',
        jobs: 'hydraulic-jobs',
        inventory: 'hydraulic-inventory',
        'job-profit': 'hydraulic-profit',
        'labour-bills': 'hydraulic-labour-bills',
        procurement: 'hydraulic-procurement',
        ledger: 'hydraulic-ledger',
        users: 'access',
      };
      const target = routeMap[section] || 'hydraulic-dashboard';
      window.location.hash = `#/${target}${query ? `?${query}` : ''}`;
    }
  },
  toast: (msg: string, kind?: NotifyKind) => globalNotify(msg, kind),
};

const HostContext = createContext<HostContextValue>({
  ...defaultHost,
  getQueryParam: () => null,
  setQueryParam: () => {},
  notify: globalNotify,
});

export const HostProvider: React.FC<{
  host: HydraulicHostProps;
  children: React.ReactNode;
}> = ({ host, children }) => {
  const getQueryParam = (key: string): string | null => {
    if (host.query) {
      const sp = new URLSearchParams(host.query);
      if (sp.has(key)) return sp.get(key);
    }
    if (typeof window !== 'undefined') {
      const hash = window.location.hash || '';
      const qi = hash.indexOf('?');
      if (qi >= 0) {
        const sp = new URLSearchParams(hash.slice(qi + 1));
        if (sp.has(key)) return sp.get(key);
      }
      const spSearch = new URLSearchParams(window.location.search);
      if (spSearch.has(key)) return spSearch.get(key);
    }
    return null;
  };

  const setQueryParam = (key: string, value: string | null): void => {
    if (typeof window === 'undefined') return;
    const rawHash = window.location.hash || '#/hydraulic-dashboard';
    const qi = rawHash.indexOf('?');
    const baseHash = qi >= 0 ? rawHash.slice(0, qi) : rawHash;
    const sp = new URLSearchParams(qi >= 0 ? rawHash.slice(qi + 1) : '');
    if (value === null || value === '') {
      sp.delete(key);
    } else {
      sp.set(key, value);
    }
    const qs = sp.toString();
    const nextHash = qs ? `${baseHash}?${qs}` : baseHash;
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash);
    }
  };

  const value: HostContextValue = {
    ...defaultHost,
    ...host,
    getQueryParam,
    setQueryParam,
    notify: (msg: string, kind?: NotifyKind) => {
      if (host.toast) host.toast(msg, kind);
      else globalNotify(msg, kind);
    },
  };

  return <HostContext.Provider value={value}>{children}</HostContext.Provider>;
};

export const useHost = (): HostContextValue => useContext(HostContext);
