import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Printer,
  Wrench,
} from 'lucide-react';
import type { AssetOption } from '../api/jobCards';
import {
  assetTeardownPrintUrl,
  costByAssetXlsxUrl,
  costByProjectXlsxUrl,
  costBySourceXlsxUrl,
  dailyProgressPrintUrl,
  fetchAssetTeardown,
  fetchCostByAsset,
  fetchCostByProject,
  fetchCostBySource,
  fetchDailyProgress,
  fetchMonthlyCosts,
  fetchStockVariance,
  fetchStuckJobReview,
  jobCostSheetHtmlUrl,
  monthlyCostXlsxUrl,
  ongoingJobsXlsxUrl,
} from '../api/reports';
import { AssetPicker } from '../components/jobs/AssetPicker';
import { useUnifiedAuth } from '../components/shell/UnifiedAuthContext';

type ReportsTab = 'costs' | 'progress' | 'teardown' | 'review';

const money = new Intl.NumberFormat('en-LK', {
  style: 'currency',
  currency: 'LKR',
  maximumFractionDigits: 2,
});

const TABS: Array<{
  id: ReportsTab;
  label: string;
  hash: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'costs', label: 'Cost Roll-ups & Exports', hash: 'reports', icon: BarChart3 },
  { id: 'progress', label: 'Daily Progress', hash: 'reports/progress', icon: Activity },
  { id: 'teardown', label: 'Asset Cost Teardown', hash: 'reports/teardown', icon: Wrench },
  { id: 'review', label: 'Variance & Job Review', hash: 'reports/review', icon: AlertTriangle },
];

function parseReportsTab(route: string): ReportsTab {
  const clean = route.replace(/^\/+|\/+$/g, '');
  if (clean === 'reports/progress' || clean === 'progress') return 'progress';
  if (clean === 'reports/teardown' || clean === 'teardown') return 'teardown';
  if (clean === 'reports/review' || clean === 'jobreview') return 'review';
  return 'costs';
}

