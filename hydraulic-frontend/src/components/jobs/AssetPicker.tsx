import React, { useState } from 'react';
import { useAssetSearch, type AssetOption } from '../../api/jobCards';

export const AssetPicker: React.FC<{ onSelect: (asset: AssetOption) => void }> = ({ onSelect }) => {
  const [value, setValue] = useState('');
  const search = useAssetSearch(value);
  return <div className="space-y-2"><label htmlFor="asset-search" className="block text-sm font-medium">Find canonical asset</label><input id="asset-search" value={value} onChange={(event) => setValue(event.target.value)} placeholder="Code, registration, E&C code" className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-950" />
    {search.isLoading && <p className="text-xs text-slate-500">Searching fleet…</p>}
    {search.data && search.data.length > 0 && <ul className="max-h-48 divide-y overflow-auto rounded-lg border dark:divide-slate-800 dark:border-slate-700">{search.data.map((asset) => <li key={asset.id}><button type="button" className="w-full px-3 py-2 text-left hover:bg-indigo-50 dark:hover:bg-slate-800" onClick={() => { onSelect(asset); setValue(`${asset.code}${asset.registration ? ` · ${asset.registration}` : ''}`); }}><span className="font-semibold">{asset.code}</span><span className="ml-2 text-sm text-slate-500">{[asset.registration, asset.ec_code, asset.brand, asset.type].filter(Boolean).join(' · ')}</span></button></li>)}</ul>}
    {search.isError && <p role="alert" className="text-sm text-red-600">Could not search assets.</p>}
  </div>;
};
