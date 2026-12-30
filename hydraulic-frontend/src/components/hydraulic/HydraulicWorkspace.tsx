import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { HydraulicSection } from '@workshopone/shared-types';
import {
  ArrowLeft,
  BookOpen,
  ClipboardCheck,
  FileText,
  Laptop,
  LayoutDashboard,
  Loader2,
  Package,
  ShieldAlert,
  ShieldCheck,
  ShoppingCart,
  TrendingUp,
  Wrench,
} from 'lucide-react';
import { AuthProvider, useAuth } from '../../context/AuthContext';
import { HostProvider, type HydraulicHostProps, useHost } from '../../context/HostContext';
import { useUnifiedAuth } from '../shell/UnifiedAuthContext';
import { SessionsModal } from '../auth/SessionsModal';
import { DashboardPage } from '../../pages/DashboardPage';
import { JobsPage } from '../../pages/JobsPage';
import { InvoicesPage } from '../../pages/InvoicesPage';
import { InventoryPage } from '../../pages/InventoryPage';
import { ProcurementPage } from '../../pages/ProcurementPage';
import { LabourBillsPage } from '../../pages/LabourBillsPage';
import { JobProfitPage } from '../../pages/JobProfitPage';
import { LedgerPage } from '../../pages/LedgerPage';
import type { NotifyKind } from '../../utils/notify';

interface HydraulicRouteMatch {
  section: HydraulicSection;
  itemId?: number;
}

const SECTION_HASHES: Record<HydraulicSection, string> = {
  dashboard: 'hydraulic',
  jobs: 'hydraulic/jobs',
  warranty: 'hydraulic/warranty',
  invoices: 'hydraulic/invoices',
  inventory: 'hydraulic/inventory',
  procurement: 'hydraulic/procurement',
  'labour-bills': 'hydraulic/labour-bills',
  'job-profit': 'hydraulic/job-profit',
  ledger: 'hydraulic/ledger',
};

const SUB_TABS: Array<{
  section: HydraulicSection;
  label: string;
  hash: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { section: 'dashboard', label: 'Overview', hash: 'hydraulic', icon: LayoutDashboard },
  { section: 'jobs', label: 'Jobs', hash: 'hydraulic/jobs', icon: Wrench },
  { section: 'warranty', label: 'Warranty Repairs', hash: 'hydraulic/warranty', icon: ShieldCheck },
  { section: 'invoices', label: 'Invoices', hash: 'hydraulic/invoices', icon: FileText },
  { section: 'inventory', label: 'Inventory', hash: 'hydraulic/inventory', icon: Package },
  { section: 'procurement', label: 'Procurement', hash: 'hydraulic/procurement', icon: ShoppingCart },
  { section: 'labour-bills', label: 'Labour Bills', hash: 'hydraulic/labour-bills', icon: ClipboardCheck },
  { section: 'job-profit', label: 'Job Profit', hash: 'hydraulic/job-profit', icon: TrendingUp },
  { section: 'ledger', label: 'Ledger', hash: 'hydraulic/ledger', icon: BookOpen },
];

const SECTION_TITLES: Record<HydraulicSection, string> = {
  dashboard: 'Hydraulic Overview',
  jobs: 'Hydraulic Bench Jobs & Quotes',
  warranty: 'Hydraulic Warranty Repairs',
  invoices: 'Invoices & Customer Billing',
  inventory: 'Stock & Rate Card Management',
  procurement: 'Procurement & Purchase Orders',
  'labour-bills': 'Automated Labour Bills & Workflow',
  'job-profit': 'Job Profit Analysis',
  ledger: 'General Ledger & Financial Accounting',
};

