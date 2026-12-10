import React from 'react';
import { useQueries } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, CircleHelp, Droplets, Wrench } from 'lucide-react';
import type { AnomaliesDto, BatteryWarrantyRadar, IntegrityAlert, ServiceDueAlert } from '@workshopone/shared-types';
import { warrantyStatus } from './BatteryPage';
import { workshopRequest, WorkshopApiError } from '../api/workshopClient';

const money = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });
const link = (hash: string) => `/app/#/${hash.replace(/^#?\/?/, '')}`;

function Section({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  return <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900"><div className="mb-4 flex items-center justify-between"><h2 className="font-semibold">{title}</h2><span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${count ? 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200' : 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200'}`}>{count} alert{count === 1 ? '' : 's'}</span></div>{children}</section>;
}
function DeniedOrError({ error }: { error: Error }) {
  const denied = error instanceof WorkshopApiError && (error.status === 403 || error.status === 401);
  return <div className="flex items-start gap-2 rounded-lg bg-slate-50 p-3 text-sm text-slate-600 dark:bg-slate-800 dark:text-slate-300"><CircleHelp className="mt-0.5 h-4 w-4 shrink-0" />{denied ? 'This advisory requires the Attention report permission.' : error.message}</div>;
}

export const NeedsAttentionPage: React.FC = () => {
  const [service, anomalies, warranties, integrity] = useQueries({ queries: [
    { queryKey: ['attention', 'service-due'], queryFn: () => workshopRequest<ServiceDueAlert[]>('/api/reports/service-due'), staleTime: 60_000 },
    { queryKey: ['attention', 'anomalies'], queryFn: () => workshopRequest<AnomaliesDto>('/api/reports/anomalies'), staleTime: 60_000 },
    { queryKey: ['batteries', 'radar'], queryFn: () => workshopRequest<BatteryWarrantyRadar>('/api/batteries/warranty-radar'), staleTime: 60_000 },
    { queryKey: ['attention', 'integrity'], queryFn: () => workshopRequest<IntegrityAlert>('/api/reports/integrity'), staleTime: 60_000 },
  ] });
  const due = (service.data || []).filter((row) => row.due);
  const anomalyData = anomalies.data;
  const duplicateCount = anomalyData ? anomalyData.duplicate_mrn.duplicate_numbers.length + anomalyData.duplicate_mrn.likely_double_entries.length : 0;
  const total = (warranties.data?.expiring.length ?? 0) + due.length + (anomalyData?.unusual_consumption.length || 0) + duplicateCount + (anomalyData?.grn_price_spikes.length || 0) + (integrity.data?.count || 0);
  const anyLoading = service.isLoading || anomalies.isLoading || integrity.isLoading || warranties.isLoading;
  return <div className="space-y-7">
    <header><div className="flex items-center gap-3"><span className="rounded-xl bg-amber-100 p-3 text-amber-800 dark:bg-amber-950 dark:text-amber-200"><AlertCircle className="h-6 w-6" /></span><div><p className="text-sm font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">Read-only advisories</p><h1 className="text-3xl font-bold text-slate-950 dark:text-white">Needs Attention</h1></div></div><p className="mt-3 text-slate-500 dark:text-slate-400">These alerts flag records for review. They do not change stock, jobs, or costs.</p></header>
    {anyLoading && <p className="text-sm text-slate-500">Checking advisory data…</p>}
    <div className="grid gap-5 xl:grid-cols-2">
      <Section title="Battery warranties" count={warranties.data?.expiring.length ?? 0}>
        {warranties.isError ? <DeniedOrError error={warranties.error} /> : warranties.data?.expiring.length ? <ul className="space-y-2 text-sm">
          {warranties.data.expiring.map((battery) => <li key={battery.id}><a className="text-indigo-700 underline dark:text-indigo-300" href={link(`batteries/${battery.id}`)}>{battery.serial_no}</a> ? {warrantyStatus(battery.warranty_date)}</li>)}
        </ul> : <Empty />}
      </Section>
      <Section title="Service due / overdue" count={due.length}>{service.isError ? <DeniedOrError error={service.error} /> : due.length ? <ul className="space-y-3">{due.map((row) => <li key={row.asset_id} className="flex items-start justify-between gap-3 text-sm"><div><a className="font-semibold text-indigo-700 hover:underline dark:text-indigo-300" href={link(`assets/${row.asset_id}`)}>{row.asset_code}</a><p className="text-slate-500">{row.machine_label} · {row.running_hours} / {row.interval_hours} hours</p></div><span className="font-semibold text-amber-700 dark:text-amber-300">{row.overdue_by > 0 ? `${row.overdue_by}h overdue` : `${row.hours_remaining}h remaining`}{row.expected_cost != null ? ` · ${money.format(row.expected_cost)}` : ''}</span></li>)}</ul> : <Empty />}</Section>
      <Section title="Unusual lubricant consumption" count={anomalyData?.unusual_consumption.length || 0}>{anomalies.isError ? <DeniedOrError error={anomalies.error} /> : anomalyData?.unusual_consumption.length ? <ul className="space-y-3">{anomalyData.unusual_consumption.map((row, i) => <li key={`${row.asset_code}-${row.product_name}-${i}`} className="flex justify-between gap-4 text-sm"><div><a className="font-semibold text-indigo-700 hover:underline dark:text-indigo-300" href={link('oil')}>{row.asset_code}</a><p className="text-slate-500"><Droplets className="mr-1 inline h-3.5 w-3.5"/>{row.product_name} · recent {row.recent_rate} {row.unit}/day, baseline {row.baseline_rate}</p></div><strong className="text-red-700 dark:text-red-300">{row.ratio}×</strong></li>)}</ul> : <Empty />}</Section>
      <Section title="Duplicate MRNs / likely double-entry" count={duplicateCount}>{anomalies.isError ? <DeniedOrError error={anomalies.error} /> : duplicateCount ? <ul className="space-y-3">{anomalyData?.duplicate_mrn.duplicate_numbers.map((row) => <li key={row.mrn_no} className="flex justify-between text-sm"><a className="text-indigo-700 hover:underline dark:text-indigo-300" href={link('stores')}>MRN {row.mrn_no}</a><strong>×{row.c}</strong></li>)}{anomalyData?.duplicate_mrn.likely_double_entries.map((row, i) => <li key={`${row.mrn_nos}-${i}`} className="text-sm"><a className="text-indigo-700 hover:underline dark:text-indigo-300" href={link('stores')}>{row.asset_code || 'Unknown asset'} · {row.description} × {row.qty}</a><p className="text-slate-500">{row.req_date} · {row.mrn_nos}</p></li>)}</ul> : <Empty />}</Section>
      <Section title="GRN price spikes" count={anomalyData?.grn_price_spikes.length || 0}>{anomalies.isError ? <DeniedOrError error={anomalies.error} /> : anomalyData?.grn_price_spikes.length ? <ul className="space-y-3">{anomalyData.grn_price_spikes.map((row) => <li key={row.grn_id} className="flex justify-between gap-4 text-sm"><a className="text-indigo-700 hover:underline dark:text-indigo-300" href={link('stores')}>{row.item || `GRN ${row.grn_id}`}</a><span>{money.format(row.unit_price)} · {row.ratio}× baseline</span></li>)}</ul> : <Empty />}</Section>
      <Section title="Integrity checks" count={integrity.data?.count || 0}>{integrity.isError ? <DeniedOrError error={integrity.error} /> : integrity.data?.count ? <ul className="space-y-3">{integrity.data.issues.map((row, i) => <li key={`${row.type}-${i}`} className="flex gap-2 text-sm"><Wrench className="mt-0.5 h-4 w-4 shrink-0 text-red-600" /><div><span className="font-semibold">{row.type.replace(/_/g, ' ')}</span><p className="text-slate-500">{row.detail}</p><a className="text-indigo-700 hover:underline dark:text-indigo-300" href={link(row.type.includes('asset') || row.type.includes('job') ? 'jobs' : 'stores')}>Review related records →</a></div></li>)}</ul> : <Empty />}</Section>
    </div>
    {!anyLoading && total === 0 && <div className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-300"><CheckCircle2 className="h-5 w-5" />No advisory alerts found.</div>}
  </div>;
};
function Empty() { return <p className="text-sm text-slate-500">No alerts in this category.</p>; }
