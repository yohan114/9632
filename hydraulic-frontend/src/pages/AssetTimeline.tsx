import { useQuery } from '@tanstack/react-query';
import type { AssetTimeline as Timeline, AssetTimelineEntry, AssetTimelineKind } from '@workshopone/shared-types';
import { workshopRequest } from '../api/workshopClient';

const money = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR' });
const labels: Record<AssetTimelineKind, string> = {
  job: 'Job card', issue: 'Spare-parts issue', oil: 'Oil & lubricants', fuel: 'Fuel issue',
  meter: 'Meter', battery: 'Battery', hydraulic: 'Hydraulic repair',
};

function entryLink(entry: AssetTimelineEntry) {
  const id = encodeURIComponent(entry.id);
  switch (entry.kind) {
    case 'job': return `#/jobs/${id}`;
    case 'issue': return `/#/stores?tab=flow&sub=issues&id=${id}`;
    case 'oil': return `/#/oil?tab=ledger&id=${id}`;
    case 'fuel': return `#/fuel/issues/${id}`;
    case 'battery': return entry.battery_id ? `#/batteries/${entry.battery_id}` : undefined;
    case 'hydraulic': return `#/hydraulic/invoices/${id}`;
    default: return undefined;
  }
}

export function AssetTimeline({ assetId }: { assetId: number }) {
  const query = useQuery({ queryKey: ['assets', 'timeline', assetId], queryFn: ({ signal }) => workshopRequest<Timeline>(`/assets/${assetId}/timeline`, { signal }) });
  const timeline = query.data;
  const costKinds = ['job', 'issue', 'oil', 'fuel', 'hydraulic'] as const;
  return <section className="space-y-4 rounded-xl border bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-lg font-semibold">Asset 360 timeline</h2>
      <a className="text-indigo-700 underline dark:text-indigo-300" href={`#/batteries/asset/${assetId}`}>Installed batteries</a>
    </div>
    {query.isLoading && <p role="status">Loading asset history…</p>}
    {query.error && <p role="alert">{query.error.message}</p>}
    {timeline && <>
      <dl className="grid grid-cols-2 gap-3 rounded-lg bg-slate-50 p-3 text-sm dark:bg-slate-800 sm:grid-cols-3 lg:grid-cols-6">
        <div><dt>Cumulative cost</dt><dd className="text-lg font-semibold">{money.format(timeline.totals.total)}</dd></div>
        {costKinds.map((kind) => <div key={kind}><dt>{labels[kind]}</dt><dd className="font-semibold">{money.format(timeline.totals[kind])}</dd></div>)}
      </dl>
      <p className="text-sm text-slate-500">Job totals include job-linked parts and oil. The hydraulic subtotal includes verified costs from standalone repairs.</p>
      {timeline.entries.length ? <ol className="divide-y dark:divide-slate-700">{timeline.entries.map((entry) => {
        const href = entryLink(entry);
        const title = entry.ref || labels[entry.kind];
        return <li key={`${entry.kind}-${entry.id}`} className="grid gap-1 py-3 text-sm sm:grid-cols-[9rem_1fr_auto]">
          <span className="text-slate-500">{entry.date?.slice(0, 10) || 'Undated'}<br />{labels[entry.kind]}</span>
          <div>{href ? <a href={href} className="font-semibold text-indigo-700 underline dark:text-indigo-300">{title}</a> : <strong>{title}</strong>}<p>{entry.description}</p></div>
          {entry.cost != null && <span>{money.format(entry.cost)}</span>}
        </li>;
      })}</ol> : <p>No asset activity found.</p>}
    </>}
  </section>;
}
