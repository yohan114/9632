import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, BatteryWarning, Boxes, ClipboardList, Gauge, Wrench } from 'lucide-react';
import type { HomeDashboardDto } from '@workshopone/shared-types';
import { workshopRequest } from '../api/workshopClient';

const lkr = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });
const legacy = (hash: string) => `/app/#/${hash.replace(/^#?\/?/, '')}`;

function Card({ title, value, note, icon: Icon, href }: { title: string; value: string | number; note: string; icon: React.ComponentType<{ className?: string }>; href: string }) {
  return <a href={href} className="group rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition hover:-translate-y-0.5 hover:shadow-md dark:border-slate-700 dark:bg-slate-900">
    <div className="flex items-start justify-between"><div><p className="text-sm font-medium text-slate-500 dark:text-slate-400">{title}</p><p className="mt-2 text-3xl font-bold text-slate-950 dark:text-white">{value}</p></div><span className="rounded-xl bg-indigo-50 p-3 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300"><Icon className="h-5 w-5" /></span></div>
    <p className="mt-4 text-sm text-slate-500 dark:text-slate-400">{note}</p>
  </a>;
}

export const HomeDashboardPage: React.FC = () => {
  const query = useQuery({ queryKey: ['workshop-dashboard'], queryFn: () => workshopRequest<HomeDashboardDto>('/api/reports/dashboard'), staleTime: 30_000 });
  if (query.isLoading) return <div className="p-8 text-slate-500">Loading WorkshopOne overview…</div>;
  if (query.isError || !query.data) return <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-800">{query.error instanceof Error ? query.error.message : 'Dashboard unavailable'}</div>;
  const data = query.data;
  const openJobs = data.open_jobs_count ?? data.jobs_by_status.reduce((sum, row) => sum + (row.status === 'CLOSED' || row.status === 'REJECTED' ? 0 : row.count), 0);
  const awaiting = data.awaiting_price.reduce((sum, row) => sum + row.missing_count, 0);
  const statusLabels = data.jobs_by_status.map((row) => `${row.status.replace(/_/g, ' ')} ${row.count}`).join(' · ') || 'No job cards';
  const costTotal = data.month_cost_by_project.reduce((sum, project) => sum + Number(project.total || 0), 0);
  return <div className="space-y-8">
    <header><p className="text-sm font-semibold uppercase tracking-wide text-indigo-700 dark:text-indigo-300">WorkshopOne</p><h1 className="mt-1 text-3xl font-bold text-slate-950 dark:text-white">Home Dashboard</h1><p className="mt-2 text-slate-500 dark:text-slate-400">A read-only view of today’s work and items needing attention.</p></header>
    <section aria-label="Key indicators" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-6">
      <Card title="Open jobs" value={openJobs} note={statusLabels} icon={Wrench} href="/app#/jobs" />
      <Card title="Awaiting price" value={awaiting} note="Unpriced lines blocking job closure" icon={ClipboardList} href="/app#/jobs" />
      <Card title="Low-stock lubricants" value={data.low_stock_oil.length} note="At or below reorder level" icon={Boxes} href={legacy('oil')} />
      <Card title="Asset registry" value="Assets" note="Browse the fleet and open Asset 360" icon={Gauge} href="/app/#/assets" />
      <Card title="Battery warranty alerts" value={data.batteries_warranty.length} note="Warranty ending within 60 days" icon={BatteryWarning} href="/app/#/batteries" />
      <Card title="This month’s project cost" value={lkr.format(costTotal)} note={`${data.month_cost_by_project.length} projects`} icon={AlertTriangle} href={legacy('reports')} />
    </section>
    <section className="grid gap-6 xl:grid-cols-2">
      <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-700 dark:bg-slate-900"><div className="mb-4 flex items-center justify-between"><h2 className="text-lg font-semibold">Jobs by status</h2><a className="text-sm font-medium text-indigo-700 dark:text-indigo-300" href="/app#/jobs">Open jobs →</a></div>
        {data.jobs_by_status.length ? <ul className="divide-y divide-slate-100 dark:divide-slate-800">{data.jobs_by_status.map((row) => <li key={row.status} className="flex justify-between py-3 text-sm"><span>{row.status.replace(/_/g, ' ')}</span><strong>{row.count}</strong></li>)}</ul> : <p className="text-sm text-slate-500">No job status data available for your permissions.</p>}
      </div>
      <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-700 dark:bg-slate-900"><div className="mb-4 flex items-center justify-between"><h2 className="text-lg font-semibold">Cost by project · this month</h2><a className="text-sm font-medium text-indigo-700 dark:text-indigo-300" href={legacy('reports')}>Reports →</a></div>
        {data.month_cost_by_project.length ? <ul className="divide-y divide-slate-100 dark:divide-slate-800">{data.month_cost_by_project.map((project) => <li key={project.project} className="flex justify-between gap-4 py-3 text-sm"><span>{project.project}</span><strong>{lkr.format(project.total)}</strong></li>)}</ul> : <p className="text-sm text-slate-500">No project cost data available for your permissions.</p>}
      </div>
    </section>
  </div>;
};
