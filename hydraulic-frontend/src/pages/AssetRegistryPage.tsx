import { AssetTimeline } from './AssetTimeline';
import { useDeferredValue, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AssetRegistryAlias, AssetRegistryAliasResolution, AssetRegistryCreate, AssetRegistryDetail,
  AssetRegistryFields, AssetRegistryListItem, AssetRegistryPhoto, AssetRegistryPhotoCreate, AssetRegistryPhotos,
  AssetRegistryProject, AssetRegistryRecord, AssetRegistryUpdate,
} from '@workshopone/shared-types';
import { workshopRequest } from '../api/workshopClient';
import { useUnifiedAuth } from '../components/shell/UnifiedAuthContext';

const panel = 'space-y-4 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900';
const input = 'min-w-0 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-950';
const button = 'rounded-lg bg-indigo-600 px-3 py-2 font-medium text-white disabled:opacity-50';
const link = 'font-medium text-indigo-700 underline dark:text-indigo-300';
const classes = ['vehicle', 'plant', 'generator', 'tool', 'machine', 'other'];
const statuses = ['active', 'idle', 'under_repair', 'decommissioned', 'scrapped', 'sold', 'disposed'];
const photoCategories = ['exterior', 'interior', 'engine', 'undercarriage', 'attachments', 'documents'];
const assetHref = (id: number) => `/app/#/assets/${id}`;
const display = (value: string) => value.replace(/_/g, ' ');
const normalize = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
const text = (data: FormData, key: string) => String(data.get(key) ?? '').trim();
const number = (data: FormData, key: string) => text(data, key) ? Number(text(data, key)) : null;

function useRegistryMutation<T, R>(mutationFn: (variables: T) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({ mutationFn, onSuccess: async () => {
    await Promise.all(['assets', 'asset-aliases', 'battery', 'batteries', 'workshop-dashboard', 'dashboard']
      .map((key) => client.invalidateQueries({ queryKey: [key] })));
  } });
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block min-w-0 space-y-1 text-sm"><span className="font-medium">{label}</span>{children}</label>;
}

function Choices({ values }: { values: string[] }) {
  return <>{Array.from(new Set(values.filter(Boolean))).sort().map((value) => <option key={value} value={value}>{display(value)}</option>)}</>;
}

function Feedback({ error, pending, saved }: { error?: Error | null; pending?: boolean; saved?: string }) {
  if (error) return <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error.message}</p>;
  if (pending) return <p role="status" className="text-sm text-slate-500">Loading…</p>;
  return saved ? <p role="status" className="text-sm text-green-700 dark:text-green-300">{saved}</p> : null;
}

