import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BatteryDetail, BatteryRecord, BatteryWarrantyRadar } from '@workshopone/shared-types';
import { workshopRequest } from '../api/workshopClient';
import { AssetPicker } from '../components/jobs/AssetPicker';
import { useUnifiedAuth } from '../components/shell/UnifiedAuthContext';

const panel = 'space-y-3 rounded-xl border bg-white p-4 dark:border-slate-700 dark:bg-slate-900';
const input = 'block w-full rounded border p-2 dark:border-slate-700 dark:bg-slate-950';
const link = 'text-indigo-700 underline dark:text-indigo-300';
const field = (data: FormData, key: string) => String(data.get(key) ?? '').trim();

export function warrantyStatus(date: string | null) {
  if (!date) return 'No warranty date';
  const days = Math.round((Date.parse(date.slice(0, 10)) - Date.parse(new Date().toISOString().slice(0, 10))) / 86_400_000);
  if (!Number.isFinite(days)) return date;
  if (days < 0) return `Expired ${-days} days ago`;
  return days === 0 ? 'Expires today' : `${days} days remaining`;
}

function WriteForm({ path, title, body, disabled, children }: {
  path: string; title: string; body: (data: FormData) => object; disabled?: boolean; children: ReactNode;
}) {
  const client = useQueryClient();
  const retry = useRef<{ json: string; key: string }>();
  const saving = useRef(false);
  const mutation = useMutation({
    mutationFn: ({ json, key }: { json: string; key: string }) => workshopRequest<unknown>(path, {
      method: 'POST', body: json, headers: { 'Idempotency-Key': key },
    }),
    onSuccess: async () => {
      retry.current = undefined;
      await Promise.all(['assets', 'batteries', 'workshop-dashboard', 'dashboard'].map((key) => client.invalidateQueries({ queryKey: [key] })));
    },
  });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current || disabled) return;
    const json = JSON.stringify(body(new FormData(event.currentTarget)));
    if (json !== retry.current?.json) retry.current = { json, key: crypto.randomUUID() };
    saving.current = true;
    try { await mutation.mutateAsync(retry.current); } catch { /* displayed below */ }
    finally { saving.current = false; }
  }
  return <form onSubmit={submit} className={panel}>
    <h3 className="font-semibold">{title}</h3>
    <fieldset disabled={mutation.isPending} className="space-y-3">
      {children}
      <button disabled={disabled || mutation.isPending} className="rounded bg-indigo-600 px-3 py-2 text-white disabled:opacity-50">{mutation.isPending ? 'Saving…' : title}</button>
    </fieldset>
    {mutation.error && <p role="alert">{mutation.error.message}</p>}
    {mutation.isSuccess && <p role="status">Saved.</p>}
  </form>;
}

function Register({ assetId }: { assetId?: number }) {
  return <WriteForm path="/batteries" title="Register battery" body={(data) => ({
    serial_no: field(data, 'serial'), brand: field(data, 'brand') || null,
    capacity_ah: Number(field(data, 'capacity')) || null, purchase_date: field(data, 'purchase') || null,
    warranty_date: field(data, 'warranty') || null, current_asset_id: assetId,
  })}>
    <div className="grid gap-3 sm:grid-cols-2">
      <label>Serial number<input className={input} name="serial" required /></label>
      <label>Brand<input className={input} name="brand" /></label>
      <label>Capacity (Ah)<input className={input} name="capacity" type="number" min="1" /></label>
      <label>Purchase date<input className={input} name="purchase" type="date" /></label>
      <label>Warranty expiry<input className={input} name="warranty" type="date" /></label>
    </div>
  </WriteForm>;
}

function BatteryActions({ battery }: { battery: BatteryRecord }) {
  const [assetId, setAssetId] = useState<number>();
  const [assetCode, setAssetCode] = useState('');
  const stock = useQuery({ queryKey: ['batteries', 'stock'], queryFn: () => workshopRequest<BatteryRecord[]>('/batteries?state=in_store'), enabled: battery.state === 'installed' });
  const endpoint = `/batteries/${battery.id}`;
  const inService = battery.state !== 'decommissioned';
  return <div className="grid gap-4 lg:grid-cols-2">
    {battery.state === 'in_store' && <WriteForm path={`${endpoint}/event`} title="Install battery" disabled={!assetId}
      body={(data) => ({ event_type: 'install', to_asset_id: assetId, mtn_ref: field(data, 'mtn') })}>
      <AssetPicker onSelect={(asset) => { setAssetId(asset.id); setAssetCode(asset.code); }} />
      {assetCode && <p>Selected asset {assetCode}</p>}
      <label>MTN reference<input className={input} name="mtn" /></label>
    </WriteForm>}
    {battery.state === 'installed' && <WriteForm path={`${endpoint}/swap`} title="Swap battery" disabled={!stock.data?.length}
      body={(data) => ({ incoming_id: Number(field(data, 'incoming')), scrap: data.has('scrap'), reason: field(data, 'reason'), mtn_ref: field(data, 'mtn') })}>
      {stock.error && <p role="alert">{stock.error.message}</p>}
      <label>Replacement<select className={input} name="incoming" required defaultValue=""><option value="">Select an in-store battery</option>{stock.data?.map((item) => <option key={item.id} value={item.id}>{item.serial_no} {item.brand}</option>)}</select></label>
      <label>Reason<input className={input} name="reason" /></label>
      <label>MTN reference<input className={input} name="mtn" /></label>
      <label className="flex items-center gap-2"><input type="checkbox" name="scrap" />Scrap the outgoing battery</label>
    </WriteForm>}
    {inService && <WriteForm path={`${endpoint}/event`} title="Scrap battery" body={(data) => ({ event_type: 'decommission', reason: field(data, 'reason') })}>
      <label>Scrap reason<input className={input} name="reason" required /></label>
    </WriteForm>}
    <WriteForm path={`${endpoint}/link`} title="Link MTN" body={(data) => ({ mtn_ref: field(data, 'mtn') })}>
      <label>MTN reference<input className={input} name="mtn" required /></label>
    </WriteForm>
  </div>;
}

