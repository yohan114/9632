import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, MapPin, Truck } from 'lucide-react';
import type { AssetOption } from '../api/jobCards';
import {
  fetchFieldBoard,
  fetchFieldPlaces,
  reportFieldBreakdown,
  stampFieldJob,
} from '../api/admin';
import { AssetPicker } from '../components/jobs/AssetPicker';
import { useUnifiedAuth } from '../components/shell/UnifiedAuthContext';
import { notify } from '../utils/notify';

export const FieldPage: React.FC = () => {
  const { me, role } = useUnifiedAuth();
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [selectedAsset, setSelectedAsset] = useState<AssetOption | null>(null);
  const [place, setPlace] = useState('');
  const [description, setDescription] = useState('');

  const hasAccess =
    role === 'admin' ||
    role === 'ops' ||
    role === 'transport' ||
    role === 'asst' ||
    role === 'mech' ||
    Boolean(me?.caps?.some((c) => c.startsWith('field.') || c.startsWith('jobs.')));

  const boardQuery = useQuery({
    queryKey: ['field', 'board'],
    queryFn: fetchFieldBoard,
    enabled: hasAccess,
  });

  const placesQuery = useQuery({
    queryKey: ['field', 'places'],
    queryFn: fetchFieldPlaces,
    enabled: hasAccess && showForm,
  });

  const breakdownMut = useMutation({
    mutationFn: () => {
      if (!selectedAsset) throw new Error('Select a vehicle or machine first.');
      return reportFieldBreakdown({
        asset_id: selectedAsset.id,
        place: place || undefined,
        description: description.trim(),
      });
    },
    onSuccess: (res) => {
      notify(`Breakdown reported — ${res.job.job_no}`);
      setSelectedAsset(null);
      setPlace('');
      setDescription('');
      setShowForm(false);
      void queryClient.invalidateQueries({ queryKey: ['field', 'board'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const stampMut = useMutation({
    mutationFn: ({ jobId, step }: { jobId: number; step: 'arrived' | 'working' }) => stampFieldJob(jobId, step),
    onSuccess: (_res, vars) => {
      notify(vars.step === 'arrived' ? 'Arrival recorded' : 'Machine marked working');
      void queryClient.invalidateQueries({ queryKey: ['field', 'board'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  if (!hasAccess) {
    return (
      <div className="rounded-2xl border border-amber-200 bg-white p-8 text-center dark:border-amber-900 dark:bg-slate-900">
        <p className="font-semibold">Access Restricted</p>
        <p className="mt-1 text-sm text-slate-500">Field operations require Field or Job Card access.</p>
      </div>
    );
  }

  const board = boardQuery.data;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold"><MapPin className="h-5 w-5 text-indigo-600" /> Field Breakdowns & Service Board</h2>
          <p className="text-xs text-slate-500">Active field deployments linked to canonical assets and job cards.</p>
        </div>
        <button
          type="button"
          onClick={() => setShowForm((v) => !v)}
          className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
        >
          {showForm ? 'Close Form' : 'Report Field Breakdown'}
        </button>
      </div>

      {showForm && (
        <form
          className="space-y-4 rounded-2xl border border-indigo-200 bg-white p-5 dark:border-indigo-900 dark:bg-slate-900"
          onSubmit={(e) => {
            e.preventDefault();
            breakdownMut.mutate();
          }}
        >
          <h3 className="text-base font-semibold">New Field Breakdown</h3>
          <AssetPicker onSelect={(asset) => setSelectedAsset(asset)} />
          {selectedAsset && (
            <div className="text-xs text-emerald-700 dark:text-emerald-300">
              Selected Asset: <strong>{selectedAsset.code}</strong> {selectedAsset.registration ? `(${selectedAsset.registration})` : ''}
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">Project / Site</label>
              <select required value={place} onChange={(e) => setPlace(e.target.value)} className="mt-1 w-full rounded-lg border px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950">
                <option value="">Select site…</option>
                {(placesQuery.data || []).map((p) => (
                  <option key={p.key} value={p.key}>{p.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">Fault Description</label>
              <input required value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Describe the breakdown…" className="mt-1 w-full rounded-lg border px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950" />
            </div>
          </div>
          <button type="submit" disabled={breakdownMut.isPending} className="rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50">
            {breakdownMut.isPending ? 'Reporting…' : 'Open Field Breakdown Job'}
          </button>
        </form>
      )}

      {boardQuery.isLoading && <p className="text-sm text-slate-500">Loading field board…</p>}
      {boardQuery.error && <p role="alert" className="text-sm text-red-600">{boardQuery.error.message}</p>}

      {board && (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Active Field Jobs</div>
              <div className="mt-1 text-2xl font-bold">{board.rows.length}</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Machines Still Down</div>
              <div className={`mt-1 text-2xl font-bold ${board.down > 0 ? 'text-red-600' : 'text-emerald-600'}`}>{board.down}</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Field KM Rate</div>
              <div className="mt-1 text-2xl font-bold">{board.settings.km_rate != null ? `LKR ${board.settings.km_rate}` : 'Not set'}</div>
            </div>
          </div>

          <section className="rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            {board.rows.length === 0 ? (
              <p className="text-sm text-slate-500">No active field jobs right now.</p>
            ) : (
              <div className="space-y-3">
                {board.rows.map((row) => (
                  <div key={row.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 dark:border-slate-800">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <a href={`#/jobs/${row.id}`} className="font-semibold text-indigo-700 underline dark:text-indigo-300">{row.job_no}</a>
                        <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-xs dark:bg-slate-800">
                          <Truck className="h-3.5 w-3.5" /> {row.asset_code || `Asset #${row.asset_id}`}
                        </span>
                        {row.down ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">
                            <AlertTriangle className="h-3 w-3" /> Down {row.down_hours != null ? `${row.down_hours}h` : ''}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-700">
                            <CheckCircle2 className="h-3 w-3" /> Working
                          </span>
                        )}
                      </div>
                      <p className="text-sm text-slate-700 dark:text-slate-300">{row.description}</p>
                      <p className="text-xs text-slate-500">
                        Site: {row.field_location || '—'} · Reported: {row.reported_at || '—'} · Arrived: {row.arrived_at || 'Pending'}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {!row.arrived_at && (
                        <button type="button" onClick={() => stampMut.mutate({ jobId: row.id, step: 'arrived' })} className="rounded-xl bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white">
                          Mark Arrived
                        </button>
                      )}
                      {row.arrived_at && !row.working_at && (
                        <button type="button" onClick={() => stampMut.mutate({ jobId: row.id, step: 'working' })} className="rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">
                          Mark Working
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
};