function AssetForm({ asset, projects, onSaved, onCancel }: {
  asset?: AssetRegistryRecord; projects: AssetRegistryProject[];
  onSaved: (asset: AssetRegistryRecord) => void; onCancel: () => void;
}) {
  const attempt = useRef<{ body: string; key: string }>();
  const submitting = useRef(false);
  const save = useRegistryMutation(({ body, key }: { body: string; key?: string }) =>
    workshopRequest<AssetRegistryRecord>(asset ? `/assets/${asset.id}` : '/assets', {
      method: asset ? 'PATCH' : 'POST', body, headers: key ? { 'Idempotency-Key': key } : undefined,
    }));
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const data = new FormData(event.currentTarget);
    const fields: AssetRegistryFields = {
      registration: text(data, 'registration') || null,
      ec_code: text(data, 'ec_code') || null,
      asset_class: text(data, 'asset_class'),
      brand: text(data, 'brand') || null,
      type: text(data, 'type') || null,
      status: text(data, 'status'),
      home_project_id: number(data, 'home_project_id'),
      current_project_id: number(data, 'current_project_id'),
      meter_type: text(data, 'meter_type') || null,
      current_hours: number(data, 'current_hours'),
      running_hours: number(data, 'running_hours'),
      running_km: number(data, 'running_km'),
      in_register: data.has('in_register') ? 1 : 0,
    };
    const payload: AssetRegistryCreate | AssetRegistryUpdate = asset ? fields : {
      ...fields, code: text(data, 'code'), current_project_id: fields.current_project_id ?? fields.home_project_id,
    };
    const body = JSON.stringify(payload);
    if (!asset && attempt.current?.body !== body) attempt.current = { body, key: crypto.randomUUID() };
    submitting.current = true;
    try {
      onSaved(await save.mutateAsync({ body, key: attempt.current?.key }));
    } catch {
      // React Query exposes the error beside the form.
    } finally {
      submitting.current = false;
    }
  }
  return <form className={panel} onSubmit={submit}>
    <h2 className="text-lg font-semibold">{asset ? `Edit ${asset.code}` : 'New asset'}</h2>
    <fieldset disabled={save.isPending} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {!asset && <Field label="Asset code"><input className={input} name="code" required pattern=".*[A-Za-z0-9].*" /></Field>}
        {([['registration', 'Registration'], ['ec_code', 'E&C number'], ['brand', 'Brand'], ['type', 'Type'], ['meter_type', 'Meter type']] as const)
          .map(([name, label]) => <Field key={name} label={label}><input className={input} name={name} defaultValue={asset?.[name] ?? ''}
            list={name === 'meter_type' ? 'registry-meter-types' : undefined} /></Field>)}
        <datalist id="registry-meter-types"><option value="HOURS" /><option value="KM" /></datalist>
        <Field label="Category"><select className={input} name="asset_class" defaultValue={asset?.asset_class ?? 'vehicle'}>
          <Choices values={[...classes, asset?.asset_class ?? '']} />
        </select></Field>
        <Field label="Status"><select className={input} name="status" defaultValue={asset?.status ?? 'active'}>
          <Choices values={[...statuses, asset?.status ?? '']} />
        </select></Field>
        {([['home_project_id', 'Home project'], ['current_project_id', 'Current project']] as const).map(([name, label]) => {
          const selected = asset?.[name];
          return <Field key={name} label={label}><select className={input} name={name} defaultValue={selected ?? ''}>
            <option value="">Unassigned</option>
            {selected != null && !projects.some((project) => project.id === selected) && <option value={selected}>Project #{selected}</option>}
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select></Field>;
        })}
        {([['current_hours', 'Current meter reading'], ['running_hours', 'Running hours'], ['running_km', 'Odometer (km)']] as const)
          .map(([name, label]) => <Field key={name} label={label}><input className={input} name={name} type="number" min="0" step="any" defaultValue={asset?.[name] ?? ''} /></Field>)}
      </div>
      <label className="flex items-center gap-2 text-sm"><input name="in_register" type="checkbox" defaultChecked={asset ? Boolean(asset.in_register) : true} /> Include in registered fleet</label>
      <div className="flex flex-wrap items-center gap-4"><button className={button}>{save.isPending ? 'Saving…' : 'Save asset'}</button>
        <button type="button" className={link} onClick={onCancel}>Cancel</button></div>
    </fieldset>
    <Feedback error={save.error} />
  </form>;
}

function AssetAliases({ assetId, canResolve }: { assetId: number; canResolve: boolean }) {
  const aliases = useQuery({ queryKey: ['asset-aliases', assetId], queryFn: async ({ signal }) => {
    const rows = await workshopRequest<AssetRegistryAlias[]>('/aliases?resolved=1&limit=500', { signal });
    return rows.filter((row) => row.asset_id === assetId);
  } });
  const save = useRegistryMutation(async (alias: string) => {
    const resolved = await workshopRequest<AssetRegistryAliasResolution>('/aliases/resolve', {
      method: 'POST', body: JSON.stringify({ text: alias }),
    });
    if (resolved.resolved) {
      if (resolved.assetId !== assetId) throw new Error('This alias already resolves to another asset.');
      return;
    }
    if (resolved.aliasId == null) throw new Error('Enter an alias containing letters or digits.');
    await workshopRequest(`/aliases/${resolved.aliasId}/link`, {
      method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ asset_id: assetId }),
    });
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!save.isPending) save.mutate(text(new FormData(form), 'alias'), { onSuccess: () => form.reset() });
  }
  return <section className={panel}>
    <h2 className="text-lg font-semibold">Aliases</h2>
    <Feedback error={aliases.error} pending={aliases.isLoading} />
    {aliases.data && (aliases.data.length ? <ul className="flex flex-wrap gap-2 text-sm">
      {aliases.data.map((row) => <li key={row.id} className="rounded border px-2 py-1 dark:border-slate-700">{row.raw_text}</li>)}
    </ul> : <p className="text-sm text-slate-500">No recent aliases found.</p>)}
    {canResolve && <form onSubmit={submit} className="space-y-2">
      <Field label="Learn an alias"><input className={input} name="alias" required pattern=".*[A-Za-z0-9].*" disabled={save.isPending} /></Field>
      <button className={button} disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save alias'}</button>
      <Feedback error={save.error} saved={save.isSuccess ? 'Alias linked.' : undefined} />
    </form>}
  </section>;
}

async function encodePhoto(file: File): Promise<Pick<AssetRegistryPhotoCreate, 'url' | 'file_size'>> {
  const source = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = source;
    await image.decode();
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not process this photo.');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', 0.85);
    return { url, file_size: Math.floor(url.slice(url.indexOf(',') + 1).replace(/=+$/, '').length * 3 / 4) };
  } finally {
    URL.revokeObjectURL(source);
  }
}

