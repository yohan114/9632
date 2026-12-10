import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BarChart3, X } from 'lucide-react';
import {
  fetchMechanicsKpi,
  fetchMechanicsKpiDetail,
  updateDailyWorkOutsideCost,
} from '../api/admin';
import { useUnifiedAuth } from '../components/shell/UnifiedAuthContext';
import { notify } from '../utils/notify';

const money = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 0 });

export const MechanicsKpiPage: React.FC = () => {
  const { me, role } = useUnifiedAuth();
  const queryClient = useQueryClient();
  const [month, setMonth] = useState('');
  const [workshopId, setWorkshopId] = useState('');
  const [selectedMechanic, setSelectedMechanic] = useState<string | null>(null);
  const [outsideEdits, setOutsideEdits] = useState<Record<number, string>>({});

  const hasAccess =
    role === 'admin' ||
    role === 'ops' ||
    Boolean(me?.caps?.some((c) => c.startsWith('dailywork.') || c.startsWith('reports.') || c.startsWith('mechanics.')));

  const kpiQuery = useQuery({
    queryKey: ['mechanics-kpi', month, workshopId],
    queryFn: () => fetchMechanicsKpi({ month: month || undefined, workshopId: workshopId || undefined }),
    enabled: hasAccess,
  });

  const detailQuery = useQuery({
    queryKey: ['mechanics-kpi-detail', selectedMechanic, month, workshopId],
    queryFn: () =>
      fetchMechanicsKpiDetail({
        mechanic: selectedMechanic!,
        month: month || kpiQuery.data?.month || undefined,
        workshopId: workshopId || undefined,
      }),
    enabled: hasAccess && Boolean(selectedMechanic),
  });

  const updateOutsideMut = useMutation({
    mutationFn: ({ id, value }: { id: number; value: number }) => updateDailyWorkOutsideCost(id, value),
    onSuccess: () => {
      notify('Outside cost updated');
      void queryClient.invalidateQueries({ queryKey: ['mechanics-kpi'] });
      void queryClient.invalidateQueries({ queryKey: ['mechanics-kpi-detail'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  if (!hasAccess) {
    return (
      <div className="rounded-2xl border border-amber-200 bg-white p-8 text-center dark:border-amber-900 dark:bg-slate-900">
        <p className="font-semibold">Access Restricted</p>
        <p className="mt-1 text-sm text-slate-500">Mechanics KPI analytics require Daily Work or Manager access.</p>
      </div>
    );
  }

  const data = kpiQuery.data;
  const maxChartVal = Math.max(1, ...(data?.mechanics || []).map((m) => Math.max(m.outside_cost, m.internal_cost)));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold"><BarChart3 className="h-5 w-5 text-indigo-600" /> Mechanics KPI & Productivity</h2>
          <p className="text-xs text-slate-500">{data ? `Showing ${data.period_label}` : 'Internal wage cost vs outside market value'}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select value={month} onChange={(e) => setMonth(e.target.value)} className="rounded-xl border px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950">
            <option value="">Latest active month</option>
            {(data?.available_months || []).map((m) => (
              <option key={m.month} value={m.month}>{m.label}</option>
            ))}
          </select>
          <select value={workshopId} onChange={(e) => setWorkshopId(e.target.value)} className="rounded-xl border px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950">
            <option value="">All Workshops</option>
            {(data?.workshops || []).map((w) => (
              <option key={w.id} value={w.id}>{w.name}</option>
            ))}
          </select>
        </div>
      </div>

      {kpiQuery.isLoading && <p className="text-sm text-slate-500">Computing Mechanics KPI scorecard…</p>}
      {kpiQuery.error && <p role="alert" className="text-sm text-red-600">{kpiQuery.error.message}</p>}

      {data && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-6">
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Total Hours</div>
              <div className="mt-1 text-xl font-bold">{data.summary.total_hours} h</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Internal Cost</div>
              <div className="mt-1 text-xl font-bold">{money.format(data.summary.total_internal_cost)}</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Outside Value</div>
              <div className="mt-1 text-xl font-bold text-indigo-600">{money.format(data.summary.total_outside_cost)}</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Net Savings</div>
              <div className={`mt-1 text-xl font-bold ${data.summary.net_savings >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>{money.format(data.summary.net_savings)}</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">ROI Ratio</div>
              <div className="mt-1 text-xl font-bold">{data.summary.roi_ratio}×</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Priced Coverage</div>
              <div className="mt-1 text-xl font-bold">{data.summary.coverage_pct}%</div>
            </div>
          </div>

          <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h3 className="text-base font-semibold">Internal Wage Cost vs Outside Market Value</h3>
            <div className="space-y-3">
              {data.mechanics.slice(0, 12).map((m) => (
                <div key={m.mechanic} className="space-y-1 text-xs">
                  <div className="flex justify-between font-medium">
                    <span>{m.mechanic}</span>
                    <span>{money.format(m.outside_cost)} value / {money.format(m.internal_cost)} cost</span>
                  </div>
                  <div className="space-y-1">
                    <div className="h-2 rounded-full bg-slate-100 dark:bg-slate-800">
                      <div className="h-2 rounded-full bg-indigo-600" style={{ width: `${Math.round((m.outside_cost / maxChartVal) * 100)}%` }} />
                    </div>
                    <div className="h-2 rounded-full bg-slate-100 dark:bg-slate-800">
                      <div className="h-2 rounded-full bg-amber-500" style={{ width: `${Math.round((m.internal_cost / maxChartVal) * 100)}%` }} />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h3 className="mb-3 text-base font-semibold">Mechanic Scorecard</h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b text-xs uppercase text-slate-500 dark:border-slate-800">
                  <tr>
                    <th className="py-2 pr-3">Mechanic</th>
                    <th className="py-2 pr-3">Hours</th>
                    <th className="py-2 pr-3">Jobs</th>
                    <th className="py-2 pr-3">Internal Cost</th>
                    <th className="py-2 pr-3">Outside Value</th>
                    <th className="py-2 pr-3">Net Savings</th>
                    <th className="py-2 text-right">Drilldown</th>
                  </tr>
                </thead>
                <tbody className="divide-y dark:divide-slate-800">
                  {data.mechanics.map((m) => (
                    <tr key={m.mechanic}>
                      <td className="py-2 pr-3 font-medium">{m.mechanic}</td>
                      <td className="py-2 pr-3">{m.total_hours} h</td>
                      <td className="py-2 pr-3">{m.jobs_count}</td>
                      <td className="py-2 pr-3 font-mono text-xs">{money.format(m.internal_cost)}</td>
                      <td className="py-2 pr-3 font-mono text-xs">{money.format(m.outside_cost)}</td>
                      <td className={`py-2 pr-3 font-mono text-xs font-semibold ${m.net_savings >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>{money.format(m.net_savings)}</td>
                      <td className="py-2 text-right">
                        <button type="button" onClick={() => setSelectedMechanic(m.mechanic)} className="rounded-lg border px-2.5 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                          Lines ({m.entries_count})
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {selectedMechanic && (
        <section className="space-y-4 rounded-2xl border border-indigo-200 bg-white p-5 dark:border-indigo-900 dark:bg-slate-900">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-semibold">Work Lines — {selectedMechanic}</h3>
            <button type="button" onClick={() => setSelectedMechanic(null)} className="rounded-lg p-1 hover:bg-slate-100 dark:hover:bg-slate-800">
              <X className="h-4 w-4" />
            </button>
          </div>
          {detailQuery.isLoading && <p className="text-sm text-slate-500">Loading work lines…</p>}
          {detailQuery.data && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b uppercase text-slate-500 dark:border-slate-800">
                  <tr>
                    <th className="py-2 pr-3">Date</th>
                    <th className="py-2 pr-3">Job</th>
                    <th className="py-2 pr-3">Vehicle</th>
                    <th className="py-2 pr-3">Description</th>
                    <th className="py-2 pr-3">Hours</th>
                    <th className="py-2 pr-3">Outside Value (LKR)</th>
                  </tr>
                </thead>
                <tbody className="divide-y dark:divide-slate-800">
                  {detailQuery.data.lines.map((l) => {
                    const val = outsideEdits[l.id] ?? String(l.line_outside_cost);
                    return (
                      <tr key={l.id}>
                        <td className="py-2 pr-3 whitespace-nowrap">{l.work_date}</td>
                        <td className="py-2 pr-3"><a href={`#/jobs/${l.job_id}`} className="font-semibold text-indigo-700 underline dark:text-indigo-300">{l.job_no}</a></td>
                        <td className="py-2 pr-3">{l.vehicle}</td>
                        <td className="py-2 pr-3">{l.description}</td>
                        <td className="py-2 pr-3">{l.hours} h</td>
                        <td className="py-2 pr-3">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              value={val}
                              onChange={(e) => setOutsideEdits((p) => ({ ...p, [l.id]: e.target.value }))}
                              className="w-24 rounded border px-2 py-1 dark:border-slate-700 dark:bg-slate-950"
                            />
                            <button
                              type="button"
                              onClick={() => updateOutsideMut.mutate({ id: l.id, value: Number(val) || 0 })}
                              className="rounded border px-2 py-1 font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                            >
                              Save
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
};