function BatteryDetails({ id }: { id: number }) {
  const { me } = useUnifiedAuth();
  const query = useQuery({ queryKey: ['batteries', 'detail', id], queryFn: () => workshopRequest<BatteryDetail>(`/batteries/${id}`) });
  const data = query.data;
  return <div className="space-y-4">
    <a href="#/batteries" className={link}>Battery registry</a>
    {query.isLoading && <p role="status">Loading battery…</p>}
    {query.error && <p role="alert">{query.error.message}</p>}
    {data && <><section className={panel}>
      <h2 className="text-xl font-semibold">{data.battery.serial_no}</h2>
      <p>{data.battery.brand} · {data.battery.state.replace(/_/g, ' ')} · {warrantyStatus(data.battery.warranty_date)}</p>
      {data.battery.current_asset_id && <a className={link} href={`#/assets/${data.battery.current_asset_id}`}>{data.battery.current_asset_code || 'Current asset'}</a>}
      <h3 className="font-semibold">Lifecycle history</h3>
      {data.events.length ? <ul className="space-y-2">{data.events.map((event) => <li key={event.id}>
        {event.event_date} · {event.event_type.replace(/_/g, ' ')}{event.from_asset_code && ` · From ${event.from_asset_code}`}{event.to_asset_code && ` · To ${event.to_asset_code}`}{event.reason && ` · ${event.reason}`}{event.mtn_ref && ` · MTN ${event.mtn_ref}`}
      </li>)}</ul> : <p>No lifecycle events.</p>}
    </section>{(me?.roles.includes('admin') || me?.caps?.includes('batteries.event')) && <BatteryActions battery={data.battery} />}</>}
  </div>;
}

function BatteryList({ assetId }: { assetId?: number }) {
  const { me } = useUnifiedAuth();
  const [search, setSearch] = useState('');
  const [state, setState] = useState('');
  const params = new URLSearchParams({ q: search, state: assetId ? 'installed' : state });
  if (assetId) params.set('asset_id', String(assetId));
  const list = useQuery({ queryKey: ['batteries', 'list', params.toString()], queryFn: () => workshopRequest<BatteryRecord[]>(`/batteries?${params}`) });
  const radar = useQuery({ queryKey: ['batteries', 'radar'], queryFn: () => workshopRequest<BatteryWarrantyRadar>('/batteries/warranty-radar'), enabled: !assetId });
  return <div className="space-y-4">
    {assetId && <a className={link} href={`#/assets/${assetId}`}>Back to Asset 360</a>}
    {!assetId && <section className={panel} id="warranty-radar">
      <h2 className="text-lg font-semibold">Warranty radar · Next 60 days</h2>
      {radar.isLoading && <p role="status">Checking warranties…</p>}
      {radar.error && <p role="alert">{radar.error.message}</p>}
      {radar.data && (radar.data.expiring.length ? <ul className="space-y-2">{radar.data.expiring.map((battery) => <li key={battery.id}>
        <a className={link} href={`#/batteries/${battery.id}`}>{battery.serial_no}</a> · {warrantyStatus(battery.warranty_date)} ({battery.warranty_date})
      </li>)}</ul> : <p>No warranties due in this window.</p>)}
    </section>}
    <section className={panel}>
      <h2 className="text-lg font-semibold">{assetId ? 'Installed batteries' : 'Battery registry'}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label>Search by serial or brand<input className={input} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        {!assetId && <label>State<select className={input} value={state} onChange={(event) => setState(event.target.value)}>
          <option value="">All states</option><option value="installed">Installed</option><option value="in_store">In store</option><option value="handed_over">Handed over</option><option value="decommissioned">Scrapped</option>
        </select></label>}
      </div>
      {list.isLoading && <p role="status">Loading batteries…</p>}
      {list.error && <p role="alert">{list.error.message}</p>}
      {list.data && (list.data.length ? <ul className="divide-y dark:divide-slate-700">{list.data.map((battery) => <li key={battery.id} className="flex flex-wrap gap-x-3 py-3">
        <a className={link} href={`#/batteries/${battery.id}`}>{battery.serial_no}</a><span>{battery.brand}</span>
        <span>{battery.state.replace(/_/g, ' ')}</span><span>{warrantyStatus(battery.warranty_date)}</span>
        {battery.current_asset_id && <a className={link} href={`#/assets/${battery.current_asset_id}`}>{battery.current_asset_code || 'Current asset'}</a>}
      </li>)}</ul> : <p>No matching batteries.</p>)}
    </section>
    {(me?.roles.includes('admin') || me?.caps?.includes('batteries.register')) && <Register assetId={assetId} />}
  </div>;
}

export function BatteryPage({ route }: { route: string }) {
  const id = Number(/^batteries\/(\d+)$/.exec(route)?.[1]);
  const assetId = Number(/^batteries\/asset\/(\d+)$/.exec(route)?.[1]) || undefined;
  return id ? <BatteryDetails key={id} id={id} /> : <BatteryList key={assetId ?? 'all'} assetId={assetId} />;
}