function AssetPhotos({ assetId, canUpload }: { assetId: number; canUpload: boolean }) {
  const path = `/assets/${assetId}/images`;
  const photos = useQuery({ queryKey: ['assets', 'photos', assetId], queryFn: ({ signal }) => workshopRequest<AssetRegistryPhotos>(path, { signal }) });
  const upload = useRegistryMutation(async ({ file, title, category }: { file: File; title: string; category: string }) => {
    const encoded = await encodePhoto(file).catch(() => { throw new Error('Could not read the photo. Choose a JPEG, PNG, or another image supported by your browser.'); });
    const payload: AssetRegistryPhotoCreate = { ...encoded, title: title || null, category };
    return workshopRequest<AssetRegistryPhoto>(path, { method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(payload) });
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get('file');
    if (file instanceof File && file.size && !upload.isPending) {
      upload.mutate({ file, title: text(data, 'title'), category: text(data, 'category') }, { onSuccess: () => form.reset() });
    }
  }
  return <section className={panel}>
    <h2 className="text-lg font-semibold">Photos</h2>
    <Feedback error={photos.error} pending={photos.isLoading} />
    {photos.data && (photos.data.images.length ? <ul className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
      {photos.data.images.map((photo) => <li key={photo.id} className="min-w-0 overflow-hidden rounded-lg border dark:border-slate-700">
        <img src={photo.url} alt={photo.title || `${display(photo.category)} photo`} loading="lazy" className="aspect-[4/3] w-full object-cover" />
        <p className="break-words p-2 text-sm">{photo.title || display(photo.category)}</p>
        {photo.description && <p className="break-words px-2 pb-2 text-sm text-slate-500">{photo.description}</p>}
      </li>)}
    </ul> : <p className="text-sm text-slate-500">No photos uploaded.</p>)}
    {canUpload && <form onSubmit={submit} className="space-y-2">
      <fieldset disabled={upload.isPending} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Photo"><input className={input} name="file" type="file" accept="image/*" required /></Field>
          <Field label="Title"><input className={input} name="title" /></Field>
          <Field label="Photo category"><select className={input} name="category" defaultValue="exterior"><Choices values={photoCategories} /></select></Field>
        </div>
        <button className={button}>{upload.isPending ? 'Uploading…' : 'Upload photo'}</button>
      </fieldset>
      <Feedback error={upload.error} saved={upload.isSuccess ? 'Photo uploaded.' : undefined} />
    </form>}
  </section>;
}

function RegistryList({ projects, canCreate }: { projects: AssetRegistryProject[]; canCreate: boolean }) {
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [project, setProject] = useState('');
  const [status, setStatus] = useState('');
  const [missingMeter, setMissingMeter] = useState(false);
  const [limit, setLimit] = useState(50);
  const q = useDeferredValue(search.trim());
  const params = new URLSearchParams();
  if (category) params.set('asset_class', category);
  if (project) params.set('project_id', project);
  if (status) params.set('status', status);
  if (missingMeter) params.set('missing_meter', '1');
  const filter = params.toString();
  const list = useQuery({ queryKey: ['assets', 'registry', filter], queryFn: ({ signal }) =>
    workshopRequest<AssetRegistryListItem[]>(`/assets?${filter}`, { signal }) });
  const matches = useQuery({ queryKey: ['assets', 'registry-search', q], enabled: Boolean(q), queryFn: ({ signal }) => {
    const params = new URLSearchParams({ q, include_inactive: '1', limit: '1000' });
    return workshopRequest<Array<Pick<AssetRegistryRecord, 'id'>>>(`/assets/search?${params}`, { signal });
  } });
  const matchedIds = new Set(matches.data?.map((row) => row.id));
  const rows = (list.data ?? []).filter((asset) => !q || matchedIds.has(asset.id) ||
    [asset.code, asset.registration, asset.ec_code, asset.brand, asset.type].some((value) => value?.toLowerCase().includes(q.toLowerCase())) ||
    [asset.code, asset.registration, asset.ec_code].some((value) => normalize(q) && normalize(value ?? '').includes(normalize(q))));
  return <div className="space-y-4">
    <header className="flex flex-wrap justify-between gap-3"><h1 className="text-2xl font-semibold">Asset registry</h1>
      {canCreate && !creating && <button className={button} onClick={() => setCreating(true)}>New asset</button>}</header>
    {creating && <AssetForm projects={projects} onCancel={() => setCreating(false)} onSaved={(asset) => { window.location.hash = `/assets/${asset.id}`; }} />}
    <section className={panel}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Search assets"><input type="search" className={input} placeholder="Code, registration, E&C or alias" value={search} onChange={(event) => { setSearch(event.target.value); setLimit(50); }} /></Field>
        <Field label="Category"><select className={input} value={category} onChange={(event) => { setCategory(event.target.value); setLimit(50); }}>
          <option value="">All categories</option><Choices values={[...classes, ...((list.data ?? []).map((asset) => asset.asset_class)), category]} />
        </select></Field>
        <Field label="Project"><select className={input} value={project} onChange={(event) => { setProject(event.target.value); setLimit(50); }}>
          <option value="">All projects</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></Field>
        <Field label="Status"><select className={input} value={status} onChange={(event) => { setStatus(event.target.value); setLimit(50); }}>
          <option value="">All statuses</option><Choices values={[...statuses, ...((list.data ?? []).map((asset) => asset.status)), status]} />
        </select></Field>
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={missingMeter} onChange={(event) => { setMissingMeter(event.target.checked); setLimit(50); }} /> Active fleet missing a meter reading</label>
      <Feedback error={list.error ?? (q ? matches.error : null)} pending={list.isLoading || Boolean(q && matches.isLoading)} />
      {!list.isLoading && !list.error && !(q && matches.isLoading) && (rows.length ? <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {rows.slice(0, limit).map((asset) => <li key={asset.id} className="min-w-0 space-y-1 rounded-lg border p-3 dark:border-slate-700">
          <a className={`${link} break-words`} href={assetHref(asset.id)}>{asset.registration || asset.code}</a>
          <p className="break-words text-sm">{[asset.registration && asset.code !== asset.registration ? asset.code : null, asset.ec_code, asset.brand, asset.type].filter(Boolean).join(' · ')}</p>
          <p className="text-sm text-slate-500">{[asset.asset_class, asset.current_project || 'Unassigned', asset.status].filter(Boolean).map(display).join(' · ')}</p>
          <p className="text-sm">{asset.current_hours?.toLocaleString() ?? '—'} {asset.meter_type ?? ''}</p>
        </li>)}
      </ul> : <p className="text-sm text-slate-500">No matching assets.</p>)}
      {rows.length > limit && <button className={link} onClick={() => setLimit(limit + 50)}>Show more assets</button>}
    </section>
  </div>;
}

export function AssetRegistryPage({ route = 'assets' }: { route?: string }) {
  const id = Number(/^assets\/(\d+)$/.exec(route)?.[1] ?? 0);
  const { me, role } = useUnifiedAuth();
  const can = (...caps: string[]) => role === 'admin' || caps.some((cap) => me?.caps?.includes(cap));
  const [editingId, setEditingId] = useState<number>();
  const projects = useQuery({ queryKey: ['assets', 'projects'], queryFn: ({ signal }) => workshopRequest<AssetRegistryProject[]>('/projects', { signal }) });
  const detail = useQuery({ queryKey: ['assets', 'detail', id], enabled: id > 0, queryFn: ({ signal }) =>
    workshopRequest<AssetRegistryDetail>(`/assets/${id}`, { signal }) });
  const asset = detail.data?.asset;
  return <div className="space-y-4">
    <Feedback error={projects.error} />
    {id === 0 ? <RegistryList projects={projects.data ?? []} canCreate={can('assets.create')} /> : <>
      <a href="/app/#/assets" onClick={() => setEditingId(undefined)} className={link}>Back to asset registry</a>
      <Feedback error={detail.error} pending={detail.isLoading} />
      {asset && <>
        <section className={panel}>
          <div className="flex flex-wrap justify-between gap-3"><h1 className="break-words text-2xl font-semibold">{asset.registration || asset.code}</h1>
            {can('assets.edit') && editingId !== id && <button className={button} onClick={() => setEditingId(id)}>Edit asset</button>}</div>
          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
            {[
              ['Code', asset.code], ['E&C number', asset.ec_code], ['Category', display(asset.asset_class || '')],
              ['Brand and type', [asset.brand, asset.type].filter(Boolean).join(' ')], ['Status', display(asset.status || '')],
              ['Current project', detail.data?.current_project?.name],
              ['Meter reading', [asset.current_hours?.toLocaleString(), asset.meter_type].filter(Boolean).join(' ')],
              ['Running hours', asset.running_hours?.toLocaleString()], ['Odometer (km)', asset.running_km?.toLocaleString()],
            ].map(([label, value]) => <div key={label} className="break-words"><dt className="text-slate-500">{label}</dt><dd>{value || '—'}</dd></div>)}
          </dl>
        </section>
        {editingId === id && can('assets.edit') && <AssetForm key={id} asset={asset} projects={projects.data ?? []}
          onCancel={() => setEditingId(undefined)} onSaved={() => setEditingId(undefined)} />}
        <AssetTimeline assetId={id} />
        {can('aliases.view') && <AssetAliases key={`aliases-${id}`} assetId={id} canResolve={can('aliases.vehicle.resolve')} />}
        <AssetPhotos key={`photos-${id}`} assetId={id} canUpload={can('assets.photo.upload', 'assets.edit')} />
      </>}
    </>}
  </div>;
}
