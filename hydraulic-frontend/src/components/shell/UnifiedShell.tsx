import React, { useEffect, useState } from 'react';
import { Activity, AlertTriangle, Boxes, BriefcaseBusiness, ClipboardList, Droplets, FileText, Fuel, Gauge, Home, Menu, Moon, Settings, ShieldCheck, Sun, Users, Wrench, X } from 'lucide-react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HomeDashboardPage } from '../../pages/HomeDashboardPage';
import { NeedsAttentionPage } from '../../pages/NeedsAttentionPage';
import { JobCardsPage } from '../../pages/JobCardsPage';
import { StoresPage } from '../../pages/StoresPage';
import { OilPage } from '../../pages/OilPage';
import { AssetRegistryPage } from '../../pages/AssetRegistryPage';
import { BatteryPage } from '../../pages/BatteryPage';
import { FuelPage } from '../../pages/FuelPage';
import { UnifiedAuthProvider, useUnifiedAuth, type ShellRole } from './UnifiedAuthContext';

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });
type Icon = React.ComponentType<{ className?: string }>;
interface NavigationItem { label: string; hash: string; icon: Icon; roles: ShellRole[] }
const roles: ShellRole[] = ['admin', 'store', 'asst', 'transport', 'ops', 'mech', 'viewer'];
const nav: NavigationItem[] = [
  { label: 'Home', hash: 'dashboard', icon: Home, roles },
  { label: 'Needs Attention', hash: 'attention', icon: AlertTriangle, roles: ['admin', 'ops', 'transport', 'asst', 'store', 'viewer'] },
  { label: 'Job Cards', hash: 'jobs', icon: Wrench, roles: ['admin', 'ops', 'transport', 'asst', 'mech', 'viewer'] },
  { label: 'Job Requests', hash: 'jobrequests', icon: ClipboardList, roles: ['admin', 'ops', 'transport', 'asst', 'mech'] },
  { label: 'Stores', hash: 'stores', icon: Boxes, roles: ['admin', 'store', 'asst', 'ops', 'viewer'] },
  { label: 'Oil & Lubricants', hash: 'oil', icon: Droplets, roles: ['admin', 'ops', 'store', 'mech', 'viewer'] },
  { label: 'Fuel', hash: 'fuel', icon: Fuel, roles: ['admin', 'transport', 'ops', 'store', 'viewer'] },
  { label: 'Assets', hash: 'assets', icon: Gauge, roles: ['admin', 'ops', 'transport', 'mech', 'viewer'] },
  { label: 'Batteries', hash: 'batteries', icon: Gauge, roles },
  { label: 'Reports', hash: 'reports', icon: Activity, roles: ['admin', 'ops', 'transport', 'viewer'] },
  { label: 'Hydraulic Shop', hash: 'hydraulic-dashboard', icon: BriefcaseBusiness, roles: ['admin', 'ops', 'store', 'viewer'] },
  { label: 'Invoices', hash: 'hydraulic-invoices', icon: FileText, roles: ['admin', 'ops', 'viewer'] },
  { label: 'Access Control', hash: 'access', icon: Users, roles: ['admin'] },
  { label: 'Settings', hash: 'settings', icon: Settings, roles: ['admin'] },
];