export const ReportsPage: React.FC<{ route: string }> = ({ route }) => {
  const { me, role } = useUnifiedAuth();
  const activeTab = parseReportsTab(route);

  const [selectedMonth, setSelectedMonth] = useState('');
  const [projectFilter, setProjectFilter] = useState('');
  const [assetFilter, setAssetFilter] = useState('');
  const [costSheetJobId, setCostSheetJobId] = useState('');
  const [progressDate, setProgressDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [selectedAsset, setSelectedAsset] = useState<AssetOption | null>(null);

  const caps = useMemo(() => new Set(me?.caps || []), [me]);
  const hasAccess =
    role === 'admin' ||
    role === 'ops' ||
    role === 'transport' ||
    role === 'viewer' ||
    caps.has('reports.view') ||
    caps.has('cost_teardown.view') ||
    caps.has('attention.view');

  const monthlyQuery = useQuery({
    queryKey: ['reports', 'monthly'],
    queryFn: fetchMonthlyCosts,
    enabled: hasAccess && activeTab === 'costs',
  });

  const projectQuery = useQuery({
    queryKey: ['reports', 'by-project'],
    queryFn: fetchCostByProject,
    enabled: hasAccess && activeTab === 'costs',
  });

  const assetQuery = useQuery({
    queryKey: ['reports', 'by-asset'],
    queryFn: fetchCostByAsset,
    enabled: hasAccess && activeTab === 'costs',
  });

  const sourceQuery = useQuery({
    queryKey: ['reports', 'by-source'],
    queryFn: fetchCostBySource,
    enabled: hasAccess && activeTab === 'costs',
  });

  const progressQuery = useQuery({
    queryKey: ['reports', 'daily-progress', progressDate],
    queryFn: () => fetchDailyProgress(progressDate),
    enabled: hasAccess && activeTab === 'progress',
  });

  const teardownQuery = useQuery({
    queryKey: ['reports', 'teardown', selectedAsset?.id],
    queryFn: () => fetchAssetTeardown(selectedAsset!.id),
    enabled: hasAccess && activeTab === 'teardown' && Boolean(selectedAsset?.id),
  });

  const varianceQuery = useQuery({
    queryKey: ['reports', 'variance'],
    queryFn: fetchStockVariance,
    enabled: hasAccess && activeTab === 'review',
  });

  const stuckQuery = useQuery({
    queryKey: ['reports', 'stuck'],
    queryFn: fetchStuckJobReview,
    enabled: hasAccess && activeTab === 'review',
  });

  const filteredProjects = useMemo(() => {
    const rows = projectQuery.data || [];
    const q = projectFilter.trim().toLowerCase();
    return q
      ? rows.filter((r) => (r.project_name || r.project || '').toLowerCase().includes(q))
      : rows;
  }, [projectQuery.data, projectFilter]);

  const filteredAssets = useMemo(() => {
    const rows = assetQuery.data || [];
    const q = assetFilter.trim().toLowerCase();
    return q ? rows.filter((r) => (r.asset_code || '').toLowerCase().includes(q)) : rows;
  }, [assetQuery.data, assetFilter]);

  if (!hasAccess) {
    return (
      <div className="rounded-2xl border border-amber-200 bg-white p-8 text-center dark:border-amber-900 dark:bg-slate-900">
        <p className="font-semibold">Access Restricted</p>
        <p className="mt-1 text-sm text-slate-500">Your account does not hold view access for Reports & Analytics.</p>
      </div>
    );
  }

  const activeMonthRow =
    (selectedMonth && monthlyQuery.data?.months.find((m) => m.month === selectedMonth)) ||
    monthlyQuery.data?.this_month;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-2 dark:border-slate-800 dark:bg-slate-900">
        <nav aria-label="Reports sections" className="flex flex-1 items-center gap-1 overflow-x-auto">
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <a
                key={tab.id}
                href={`/app/#/${tab.hash}`}
                className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold transition ${
                  active
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span>{tab.label}</span>
              </a>
            );
          })}
        </nav>

        <a
          href="/app/#/hydraulic/labour-bills"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950 dark:text-indigo-200"
        >
          <FileText className="h-3.5 w-3.5" />
          <span>Hydraulic Labour Profit PDFs</span>
        </a>
      </div>

      {/* COST ROLL-UPS & EXPORTS */}
      {activeTab === 'costs' && (
        <div className="space-y-6">
          <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-base font-semibold">
                  <FileSpreadsheet className="h-4 w-4 text-emerald-600" /> Excel & Printable Exports
                </h2>
                <p className="text-xs text-slate-500">Download live `.xlsx` workbooks or launch printable job cost sheets.</p>
              </div>
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const id = Number(costSheetJobId);
                  if (Number.isFinite(id) && id > 0) {
                    window.open(jobCostSheetHtmlUrl(id), '_blank', 'noopener,noreferrer');
                  }
                }}
              >
                <input
                  type="number"
                  min={1}
                  value={costSheetJobId}
                  onChange={(e) => setCostSheetJobId(e.target.value)}
                  placeholder="Job ID…"
                  className="w-28 rounded-lg border px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950"
                />
                <button type="submit" className="inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                  <Printer className="h-3.5 w-3.5" /> Job Cost Sheet
                </button>
              </form>
            </div>

            <div className="flex flex-wrap gap-2">
              <a href={costByProjectXlsxUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                <Download className="h-3.5 w-3.5 text-emerald-600" /> By Project (.xlsx)
              </a>
              <a href={costByAssetXlsxUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                <Download className="h-3.5 w-3.5 text-emerald-600" /> By Asset (.xlsx)
              </a>
              <a href={costBySourceXlsxUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                <Download className="h-3.5 w-3.5 text-emerald-600" /> By Purchase Source (.xlsx)
              </a>
              <a href={ongoingJobsXlsxUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                <Download className="h-3.5 w-3.5 text-emerald-600" /> Ongoing Jobs (.xlsx)
              </a>
              <a href={monthlyCostXlsxUrl(activeMonthRow?.month || selectedMonth || undefined)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                <Download className="h-3.5 w-3.5 text-emerald-600" /> Monthly Cost (.xlsx)
              </a>
            </div>
          </section>

          {monthlyQuery.data && activeMonthRow && (
            <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-base font-semibold">Monthly Cost Summary ({activeMonthRow.month})</h3>
                <select
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(e.target.value)}
                  className="rounded-lg border px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950"
                >
                  <option value="">Current Month</option>
                  {monthlyQuery.data.months.map((m) => (
                    <option key={m.month} value={m.month}>{m.month}</option>
                  ))}
                </select>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-950">
                  <div className="text-xs text-slate-500">Total Cost</div>
                  <div className="mt-1 text-lg font-bold text-indigo-600">{money.format(activeMonthRow.total)}</div>
                </div>
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-950">
                  <div className="text-xs text-slate-500">Labour</div>
                  <div className="mt-1 text-lg font-bold">{money.format(activeMonthRow.labour)}</div>
                </div>
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-950">
                  <div className="text-xs text-slate-500">Head Office</div>
                  <div className="mt-1 text-lg font-bold">{money.format(activeMonthRow.head_office)}</div>
                </div>
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-950">
                  <div className="text-xs text-slate-500">Local Purchase</div>
                  <div className="mt-1 text-lg font-bold">{money.format(activeMonthRow.local_purchase)}</div>
                </div>
                <div className="rounded-xl bg-slate-50 p-3 dark:bg-slate-950">
                  <div className="text-xs text-slate-500">Oil & Lubricants</div>
                  <div className="mt-1 text-lg font-bold">{money.format(activeMonthRow.oil)}</div>
                </div>
              </div>
            </section>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-base font-semibold">Cost by Project</h3>
                <input
                  value={projectFilter}
                  onChange={(e) => setProjectFilter(e.target.value)}
                  placeholder="Filter project…"
                  className="rounded-lg border px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              {projectQuery.isLoading && <p className="text-xs text-slate-500">Loading project roll-ups…</p>}
              {projectQuery.error && <p role="alert" className="text-xs text-red-600">{projectQuery.error.message}</p>}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b uppercase text-slate-500 dark:border-slate-800">
                    <tr>
                      <th className="py-2 pr-3">Project</th>
                      <th className="py-2 pr-3 text-right">Labour</th>
                      <th className="py-2 pr-3 text-right">Material</th>
                      <th className="py-2 pr-3 text-right">Oil</th>
                      <th className="py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y dark:divide-slate-800">
                    {filteredProjects.map((r, idx) => (
                      <tr key={`${r.project_id ?? 'none'}-${idx}`}>
                        <td className="py-2 pr-3 font-medium">{r.project_name || r.project || '(unassigned)'}</td>
                        <td className="py-2 pr-3 text-right font-mono">{money.format(r.labour)}</td>
                        <td className="py-2 pr-3 text-right font-mono">{money.format(r.material)}</td>
                        <td className="py-2 pr-3 text-right font-mono">{money.format(r.oil)}</td>
                        <td className="py-2 text-right font-mono font-semibold">{money.format(r.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h3 className="text-base font-semibold">Cost by Purchase Source</h3>
              {sourceQuery.isLoading && <p className="text-xs text-slate-500">Loading purchase sources…</p>}
              {sourceQuery.error && <p role="alert" className="text-xs text-red-600">{sourceQuery.error.message}</p>}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b uppercase text-slate-500 dark:border-slate-800">
                    <tr>
                      <th className="py-2 pr-3">Source</th>
                      <th className="py-2 pr-3 text-right">GRN Lines</th>
                      <th className="py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y dark:divide-slate-800">
                    {(sourceQuery.data || []).map((s) => (
                      <tr key={s.purchase_source}>
                        <td className="py-2 pr-3 font-medium">{s.purchase_source}</td>
                        <td className="py-2 pr-3 text-right">{s.lines}</td>
                        <td className="py-2 text-right font-mono font-semibold">{money.format(s.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold">Cost by Asset ({filteredAssets.length})</h3>
              <input
                value={assetFilter}
                onChange={(e) => setAssetFilter(e.target.value)}
                placeholder="Filter asset code…"
                className="rounded-lg border px-2.5 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
              />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b uppercase text-slate-500 dark:border-slate-800">
                  <tr>
                    <th className="py-2 pr-3">Asset</th>
                    <th className="py-2 pr-3 text-right">Jobs</th>
                    <th className="py-2 pr-3 text-right">Labour</th>
                    <th className="py-2 pr-3 text-right">Material</th>
                    <th className="py-2 pr-3 text-right">Oil</th>
                    <th className="py-2 text-right">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y dark:divide-slate-800">
                  {filteredAssets.slice(0, 100).map((a, idx) => (
                    <tr key={`${a.asset_id ?? 'none'}-${idx}`}>
                      <td className="py-2 pr-3 font-medium">
                        {a.asset_id ? (
                          <a href={`#/assets/${a.asset_id}`} className="text-indigo-700 underline dark:text-indigo-300">
                            {a.asset_code || `Asset #${a.asset_id}`}
                          </a>
                        ) : (
                          'General / Unassigned'
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right">{a.job_count}</td>
                      <td className="py-2 pr-3 text-right font-mono">{money.format(a.labour)}</td>
                      <td className="py-2 pr-3 text-right font-mono">{money.format(a.material)}</td>
                      <td className="py-2 pr-3 text-right font-mono">{money.format(a.oil)}</td>
                      <td className="py-2 text-right font-mono font-semibold">{money.format(a.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* DAILY PROGRESS */}
      {activeTab === 'progress' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div>
              <h2 className="text-base font-semibold">Daily Workshop Progress</h2>
              <p className="text-xs text-slate-500">Labour, parts, oil, and job throughput for a single day.</p>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="date"
                value={progressDate}
                onChange={(e) => setProgressDate(e.target.value)}
                className="rounded-lg border px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950"
              />
              <a
                href={dailyProgressPrintUrl(progressDate)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
              >
                <Printer className="h-3.5 w-3.5" /> Print Sheet
              </a>
            </div>
          </div>

          {progressQuery.isLoading && <p className="text-sm text-slate-500">Loading daily progress…</p>}
          {progressQuery.error && <p role="alert" className="text-sm text-red-600">{progressQuery.error.message}</p>}

          {progressQuery.data && (
            <>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Active Jobs</div>
                  <div className="mt-1 text-2xl font-bold">{progressQuery.data.totals.jobs}</div>
                </div>
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Worked Hours</div>
                  <div className="mt-1 text-2xl font-bold">{progressQuery.data.totals.hours} h</div>
                </div>
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Labour</div>
                  <div className="mt-1 text-lg font-bold">{money.format(progressQuery.data.totals.labour)}</div>
                </div>
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Material + Oil</div>
                  <div className="mt-1 text-lg font-bold">
                    {money.format(progressQuery.data.totals.material + progressQuery.data.totals.oil)}
                  </div>
                </div>
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Day Grand Total</div>
                  <div className="mt-1 text-lg font-bold text-indigo-600">{money.format(progressQuery.data.totals.grand)}</div>
                </div>
              </div>

              <section className="rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b uppercase text-slate-500 dark:border-slate-800">
                      <tr>
                        <th className="py-2 pr-3">Job</th>
                        <th className="py-2 pr-3">Vehicle</th>
                        <th className="py-2 pr-3">Mechanics</th>
                        <th className="py-2 pr-3 text-right">Hours</th>
                        <th className="py-2 pr-3 text-right">Total</th>
                        <th className="py-2 text-right">Cost Sheet</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y dark:divide-slate-800">
                      {progressQuery.data.jobs.map((j) => (
                        <tr key={j.id}>
                          <td className="py-2 pr-3">
                            <a href={`#/jobs/${j.id}`} className="font-semibold text-indigo-700 underline dark:text-indigo-300">
                              {j.job_no}
                            </a>
                          </td>
                          <td className="py-2 pr-3">{j.asset_reg || j.asset_code || '—'}</td>
                          <td className="py-2 pr-3">{j.mechanics.join(', ') || '—'}</td>
                          <td className="py-2 pr-3 text-right">{j.hours} h</td>
                          <td className="py-2 pr-3 text-right font-mono">{money.format(j.labour + j.material + j.oil)}</td>
                          <td className="py-2 text-right">
                            <a href={jobCostSheetHtmlUrl(j.id)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-indigo-600 underline">
                              HTML <ExternalLink className="h-3 w-3" />
                            </a>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </>
          )}
        </div>
      )}

      {/* ASSET COST TEARDOWN */}
      {activeTab === 'teardown' && (
        <div className="space-y-6">
          <section className="rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="min-w-64 flex-1">
                <AssetPicker onSelect={(asset) => setSelectedAsset(asset)} />
              </div>
              {selectedAsset && (
                <a
                  href={assetTeardownPrintUrl(selectedAsset.id)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  <Printer className="h-3.5 w-3.5" /> Print Asset Teardown
                </a>
              )}
            </div>
          </section>

          {teardownQuery.isLoading && <p className="text-sm text-slate-500">Building asset teardown…</p>}
          {teardownQuery.error && <p role="alert" className="text-sm text-red-600">{teardownQuery.error.message}</p>}

          {teardownQuery.data && (
            <div className="space-y-6">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Lifetime Total</div>
                  <div className="mt-1 text-xl font-bold text-indigo-600">{money.format(teardownQuery.data.buckets.total)}</div>
                </div>
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Labour</div>
                  <div className="mt-1 text-lg font-bold">{money.format(teardownQuery.data.buckets.labour || 0)}</div>
                </div>
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Material</div>
                  <div className="mt-1 text-lg font-bold">{money.format(teardownQuery.data.buckets.material || 0)}</div>
                </div>
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Oil</div>
                  <div className="mt-1 text-lg font-bold">{money.format(teardownQuery.data.buckets.oil || 0)}</div>
                </div>
                <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                  <div className="text-xs text-slate-500">Hydraulic Hose</div>
                  <div className="mt-1 text-lg font-bold">{money.format(teardownQuery.data.buckets.hydraulic_hose || 0)}</div>
                </div>
              </div>

              <section className="rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
                <h3 className="mb-3 text-base font-semibold">Jobs ({teardownQuery.data.jobs.length})</h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b uppercase text-slate-500 dark:border-slate-800">
                      <tr>
                        <th className="py-2 pr-3">Job No</th>
                        <th className="py-2 pr-3">Status</th>
                        <th className="py-2 pr-3 text-right">Total</th>
                        <th className="py-2 text-right">Cost Sheet</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y dark:divide-slate-800">
                      {teardownQuery.data.jobs.map((j) => (
                        <tr key={j.id}>
                          <td className="py-2 pr-3">
                            <a href={`#/jobs/${j.id}`} className="font-semibold text-indigo-700 underline dark:text-indigo-300">{j.job_no}</a>
                          </td>
                          <td className="py-2 pr-3">{j.status}</td>
                          <td className="py-2 pr-3 text-right font-mono font-semibold">{money.format(j.total_cost)}</td>
                          <td className="py-2 text-right">
                            <a href={jobCostSheetHtmlUrl(j.id)} target="_blank" rel="noreferrer" className="text-indigo-600 underline">Open HTML</a>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}
        </div>
      )}

      {/* VARIANCE & JOB REVIEW */}
      {activeTab === 'review' && (
        <div className="grid gap-6 lg:grid-cols-2">
          <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-base font-semibold">Oil & Stock Count Variance Flags</h2>
            {varianceQuery.error && <p role="alert" className="text-xs text-amber-700">{varianceQuery.error.message}</p>}
            {varianceQuery.data && (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b uppercase text-slate-500 dark:border-slate-800">
                    <tr>
                      <th className="py-2 pr-3">Product</th>
                      <th className="py-2 pr-3">Period</th>
                      <th className="py-2 pr-3 text-right">Book</th>
                      <th className="py-2 pr-3 text-right">Counted</th>
                      <th className="py-2 text-right">Variance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y dark:divide-slate-800">
                    {varianceQuery.data.length === 0 ? (
                      <tr><td colSpan={5} className="py-4 text-center text-slate-500">No variance flags found.</td></tr>
                    ) : varianceQuery.data.map((v) => (
                      <tr key={v.id}>
                        <td className="py-2 pr-3 font-medium">{v.product}</td>
                        <td className="py-2 pr-3">{v.period}</td>
                        <td className="py-2 pr-3 text-right">{v.book_qty}</td>
                        <td className="py-2 pr-3 text-right">{v.counted_qty}</td>
                        <td className="py-2 text-right font-mono font-semibold text-red-600">{v.variance}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="text-base font-semibold">Stuck Job Review Summary</h2>
            {stuckQuery.error && <p role="alert" className="text-xs text-amber-700">{stuckQuery.error.message}</p>}
            {stuckQuery.data && (
              <div className="space-y-2">
                {stuckQuery.data.cards.length === 0 ? (
                  <p className="text-sm text-slate-500">No stuck job cards flagged.</p>
                ) : stuckQuery.data.cards.slice(0, 30).map((c) => (
                  <div key={c.id} className="flex items-center justify-between gap-2 rounded-xl border p-3 text-xs dark:border-slate-800">
                    <div className="min-w-0">
                      <a href={`#/jobs/${c.id}`} className="font-semibold text-indigo-700 underline dark:text-indigo-300">{c.job_no}</a>
                      <span className="ml-2 text-slate-500">{c.asset_code || ''}</span>
                      <p className="truncate text-slate-600 dark:text-slate-400">{c.description || c.reason || ''}</p>
                    </div>
                    <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                      {c.suggestion}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
