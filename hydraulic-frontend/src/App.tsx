import React, { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UnifiedShell } from './components/shell/UnifiedShell';
import { AuthProvider, useAuth } from './context/AuthContext';
import { HostProvider, HydraulicHostProps, useHost } from './context/HostContext';
import { DashboardPage } from './pages/DashboardPage';
import { InvoicesPage } from './pages/InvoicesPage';
import { JobsPage } from './pages/JobsPage';
import { InventoryPage } from './pages/InventoryPage';
import { JobProfitPage } from './pages/JobProfitPage';
import { ProcurementPage } from './pages/ProcurementPage';
import { LedgerPage } from './pages/LedgerPage';
import { LabourBillsPage } from './pages/LabourBillsPage';
import { SessionsModal } from './components/auth/SessionsModal';
import { Loader2, Lock, ShieldAlert, ArrowLeft } from 'lucide-react';

const hydraulicQueryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });

const VALID_SECTIONS = [
  'dashboard',
  'invoices',
  'jobs',
  'inventory',
  'job-profit',
  'labour-bills',
  'procurement',
  'ledger',
];

const sectionTitles: Record<string, string> = {
  dashboard: 'Hydraulic Overview',
  invoices: 'Invoices & Customer Billing',
  jobs: 'Hydraulic Bench Jobs & Quotes',
  inventory: 'Stock & Rate Card Management',
  'job-profit': 'Job Profit Analysis',
  procurement: 'Procurement & Purchase Orders',
  ledger: 'General Ledger & Financial Accounting',
  'labour-bills': 'Automated Labour Bills & Workflow',
};

const MainLayout: React.FC = () => {
  const { isAuthenticated, hasHydraulicAccess, isLoading } = useAuth();
  const host = useHost();
  const [isSessionsOpen, setIsSessionsOpen] = useState(false);

  const normalizedSection = host.section === 'users'
    ? 'users'
    : (VALID_SECTIONS.includes(host.section) ? host.section : 'dashboard');

  const navigateTo = React.useCallback((section: string, replace = false, _notifyParent = true, extraQuery = '') => {
    if (section === 'users') {
      host.navigate('#/access');
      return;
    }
    const target = VALID_SECTIONS.includes(section) ? section : 'dashboard';
    host.onSectionChange(target, extraQuery, replace);
    if (extraQuery) {
      window.dispatchEvent(new CustomEvent('wo:hydraulic:prefill', { detail: { section: target, query: extraQuery } }));
    }
  }, [host]);

  useEffect(() => {
    if (normalizedSection === 'users') {
      host.navigate('#/access');
      return;
    }
    const title = sectionTitles[normalizedSection] || 'Hydraulic Hose Shop';
    document.title = `${title} · WorkshopOne ERP`;
  }, [normalizedSection, host]);

  // Dispatch prefill event whenever host passes a deep-link query (e.g. ?new=1&machineId=...&w1JobCardId=...)
  useEffect(() => {
    if (host.query && host.query.includes('new=1')) {
      window.dispatchEvent(new CustomEvent('wo:hydraulic:prefill', {
        detail: { section: normalizedSection, query: host.query },
      }));
    }
  }, [normalizedSection, host.query]);

  if (isLoading) {
    return (
      <div className="py-20 flex flex-col items-center justify-center text-slate-600">
        <Loader2 className="w-8 h-8 text-indigo-600 animate-spin mb-3" />
        <p className="text-sm text-slate-500 font-medium">Loading Hydraulic Hose Shop…</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="py-12 flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white rounded-2xl shadow-sm border border-slate-200 p-8 text-center">
          <div className="w-12 h-12 mx-auto mb-4 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
            <Lock className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-slate-900 mb-2">WorkshopOne Sign-In Required</h2>
          <p className="text-sm text-slate-600 mb-6">
            Hydraulic Hose Shop uses your unified WorkshopOne session. Please sign in to continue.
          </p>
          <a
            href="/"
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold rounded-xl transition"
          >
            <ArrowLeft className="w-4 h-4" /> Sign In
          </a>
        </div>
      </div>
    );
  }

  if (!hasHydraulicAccess) {
    return (
      <div className="py-12 flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white rounded-2xl shadow-sm border border-amber-200 p-8 text-center">
          <div className="w-12 h-12 mx-auto mb-4 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center">
            <ShieldAlert className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-slate-900 mb-2">Access Not Granted</h2>
          <p className="text-sm text-slate-600 mb-6">
            Your WorkshopOne account does not hold clearance for the <strong>Hydraulic Hose Shop</strong> section. Ask your Administrator to grant access in Access Control.
          </p>
          <button
            type="button"
            onClick={() => host.navigate('#/dashboard')}
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-slate-800 hover:bg-slate-900 text-white text-sm font-semibold rounded-xl transition"
          >
            <ArrowLeft className="w-4 h-4" /> Return to Dashboard
          </button>
        </div>
      </div>
    );
  }

  const renderContent = () => {
    switch (normalizedSection) {
      case 'dashboard':
        return <DashboardPage onNavigate={navigateTo} />;
      case 'invoices':
        return <InvoicesPage />;
      case 'jobs':
        return <JobsPage />;
      case 'inventory':
        return <InventoryPage />;
      case 'job-profit':
        return <JobProfitPage />;
      case 'labour-bills':
        return <LabourBillsPage />;
      case 'procurement':
        return <ProcurementPage />;
      case 'ledger':
        return <LedgerPage />;
      default:
        return <DashboardPage onNavigate={navigateTo} />;
    }
  };

  return (
    <div className="w-full">
      {renderContent()}
      <SessionsModal
        isOpen={isSessionsOpen}
        onClose={() => setIsSessionsOpen(false)}
      />
    </div>
  );
};

const fallbackHost: HydraulicHostProps = {
  section: 'dashboard',
  query: '',
  navigate: (hash: string) => { window.location.hash = hash; },
  onSectionChange: (section: string, query?: string) => {
    const map: Record<string, string> = {
      dashboard: 'hydraulic-dashboard',
      invoices: 'hydraulic-invoices',
      jobs: 'hydraulic-jobs',
      inventory: 'hydraulic-inventory',
      'job-profit': 'hydraulic-profit',
      'labour-bills': 'hydraulic-labour-bills',
      procurement: 'hydraulic-procurement',
      ledger: 'hydraulic-ledger',
    };
    window.location.hash = `#/${map[section] || 'hydraulic-dashboard'}${query ? `?${query}` : ''}`;
  },
  toast: () => {},
};

export const App: React.FC<{ host?: HydraulicHostProps }> = ({ host }) => {
  if (host?.section === 'unified') return <UnifiedShell />;
  return (
    <QueryClientProvider client={hydraulicQueryClient}>
      <HostProvider host={host || fallbackHost}>
        <AuthProvider>
          <MainLayout />
        </AuthProvider>
      </HostProvider>
    </QueryClientProvider>
  );
};

export default App;
