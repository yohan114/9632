import React, { useState } from 'react';
import { useInspectionData, useUploadInspectionPhotos } from '../../api/jobCards';
import { idempotencyKey } from '../../api/jobCards';
import type { InspectionStage, JobInspections } from '@workshopone/shared-types';

const photoUrl = (path: string) => `/uploads/${path.replace(/^\/+/, '')}`;
export const InspectionsPanel: React.FC<{ jobId: number; initial?: JobInspections | null }> = ({ jobId, initial }) => {
  const query = useInspectionData(jobId);
  const upload = useUploadInspectionPhotos();
  const [stage, setStage] = useState<'BEFORE_WORK' | 'AFTER_WORK'>('BEFORE_WORK');
  const [caption, setCaption] = useState('');
  const data = query.data || initial;
  const current: InspectionStage | undefined = data?.stages[stage];
  if (query.isLoading && !data) return <p className="text-sm text-slate-500">Loading inspections…</p>;
  if (query.isError && !data) return <p role="alert" className="text-sm text-red-600">{query.error.message}</p>;
  return <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-700 dark:bg-slate-900"><div><h2 className="text-lg font-semibold">Before / After Photo Inspections</h2><p className="text-sm text-slate-500">Capture photos with the device camera or choose existing images.</p></div>
    <div className="flex gap-2">{(['BEFORE_WORK', 'AFTER_WORK'] as const).map((key) => <button key={key} type="button" onClick={() => setStage(key)} className={`rounded-lg px-3 py-2 text-sm ${stage === key ? 'bg-indigo-600 text-white' : 'bg-slate-100 dark:bg-slate-800'}`}>{key === 'BEFORE_WORK' ? 'Before work' : 'After work'}</button>)}</div>
    {current && <><div><p className="font-medium">{current.statusLabel} · {current.photoCount} photos</p>{current.lockReason && <p className="text-xs text-amber-700 dark:text-amber-300">{current.lockReason}</p>}</div>
      {current.canEdit && <div className="space-y-3 rounded-xl bg-slate-50 p-3 dark:bg-slate-800"><label className="block text-sm font-medium">Photo caption<input value={caption} onChange={(event) => setCaption(event.target.value)} maxLength={400} placeholder="Optional caption" className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950" /></label><div className="grid gap-2 sm:grid-cols-2">{Object.values(current.sections).map((section) => <label key={section.section} className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border bg-white px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-900">{section.label}<input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" multiple onChange={(event) => { const files = event.currentTarget.files; if (files?.length) upload.mutate({ jobId, stage, section: section.section, files, caption, key: idempotencyKey() }); event.currentTarget.value = ''; }} /></label>)}</div></div>}
      {upload.isPending && <p className="text-sm text-indigo-600">Uploading photos…</p>}{upload.isError && <p role="alert" className="text-sm text-red-600">{upload.error.message}</p>}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{Object.values(current.sections).flatMap((section) => section.photos.map((photo) => <figure key={photo.id} className="overflow-hidden rounded-xl border dark:border-slate-700"><a href={photoUrl(photo.file_path)} target="_blank" rel="noreferrer"><img src={photoUrl(photo.file_path)} alt={photo.caption || `${stage} ${section.label}`} className="aspect-video w-full object-cover" loading="lazy" /></a><figcaption className="p-3"><p className="text-xs font-semibold">{section.label}</p><p className="text-sm">{photo.caption || photo.file_name}</p><p className="mt-1 text-xs text-slate-500">{photo.uploaded_by_name} · {new Date(photo.created_at).toLocaleString()}</p></figcaption></figure>))}</div>
      {current.photoCount === 0 && <p className="text-sm text-slate-500">No photos recorded for this stage.</p>}</>}
  </section>;
};
