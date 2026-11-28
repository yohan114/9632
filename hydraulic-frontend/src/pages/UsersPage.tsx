import React, { useState, useEffect, useCallback } from 'react';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { formatDate } from '../utils/format';
import { RoleBadge } from '../components/common/Badge';
import { Users, ShieldCheck, ExternalLink, RefreshCw, Loader2 } from 'lucide-react';

interface UnifiedHydraulicUser {
  UserID: number;
  Username: string;
  FullName?: string;
  Role: any;
  WorkshopOneRoles?: string[];
  IsActive: boolean;
  CreatedAt?: string;
}

export const UsersPage: React.FC = () => {
  const { username: currentUsername } = useAuth();
  const [users, setUsers] = useState<UnifiedHydraulicUser[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const loadUsers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<UnifiedHydraulicUser[]>('/users');
      setUsers(Array.isArray(res) ? res : []);
    } catch (e: any) {
      setError(e?.message || 'Could not load staff roster');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const openWorkshopOneAccess = () => {
    if (window.top && window.top !== window) {
      window.top.location.hash = '#/access';
    } else {
      window.location.href = '/#/access';
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center flex-shrink-0">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-900">Unified WorkshopOne Access Control</h2>
            <p className="text-xs text-slate-600 mt-1">
              Staff accounts, passwords, MFA, and granular Hydraulic permissions (including Cost Masking and 4-Stage Labour Bill SoD) are managed centrally in WorkshopOne Access Control.
            </p>
          </div>
        </div>
        <button
          onClick={openWorkshopOneAccess}
          className="inline-flex items-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-xl shadow-sm transition whitespace-nowrap"
        >
          <ExternalLink className="w-4 h-4" /> Open WorkshopOne Access Control
        </button>
      </div>

      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Users className="w-5 h-5 text-indigo-600" />
            <div>
              <h3 className="text-sm font-bold text-slate-900">Authorized Hydraulic Hose Shop Staff</h3>
              <p className="text-xs text-slate-500">{users.length} active WorkshopOne account(s) with Hydraulic access</p>
            </div>
          </div>
          <button
            onClick={loadUsers}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-medium text-slate-600"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        {loading ? (
          <div className="p-12 flex items-center justify-center text-slate-500 text-sm gap-2">
            <Loader2 className="w-5 h-5 animate-spin text-indigo-600" /> Loading staff roster...
          </div>
        ) : error ? (
          <div className="p-6 text-sm text-red-600">{error}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-left text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-6 py-3 font-semibold">User</th>
                  <th className="px-6 py-3 font-semibold">Hydraulic Role</th>
                  <th className="px-6 py-3 font-semibold">WorkshopOne Roles</th>
                  <th className="px-6 py-3 font-semibold">Status</th>
                  <th className="px-6 py-3 font-semibold">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {users.map((u) => (
                  <tr key={u.UserID} className="hover:bg-slate-50/60">
                    <td className="px-6 py-3.5">
                      <div className="font-semibold text-slate-900">
                        {u.FullName || u.Username}
                        {u.Username === currentUsername && (
                          <span className="ml-2 px-2 py-0.5 text-[10px] rounded-full bg-indigo-100 text-indigo-700 font-bold">You</span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500 font-mono">{u.Username}</div>
                    </td>
                    <td className="px-6 py-3.5">
                      <RoleBadge role={u.Role} />
                    </td>
                    <td className="px-6 py-3.5">
                      <div className="flex flex-wrap gap-1">
                        {(u.WorkshopOneRoles || []).map((r) => (
                          <span key={r} className="px-2 py-0.5 text-[11px] rounded-md bg-slate-100 text-slate-700 font-medium">
                            {r}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-6 py-3.5">
                      <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${u.IsActive ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                        {u.IsActive ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td className="px-6 py-3.5 text-xs text-slate-500">
                      {u.CreatedAt ? formatDate(u.CreatedAt) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
