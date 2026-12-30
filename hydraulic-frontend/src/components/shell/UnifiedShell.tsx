import React, { useCallback, useEffect, useState } from 'react';
import { Activity, AlertTriangle, BarChart3, Boxes, BriefcaseBusiness, ChevronDown, Clock, Droplets, ExternalLink, FileText, Fuel, Gauge, Home, MapPin, Menu, Moon, Settings, ShieldCheck, Sun, Users, Wrench, X } from 'lucide-react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HomeDashboardPage } from '../../pages/HomeDashboardPage';
import { NeedsAttentionPage } from '../../pages/NeedsAttentionPage';
import { JobCardsPage } from '../../pages/JobCardsPage';
import { AssetRegistryPage } from '../../pages/AssetRegistryPage';
import { BatteryPage } from '../../pages/BatteryPage';
import { FuelPage } from '../../pages/FuelPage';
import { AttendancePage } from '../../pages/AttendancePage';
import { MechanicsKpiPage } from '../../pages/MechanicsKpiPage';
import { FieldPage } from '../../pages/FieldPage';
import { ReportsPage } from '../../pages/ReportsPage';
import { HydraulicWorkspace } from '../hydraulic/HydraulicWorkspace';
import { registerHostToast, type NotifyKind } from '../../utils/notify';
import { UnifiedAuthProvider, useUnifiedAuth, type ShellRole } from './UnifiedAuthContext';

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });
type Icon = React.ComponentType<{ className?: string }>;
interface NavigationItem { label: string; hash: string; externalHref?: string; icon: Icon; roles: ShellRole[] }
const roles: ShellRole[] = ['admin', 'store', 'asst', 'transport', 'ops', 'mech', 'viewer'];
const nav: NavigationItem[] = [
  { label: 'Home', hash: 'dashboard', icon: Home, roles },
  { label: 'Needs Attention', hash: 'attention', icon: AlertTriangle, roles: ['admin', 'ops', 'transport', 'asst', 'store', 'viewer'] },
  { label: 'Job Cards', hash: 'jobs', icon: Wrench, roles: ['admin', 'ops', 'transport', 'asst', 'mech', 'viewer'] },
  { label: 'Field Operations', hash: 'field', icon: MapPin, roles: ['admin', 'ops', 'transport', 'asst', 'mech', 'viewer'] },
  { label: 'Attendance', hash: 'attendance', icon: Clock, roles: ['admin', 'ops', 'mech', 'asst', 'viewer'] },
  { label: 'Mechanics KPIs', hash: 'mechanics-kpi', icon: BarChart3, roles: ['admin', 'ops', 'viewer'] },
  { label: 'Stores', hash: 'stores', externalHref: '/#/stores', icon: Boxes, roles: ['admin', 'store', 'asst', 'ops', 'viewer'] },
  { label: 'Oil & Lubricants', hash: 'oil', externalHref: '/#/oil', icon: Droplets, roles: ['admin', 'ops', 'store', 'mech', 'viewer'] },
  { label: 'Fuel', hash: 'fuel', icon: Fuel, roles: ['admin', 'transport', 'ops', 'store', 'viewer'] },
  { label: 'Assets', hash: 'assets', icon: Gauge, roles: ['admin', 'ops', 'transport', 'mech', 'viewer'] },
  { label: 'Batteries', hash: 'batteries', icon: Gauge, roles },
  { label: 'Reports', hash: 'reports', icon: Activity, roles: ['admin', 'ops', 'transport', 'viewer'] },
  { label: 'Hydraulic Shop', hash: 'hydraulic', icon: BriefcaseBusiness, roles: ['admin', 'ops', 'store', 'viewer'] },
  { label: 'Invoices', hash: 'hydraulic/invoices', icon: FileText, roles: ['admin', 'ops', 'viewer'] },
  { label: 'Access Control', hash: 'admin/users', externalHref: '/#/access?tab=people', icon: Users, roles: ['admin'] },
  { label: 'Settings', hash: 'admin/system', externalHref: '/#/access?tab=security', icon: Settings, roles: ['admin'] },
];

const CLASSIC_SCREENS: Array<{ label: string; hash: string }> = [
  { label: 'Job Requests', hash: 'jobrequests' },
  { label: 'Daily Work', hash: 'dailywork' },
  { label: 'Services', hash: 'services' },
  { label: 'Service Plan', hash: 'serviceplan' },
  { label: 'Operations', hash: 'operations' },
  { label: 'Tools', hash: 'tools' },
  { label: 'Filters', hash: 'filters' },
  { label: 'Projects', hash: 'projects' },
  { label: 'Purchasing', hash: 'purchasing' },
  { label: 'Tyre & Battery', hash: 'tyrebattery' },
  { label: 'Stock Take', hash: 'stocktake' },
];