function parseHydraulicRoute(route: string): HydraulicRouteMatch {
  const clean = route.replace(/^\/+|\/+$/g, '');
  if (!clean || clean === 'hydraulic' || clean === 'hydraulic/dashboard' || clean === 'hydraulic-dashboard') {
    return { section: 'dashboard' };
  }
  if (clean === 'hydraulic-jobs' || clean === 'hydraulic/jobs') {
    return { section: 'jobs' };
  }
  const jobMatch = /^hydraulic\/jobs\/(\d+)$/.exec(clean);
  if (jobMatch) {
    return { section: 'jobs', itemId: Number(jobMatch[1]) };
  }
  if (clean === 'hydraulic-warranty' || clean === 'hydraulic/warranty') {
    return { section: 'warranty' };
  }
  if (clean === 'hydraulic-invoices' || clean === 'hydraulic/invoices') {
    return { section: 'invoices' };
  }
  const invoiceMatch = /^hydraulic\/invoices\/(\d+)$/.exec(clean);
  if (invoiceMatch) {
    return { section: 'invoices', itemId: Number(invoiceMatch[1]) };
  }
  if (clean === 'hydraulic-inventory' || clean === 'hydraulic/inventory') {
    return { section: 'inventory' };
  }
  if (clean === 'hydraulic-procurement' || clean === 'hydraulic/procurement') {
    return { section: 'procurement' };
  }
  if (
    clean === 'hydraulic-labour-bills' ||
    clean === 'hydraulic/labour-bills' ||
    /^hydraulic\/labour-bills\/\d+$/.test(clean)
  ) {
    return { section: 'labour-bills' };
  }
  if (clean === 'hydraulic-profit' || clean === 'hydraulic/job-profit' || clean === 'hydraulic/profit') {
    return { section: 'job-profit' };
  }
  if (clean === 'hydraulic-ledger' || clean === 'hydraulic/ledger') {
    return { section: 'ledger' };
  }
  return { section: 'dashboard' };
}

function normalizeSectionKey(section: string): HydraulicSection | 'users' {
  if (section === 'users') return 'users';
  if (section === 'profit') return 'job-profit';
  if (section in SECTION_HASHES) return section as HydraulicSection;
  return 'dashboard';
}

function readHashQuery(): string {
  if (typeof window === 'undefined') return '';
  const hash = window.location.hash || '';
  const idx = hash.indexOf('?');
  return idx >= 0 ? hash.slice(idx + 1) : '';
}