function routeFromHash(): string {
  const hash = window.location.hash.replace(/^#\/?/, '');
  const route = hash.split('?')[0];
  return route || 'dashboard';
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
  const [dark, setDark] = useState(() => localStorage.getItem('wo-theme') === 'dark');
  useEffect(() => { document.documentElement.classList.toggle('dark', dark); localStorage.setItem('wo-theme', dark ? 'dark' : 'light'); }, [dark]);
  useEffect(() => { setDrawerOpen(false); }, [route]);
  useEffect(() => {
    const isReactRoute = route === '' || route === 'dashboard' || route === 'attention' || route === 'jobs' || route === 'jobs/new' || /^jobs\/\d+$/.test(route) || route === 'stores' || route.startsWith('stores/') || route === 'oil' || route.startsWith('oil/') || route === 'fuel' || route.startsWith('fuel/') || /^assets(?:\/\d+)?$/.test(route) || /^batteries(?:\/(?:asset\/)?\d+)?$/.test(route);
    if (!isReactRoute && route) window.location.replace(`/app/#/${route}${window.location.hash.includes('?') ? window.location.hash.slice(window.location.hash.indexOf('?')) : ''}`);
  }, [route]);
  useEffect(() => { const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDrawerOpen(false); }; window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey); }, []);
  if (loading) return <div className="grid min-h-screen place-items-center text-slate-500">Loading your WorkshopOne session…</div>;
  if (!me) return <main className="grid min-h-screen place-items-center bg-slate-100 p-5 dark:bg-slate-950"><section className="max-w-md rounded-2xl bg-white p-8 text-center shadow dark:bg-slate-900"><ShieldCheck className="mx-auto h-10 w-10 text-indigo-600"/><h1 className="mt-4 text-xl font-bold">WorkshopOne sign-in required</h1><p className="mt-2 text-sm text-slate-500">{error || 'Your shared session could not be read.'}</p><a className="mt-5 inline-block rounded-lg bg-indigo-600 px-4 py-2 text-white" href="/">Go to sign in</a></section></main>;
  const items = nav.filter((item) => item.hash === 'fuel' ? role === 'admin' || me.caps?.some((cap) => cap.startsWith('fuel.')) : ['assets', 'batteries'].includes(item.hash) ? role === 'admin' || me.caps?.some((cap) => cap.startsWith(`${item.hash}.`)) : item.roles.includes(role));
  const activeLabel = nav.find((item) => route === item.hash || route.startsWith(`${item.hash}/`))?.label || 'WorkshopOne';
  const content = route === 'attention' ? <NeedsAttentionPage /> : route === 'jobs' || route === 'jobs/new' || /^jobs\/\d+$/.test(route) ? <JobCardsPage route={route} /> : route === 'stores' || route.startsWith('stores/') ? <StoresPage key={route} issueId={Number(/^stores\/issues\/(\d+)$/.exec(route)?.[1]) || undefined} /> : route === 'oil' || route.startsWith('oil/') ? <OilPage key={route} ledgerId={Number(/^oil\/ledger\/(\d+)$/.exec(route)?.[1]) || undefined} /> : route === 'fuel' || route.startsWith('fuel/') ? <FuelPage route={route} /> : /^assets(?:\/\d+)?$/.test(route) ? <AssetRegistryPage route={route} /> : /^batteries(?:\/(?:asset\/)?\d+)?$/.test(route) ? <BatteryPage route={route} /> : <HomeDashboardPage />;
  return <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
    {drawerOpen && <button aria-label="Close navigation" className="fixed inset-0 z-30 bg-slate-950/50 lg:hidden" onClick={() => setDrawerOpen(false)} />}
    <aside className={`fixed inset-y-0 left-0 z-40 flex w-72 flex-col border-r border-slate-200 bg-white transition-transform dark:border-slate-800 dark:bg-slate-900 lg:translate-x-0 ${drawerOpen ? 'translate-x-0' : '-translate-x-full'}`}>
      <div className="flex h-16 items-center justify-between border-b border-slate-200 px-5 dark:border-slate-800"><a href="/app/#/dashboard" className="font-bold tracking-tight">Workshop<span className="text-indigo-600">One</span></a><button className="rounded-lg p-2 lg:hidden" aria-label="Close drawer" onClick={() => setDrawerOpen(false)}><X className="h-5 w-5" /></button></div>
      <nav aria-label="Main navigation" className="flex-1 space-y-1 overflow-y-auto p-3">{items.map((item) => { const IconComponent = item.icon; const active = route === item.hash || route.startsWith(`${item.hash}/`); return <a key={item.hash} href={`/app/#/${item.hash}`} aria-current={active ? 'page' : undefined} className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium ${active ? 'bg-indigo-50 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'}`}><IconComponent className="h-4 w-4"/>{item.label}</a>; })}</nav>
      <div className="border-t border-slate-200 p-4 text-xs text-slate-500 dark:border-slate-800"><div className="truncate font-semibold text-slate-700 dark:text-slate-200">{me.full_name || me.username}</div><div className="mt-1 capitalize">{role} workspace</div></div>
    </aside>
    <div className="lg:pl-72"><header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-slate-200 bg-white/95 px-4 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95 sm:px-6"><button className="rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800 lg:hidden" aria-label="Open navigation" aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}><Menu className="h-5 w-5"/></button><div className="min-w-0 flex-1"><h1 className="truncate font-semibold">{activeLabel}</h1></div><button className="rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800" aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'} onClick={() => setDark((value) => !value)}>{dark ? <Sun className="h-5 w-5"/> : <Moon className="h-5 w-5"/>}</button><button className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800" onClick={() => void signOut()}>Sign out</button></header>
      <main className="mx-auto max-w-[1600px] p-4 sm:p-6 lg:p-8">{content}</main>
    </div>
  </div>;
};

export const UnifiedShell: React.FC = () => <QueryClientProvider client={queryClient}><UnifiedAuthProvider><ShellBody /></UnifiedAuthProvider></QueryClientProvider>;