interface ShellToast {
  id: number;
  message: string;
  kind: NotifyKind;
}

function isHydraulicInvoicesRoute(route: string): boolean {
  return route === 'hydraulic/invoices' || route.startsWith('hydraulic/invoices/') || route === 'hydraulic-invoices';
}

function isHydraulicRoute(route: string): boolean {
  return route === 'hydraulic' || route.startsWith('hydraulic/') || route.startsWith('hydraulic-');
}

function isAdminRoute(route: string): boolean {
  return route === 'admin' || route.startsWith('admin/') || route === 'access' || route === 'settings' || route === 'users';
}

function isReportsRoute(route: string): boolean {
  return route === 'reports' || route.startsWith('reports/') || route === 'teardown' || route === 'progress' || route === 'jobreview';
}

/**
 * Canonical WorkshopOne redirects for consolidated Stores, Oil, and Access Control routes.
 * Eliminates duplicate React replicas while preserving deep links and query parameters.
 */
export function canonicalRedirectFor(route: string, queryStr: string): string | null {
  const clean = route.replace(/^\/+|\/+$/g, '');
  if (clean === 'stores' || clean.startsWith('stores/')) {
    const issueMatch = /^stores\/issues\/(\d+)$/.exec(clean);
    if (issueMatch) return `/#/stores?tab=flow&sub=issues&id=${issueMatch[1]}`;
    return `/#/stores${queryStr}`;
  }
  if (clean === 'oil' || clean.startsWith('oil/')) {
    const ledgerMatch = /^oil\/ledger\/(\d+)$/.exec(clean);
    if (ledgerMatch) return `/#/oil?tab=ledger&id=${ledgerMatch[1]}`;
    const sp = new URLSearchParams(queryStr.replace(/^\?/, ''));
    if (sp.get('tab') === 'capacities') return '/#/lubecapacities';
    return `/#/oil${queryStr}`;
  }
  if (isAdminRoute(clean)) {
    if (clean === 'admin/roles') return '/#/access?tab=roles';
    if (clean === 'admin/approvals') return '/#/access?tab=governance&view=stand_ins';
    if (clean === 'admin/audit') return '/#/access?tab=auditlogs';
    if (clean === 'admin/security' || clean === 'admin/system' || clean === 'settings') return '/#/access?tab=security';
    if (clean === 'access') return `/#/access${queryStr}`;
    return '/#/access?tab=people';
  }
  return null;
}

