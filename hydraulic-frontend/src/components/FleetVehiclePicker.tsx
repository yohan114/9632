import React, { useEffect, useRef, useState } from 'react';
import { Search, Truck, Loader2, CheckCircle2 } from 'lucide-react';
import type { EnsureHydraulicMachineResponse, HydraulicAssetSearchRow } from '@workshopone/shared-types';
import { apiRequest } from '../api/client';
import { Machine } from '../types/models';
import { notify } from '../utils/notify';

interface FleetVehiclePickerProps {
  onPicked: (machine: Machine, asset: HydraulicAssetSearchRow) => void;
  placeholder?: string;
  compact?: boolean;
}

/**
 * Direct WorkshopOne Fleet Picker inside Hydraulic forms.
 * Searching queries WorkshopOne's live `assets` register and `asset_aliases`;
 * picking a vehicle transparently ensures a canonical linked record in Hydraulic `Machines`
 * (never creating duplicate assets in WorkshopOne).
 */
export const FleetVehiclePicker: React.FC<FleetVehiclePickerProps> = ({
  onPicked,
  placeholder = 'Search fleet vehicles by code, reg, E&C, or alias (e.g. HEX-18, VR-64)...',
  compact = false,
}) => {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<HydraulicAssetSearchRow[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [linkingId, setLinkingId] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!open && trimmed.length < 2) return;
    if (trimmed.length < 1) {
      setResults([]);
      return;
    }
    let active = true;
    setSearching(true);
    const t = setTimeout(() => {
      apiRequest<HydraulicAssetSearchRow[]>(`/w1-assets/search?limit=15&q=${encodeURIComponent(trimmed)}`)
        .then((rows) => {
          if (active) setResults(Array.isArray(rows) ? rows : []);
        })
        .catch(() => {
          if (active) setResults([]);
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, 200);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [query, open]);

  const handleSelect = async (asset: HydraulicAssetSearchRow) => {
    setLinkingId(asset.id);
    try {
      const res = await apiRequest<EnsureHydraulicMachineResponse>(
        '/machines/ensure-for-w1-asset',
        {
          method: 'POST',
          body: JSON.stringify({ w1AssetId: asset.id }),
        }
      );
      if (res && res.machine) {
        onPicked(res.machine as Machine, asset);
        notify(
          res.created
            ? `Linked fleet vehicle ${asset.code} to Hydraulic Hose Shop`
            : `Selected fleet vehicle ${asset.code}`,
          'ok'
        );
        setQuery('');
        setResults([]);
        setOpen(false);
      }
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Could not select fleet vehicle', 'err');
    } finally {
      setLinkingId(null);
    }
  };

  return (
    <div ref={wrapRef} className="relative w-full">
      <div className="relative flex items-center">
        <Search className="w-3.5 h-3.5 text-indigo-500 absolute left-2.5 pointer-events-none" />
        <input
          type="text"
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          placeholder={placeholder}
          className={`w-full pl-8 pr-8 ${
            compact ? 'py-1.5 text-xs' : 'py-1.5 text-xs'
          } bg-white border border-indigo-200 rounded-lg text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-400`}
        />
        {searching && (
          <Loader2 className="w-3.5 h-3.5 text-indigo-500 animate-spin absolute right-2.5" />
        )}
      </div>

      {open && query.trim().length >= 1 && (
        <div className="absolute left-0 right-0 mt-1 z-50 bg-white border border-slate-200 rounded-xl shadow-xl max-h-56 overflow-y-auto divide-y divide-slate-100">
          {!searching && results.length === 0 ? (
            <div className="px-3 py-3 text-xs text-slate-500 text-center">
              No matching WorkshopOne fleet vehicles found.
            </div>
          ) : (
            results.map((asset) => (
              <button
                key={asset.id}
                type="button"
                disabled={linkingId === asset.id}
                onClick={() => handleSelect(asset)}
                className="w-full text-left px-3 py-2 hover:bg-indigo-50/70 transition flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5 truncate">
                    <Truck className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                    <span>{asset.code}</span>
                    {asset.registration && asset.registration !== asset.code && (
                      <span className="font-normal text-slate-500">({asset.registration})</span>
                    )}
                    {asset.ec_code && (
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-100 text-slate-600">
                        {asset.ec_code}
                      </span>
                    )}
                    {asset.matched_alias && (
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-amber-50 text-amber-700 border border-amber-200">
                        Alias: {asset.matched_alias}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate">
                    {[asset.brand, asset.type, asset.status].filter(Boolean).join(' · ') || 'WorkshopOne Fleet Asset'}
                  </div>
                </div>
                <span className="text-[11px] font-semibold text-indigo-600 shrink-0 flex items-center gap-1">
                  {linkingId === asset.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" /> Pick
                    </>
                  )}
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
};