const HydraulicWorkspaceBody: React.FC<{ match: HydraulicRouteMatch }> = ({ match }) => {
  const { hasHydraulicAccess, isLoading } = useAuth();
  const host = useHost();
  const [isSessionsOpen, setIsSessionsOpen] = useState(false);

  const navigateTo = useCallback(
    (section: string, replace = false, _notifyParent = true, extraQuery = '') => {
      if (section === 'users') {
        host.navigate('#/access');
        return;
      }
      const target = normalizeSectionKey(section);
      host.onSectionChange(target, extraQuery, replace);
      if (extraQuery) {
        window.dispatchEvent(new CustomEvent('wo:hydraulic:prefill', { detail: { section: target, query: extraQuery } }));
      }
    },
    [host]
  );

  useEffect(() => {
    const title = SECTION_TITLES[match.section] || 'Hydraulic Hose Shop';
    document.title = `${title} · WorkshopOne ERP`;
  }, [match.section]);

  useEffect(() => {
    if (host.query && host.query.includes('new=1')) {
      window.dispatchEvent(
        new CustomEvent('wo:hydraulic:prefill', {
          detail: { section: match.section, query: host.query },
        })
      );
    }
  }, [match.section, host.query]);

  if (isLoading) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-slate-600">
        <Loader2 className="mb-3 h-8 w-8 animate-spin text-indigo-600" />
        <p className="text-sm font-medium text-slate-500">Loading Hydraulic Hose Shop…</p>
      </div>
    );
  }

  if (!hasHydraulicAccess) {
    return (
      <div className="flex items-center justify-center p-4 py-12">
        <div className="w-full max-w-md rounded-2xl border border-amber-200 bg-white p-8 text-center shadow-sm dark:border-amber-900 dark:bg-slate-900">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-amber-50 text-amber-600 dark:bg-amber-950">
            <ShieldAlert className="h-6 w-6" />
          </div>
          <h2 className="mb-2 text-lg font-bold text-slate-900 dark:text-slate-100">Access Not Granted</h2>
          <p className="mb-6 text-sm text-slate-600 dark:text-slate-400">
            Your WorkshopOne account does not hold clearance for the <strong>Hydraulic Hose Shop</strong> section. Ask
            your Administrator to grant access in Access Control.
          </p>
          <button
            type="button"
            onClick={() => host.navigate('#/dashboard')}
            className="inline-flex items-center gap-2 rounded-xl bg-slate-800 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-900"
          >
            <ArrowLeft className="h-4 w-4" /> Return to Dashboard
          </button>
        </div>
      </div>
    );
  }

  const renderContent = () => {
    switch (match.section) {
      case 'dashboard':
        return <DashboardPage onNavigate={navigateTo} />;
      case 'jobs':
        return <JobsPage initialJobId={match.itemId} />;
      case 'warranty':
        return <InvoicesPage initialFilter="Warranty" />;
      case 'invoices':
        return <InvoicesPage initialFilter="All" initialInvoiceId={match.itemId} />;
      case 'inventory':
        return <InventoryPage />;
      case 'procurement':
        return <ProcurementPage />;
      case 'labour-bills':
        return <LabourBillsPage />;
      case 'job-profit':
        return <JobProfitPage />;
      case 'ledger':
        return <LedgerPage />;
      default:
        return <DashboardPage onNavigate={navigateTo} />;
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-3 py-2 shadow-xs dark:border-slate-800 dark:bg-slate-900 print:hidden">
        <nav aria-label="Hydraulic sections" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5">
          {SUB_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = match.section === tab.section;
            return (
              <a
                key={tab.section}
                href={`/app/#/${tab.hash}`}
                aria-current={active ? 'page' : undefined}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                  active
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </a>
            );
          })}
        </nav>

        <button
          type="button"
          onClick={() => setIsSessionsOpen(true)}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          <Laptop className="h-3.5 w-3.5" />
          <span>Active Devices</span>
        </button>
      </div>

      <div className="w-full">{renderContent()}</div>

      <SessionsModal isOpen={isSessionsOpen} onClose={() => setIsSessionsOpen(false)} />
    </div>
  );
};

export const HydraulicWorkspace: React.FC<{
  route: string;
  onToast: (msg: string, kind?: NotifyKind) => void;
}> = ({ route, onToast }) => {
  const { me } = useUnifiedAuth();
  const [query, setQuery] = useState<string>(readHashQuery);

  useEffect(() => {
    const syncQuery = () => setQuery(readHashQuery());
    syncQuery();
    window.addEventListener('hashchange', syncQuery);
    return () => window.removeEventListener('hashchange', syncQuery);
  }, [route]);

  const match = useMemo(() => parseHydraulicRoute(route), [route]);

  const host = useMemo<HydraulicHostProps>(
    () => ({
      section: match.section,
      query,
      me,
      navigate: (hash: string) => {
        const normalized = hash.startsWith('#') ? hash : `#/${hash.replace(/^\/+/, '')}`;
        if (normalized === '#/access' || normalized.startsWith('#/access?') || normalized.startsWith('#/stores') || normalized.startsWith('#/oil')) {
          window.location.assign(`/${normalized}`);
          return;
        }
        window.location.hash = normalized;
      },
      onSectionChange: (section: string, nextQuery?: string, replace = false) => {
        if (section === 'users') {
          window.location.assign('/#/access');
          return;
        }
        const key = normalizeSectionKey(section);
        const target = key === 'users' ? 'access' : SECTION_HASHES[key];
        const qs = nextQuery ? nextQuery.replace(/^\?/, '') : '';
        const nextHash = `#/${target}${qs ? `?${qs}` : ''}`;
        if (replace) {
          window.location.replace(`/app/${nextHash}`);
        } else {
          window.location.hash = nextHash;
        }
      },
      toast: onToast,
    }),
    [match.section, query, me, onToast]
  );

  return (
    <HostProvider host={host}>
      <AuthProvider>
        <HydraulicWorkspaceBody match={match} />
      </AuthProvider>
    </HostProvider>
  );
};