function routeFromHash(): string {
  const hash = window.location.hash.replace(/^#\/?/, '');
  const route = hash.split('?')[0];
  return route || 'dashboard';
}
function queryFromHash(): string {
  const hash = window.location.hash || '';
  const idx = hash.indexOf('?');
  return idx >= 0 ? hash.slice(idx) : '';
}
function useHashRoute() {
  const [route, setRoute] = useState(routeFromHash);
  useEffect(() => { const onChange = () => setRoute(routeFromHash()); window.addEventListener('hashchange', onChange); return () => window.removeEventListener('hashchange', onChange); }, []);
  return route;
}

const ShellBody: React.FC = () => {
  const { me, loading, error, role, signOut } = useUnifiedAuth();
  const route = useHashRoute();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [classicOpen, setClassicOpen] = useState(false);
  const [dark, setDark] = useState(() => localStorage.getItem('wo-theme') === 'dark');
  const [toast, setToast] = useState<ShellToast | null>(null);
  const pushToast = useCallback((message: string, kind: NotifyKind = 'info') => {
    setToast({ id: Date.now(), message, kind });
  }, []);

  useEffect(() => {
    registerHostToast(pushToast);
    return () => registerHostToast(null);
  }, [pushToast]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast((curr) => (curr?.id === toast.id ? null : curr)), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => { document.documentElement.classList.toggle('dark', dark); localStorage.setItem('wo-theme', dark ? 'dark' : 'light'); }, [dark]);
  useEffect(() => { setDrawerOpen(false); }, [route]);

  const queryStr = queryFromHash();
  const canonicalTarget = canonicalRedirectFor(route, queryStr);

  useEffect(() => {
    if (canonicalTarget) {
      window.location.replace(canonicalTarget);
      return;
    }
    const isReactRoute = route === '' || route === 'dashboard' || route === 'attention' || route === 'jobs' || route === 'jobs/new' || /^jobs\/\d+$/.test(route) || route === 'fuel' || route.startsWith('fuel/') || /^assets(?:\/\d+)?$/.test(route) || /^batteries(?:\/(?:asset\/)?\d+)?$/.test(route) || route === 'attendance' || route === 'mechanics-kpi' || route === 'mechanicskpi' || route === 'field' || isReportsRoute(route) || isHydraulicRoute(route);
    if (!isReactRoute && route) window.location.replace(`/legacy/#/${route}${queryStr}`);
  }, [route, canonicalTarget, queryStr]);

  useEffect(() => { const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDrawerOpen(false); }; window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey); }, []);
  if (loading) return <div className="grid min-h-screen place-items-center text-slate-500">Loading your WorkshopOne session…</div>;
  if (!me) return <main className="grid min-h-screen place-items-center bg-slate-100 p-5 dark:bg-slate-950"><section className="max-w-md rounded-2xl bg-white p-8 text-center shadow dark:bg-slate-900"><ShieldCheck className="mx-auto h-10 w-10 text-indigo-600"/><h1 className="mt-4 text-xl font-bold">WorkshopOne sign-in required</h1><p className="mt-2 text-sm text-slate-500">{error || 'Your shared session could not be read.'}</p><a className="mt-5 inline-block rounded-lg bg-indigo-600 px-4 py-2 text-white" href="/">Go to sign in</a></section></main>;
  if (canonicalTarget) return <div className="grid min-h-screen place-items-center text-sm text-slate-500">Opening WorkshopOne…</div>;

  const items = nav.filter((item) => {
    if (item.hash === 'fuel') return role === 'admin' || Boolean(me.caps?.some((cap) => cap.startsWith('fuel.')));
    if (item.hash === 'assets' || item.hash === 'batteries') return role === 'admin' || Boolean(me.caps?.some((cap) => cap.startsWith(`${item.hash}.`)));
    if (item.hash === 'hydraulic' || item.hash.startsWith('hydraulic/')) {
      return role === 'admin' || Boolean(me.caps?.some((cap) => cap.startsWith('hydraulic.'))) || item.roles.includes(role);
    }
    if (item.hash === 'attendance') return role === 'admin' || Boolean(me.caps?.some((cap) => cap.startsWith('dailywork.') || cap.startsWith('attendance.'))) || item.roles.includes(role);
    if (item.hash === 'mechanics-kpi') return role === 'admin' || Boolean(me.caps?.some((cap) => cap.startsWith('dailywork.') || cap.startsWith('reports.') || cap.startsWith('mechanics.'))) || item.roles.includes(role);
    if (item.hash === 'field') return role === 'admin' || Boolean(me.caps?.some((cap) => cap.startsWith('field.') || cap.startsWith('jobs.'))) || item.roles.includes(role);
    if (item.hash === 'reports') return role === 'admin' || Boolean(me.caps?.some((cap) => cap.startsWith('reports.') || cap.startsWith('cost_teardown.'))) || item.roles.includes(role);
    if (item.hash === 'admin/users') return role === 'admin' || Boolean(me.caps?.some((cap) => cap === 'users.manage' || cap === 'access.manage' || cap === 'audit.logs.view'));
    if (item.hash === 'admin/system') return role === 'admin' || Boolean(me.caps?.some((cap) => cap === 'workshops.manage' || cap === 'system.status' || cap === 'access.manage'));
    return item.roles.includes(role);
  });
  const activeLabel = isHydraulicInvoicesRoute(route)
    ? 'Invoices'
    : isHydraulicRoute(route)
      ? 'Hydraulic Shop'
      : isReportsRoute(route)
        ? 'Reports'
        : route === 'mechanicskpi'
          ? 'Mechanics KPIs'
          : nav.find((item) => route === item.hash || route.startsWith(`${item.hash}/`))?.label || 'WorkshopOne';
  const content = route === 'attention'
    ? <NeedsAttentionPage />
    : route === 'jobs' || route === 'jobs/new' || /^jobs\/\d+$/.test(route)
      ? <JobCardsPage route={route} />
      : route === 'fuel' || route.startsWith('fuel/')
        ? <FuelPage route={route} />
        : /^assets(?:\/\d+)?$/.test(route)
          ? <AssetRegistryPage route={route} />
          : /^batteries(?:\/(?:asset\/)?\d+)?$/.test(route)
            ? <BatteryPage route={route} />
            : route === 'attendance'
              ? <AttendancePage />
              : route === 'mechanics-kpi' || route === 'mechanicskpi'
                ? <MechanicsKpiPage />
                : route === 'field'
                  ? <FieldPage />
                  : isReportsRoute(route)
                    ? <ReportsPage route={route} />
                    : isHydraulicRoute(route)
                      ? <HydraulicWorkspace route={route} onToast={pushToast} />
                      : <HomeDashboardPage />;
  return <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
    {drawerOpen && <button aria-label="Close navigation" className="fixed inset-0 z-30 bg-slate-950/50 lg:hidden" onClick={() => setDrawerOpen(false)} />}
    <aside className={`fixed inset-y-0 left-0 z-40 flex w-72 flex-col border-r border-slate-200 bg-white transition-transform dark:border-slate-800 dark:bg-slate-900 lg:translate-x-0 ${drawerOpen ? 'translate-x-0' : '-translate-x-full'}`}>
      <div className="flex h-16 items-center justify-between border-b border-slate-200 px-5 dark:border-slate-800"><a href="/app/#/dashboard" className="font-bold tracking-tight">Workshop<span className="text-indigo-600">One</span></a><button className="rounded-lg p-2 lg:hidden" aria-label="Close drawer" onClick={() => setDrawerOpen(false)}><X className="h-5 w-5" /></button></div>
      <nav aria-label="Main navigation" className="flex-1 space-y-1 overflow-y-auto p-3">{items.map((item) => {
        const IconComponent = item.icon;
        const active = !item.externalHref && (item.hash === 'hydraulic'
          ? isHydraulicRoute(route) && !isHydraulicInvoicesRoute(route)
          : item.hash === 'hydraulic/invoices'
            ? isHydraulicInvoicesRoute(route)
            : item.hash === 'reports'
              ? isReportsRoute(route)
              : item.hash === 'mechanics-kpi'
                ? route === 'mechanics-kpi' || route === 'mechanicskpi'
                : route === item.hash || route.startsWith(`${item.hash}/`));
        return <a key={item.hash} href={item.externalHref || `/app/#/${item.hash}`} aria-current={active ? 'page' : undefined} className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium ${active ? 'bg-indigo-50 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'}`}><IconComponent className="h-4 w-4"/>{item.label}</a>;
      })}
        <div className="pt-2">
          <button
            type="button"
            onClick={() => setClassicOpen((v) => !v)}
            className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs font-semibold uppercase tracking-wider text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <span>Classic Screens</span>
            <ChevronDown className={`h-4 w-4 transition-transform ${classicOpen ? 'rotate-180' : ''}`} />
          </button>
          {classicOpen && (
            <div className="mt-1 space-y-0.5 pl-2">
              {CLASSIC_SCREENS.map((screen) => (
                <a
                  key={screen.hash}
                  href={`/legacy/#/${screen.hash}`}
                  className="flex items-center justify-between rounded-lg px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <span>{screen.label}</span>
                  <ExternalLink className="h-3 w-3 opacity-60" />
                </a>
              ))}
            </div>
          )}
        </div>
      </nav>
      <div className="border-t border-slate-200 p-4 text-xs text-slate-500 dark:border-slate-800"><div className="truncate font-semibold text-slate-700 dark:text-slate-200">{me.full_name || me.username}</div><div className="mt-1 capitalize">{role} workspace</div></div>
    </aside>
    <div className="lg:pl-72"><header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-slate-200 bg-white/95 px-4 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95 sm:px-6"><button className="rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800 lg:hidden" aria-label="Open navigation" aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}><Menu className="h-5 w-5"/></button><div className="min-w-0 flex-1"><h1 className="truncate font-semibold">{activeLabel}</h1></div><button className="rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800" aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'} onClick={() => setDark((value) => !value)}>{dark ? <Sun className="h-5 w-5"/> : <Moon className="h-5 w-5"/>}</button><button className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800" onClick={() => void signOut()}>Sign out</button></header>
      <main className="mx-auto max-w-[1600px] p-4 sm:p-6 lg:p-8">{content}</main>
    </div>
    {toast && (
      <div
        role="status"
        className={`fixed bottom-4 right-4 z-50 flex max-w-md items-center gap-3 rounded-xl border px-4 py-3 text-sm font-medium shadow-lg print:hidden ${
          toast.kind === 'err'
            ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200'
            : toast.kind === 'warn'
              ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200'
              : 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200'
        }`}
      >
        <span className="flex-1">{toast.message}</span>
        <button type="button" aria-label="Dismiss notification" className="opacity-70 hover:opacity-100" onClick={() => setToast(null)}>
          <X className="h-4 w-4" />
        </button>
      </div>
    )}
  </div>;
};

export const UnifiedShell: React.FC = () => <QueryClientProvider client={queryClient}><UnifiedAuthProvider><ShellBody /></UnifiedAuthProvider></QueryClientProvider>;
