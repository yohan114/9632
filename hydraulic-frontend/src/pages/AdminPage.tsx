import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  CheckCircle2,
  Database,
  FileSearch,
  KeyRound,
  Laptop,
  Lock,
  Shield,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import type { AdminRoleRow, AdminUserRow } from '@workshopone/shared-types';
import {
  approveDualAuth,
  createRole,
  createStandIn,
  createUser,
  disableMfa,
  enableMfa,
  fetchApprovalLimits,
  fetchAuditLogs,
  fetchCapabilities,
  fetchDualAuthIntegrity,
  fetchDualAuthPending,
  fetchMfaStatus,
  fetchRoles,
  fetchSecurityPosture,
  fetchStandIns,
  fetchUsers,
  fetchWorkshops,
  rejectDualAuth,
  resetUserMfa,
  revokeStandIn,
  runVerifiedBackup,
  saveApprovalLimit,
  setupMfa,
  setWorkshopsSeparate,
  toggleRoleCapability,
  updateRole,
  updateUser,
} from '../api/admin';
import { useUnifiedAuth } from '../components/shell/UnifiedAuthContext';
import { SessionsModal } from '../components/auth/SessionsModal';
import { notify } from '../utils/notify';

type AdminTab = 'users' | 'roles' | 'approvals' | 'security' | 'audit' | 'system';

const TABS: Array<{ id: AdminTab; label: string; hash: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'users', label: 'Users', hash: 'admin/users', icon: Users },
  { id: 'roles', label: 'Roles & Caps', hash: 'admin/roles', icon: Shield },
  { id: 'approvals', label: 'Approvals & Stand-Ins', hash: 'admin/approvals', icon: UserCheck },
  { id: 'security', label: 'MFA & Sessions', hash: 'admin/security', icon: KeyRound },
  { id: 'audit', label: 'Audit Logs', hash: 'admin/audit', icon: FileSearch },
  { id: 'system', label: 'System & Backups', hash: 'admin/system', icon: Database },
];

function parseAdminTab(route: string): AdminTab {
  const clean = route.replace(/^\/+|\/+$/g, '');
  if (clean === 'admin/roles') return 'roles';
  if (clean === 'admin/approvals') return 'approvals';
  if (clean === 'admin/security') return 'security';
  if (clean === 'admin/audit') return 'audit';
  if (clean === 'admin/system' || clean === 'settings') return 'system';
  return 'users';
}

export const AdminPage: React.FC<{ route: string }> = ({ route }) => {
  const { me, role } = useUnifiedAuth();
  const queryClient = useQueryClient();
  const activeTab = parseAdminTab(route);
  const [sessionsOpen, setSessionsOpen] = useState(false);

  const caps = useMemo(() => new Set(me?.caps || []), [me]);
  const isAdmin = role === 'admin' || Boolean(me?.roles.includes('admin'));
  const canManageUsers = isAdmin || caps.has('users.manage');
  const canManageAccess = isAdmin || caps.has('access.manage');
  const canViewAudit = isAdmin || caps.has('audit.logs.view') || caps.has('access.manage');
  const canManageWorkshops = isAdmin || caps.has('workshops.manage');

  // ---- Users tab state ----
  const [newUsername, setNewUsername] = useState('');
  const [newFullName, setNewFullName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newUserRoles, setNewUserRoles] = useState<string[]>([]);
  const [userSearch, setUserSearch] = useState('');

  // ---- Roles tab state ----
  const [newRoleLabel, setNewRoleLabel] = useState('');
  const [newRoleDesc, setNewRoleDesc] = useState('');
  const [cloneFromRole, setCloneFromRole] = useState('');
  const [selectedRoleName, setSelectedRoleName] = useState<string>('');
  const [capSearch, setCapSearch] = useState('');

  // ---- Approvals tab state ----
  const [limitEdits, setLimitEdits] = useState<Record<string, string>>({});
  const [standInGranter, setStandInGranter] = useState('');
  const [standInUser, setStandInUser] = useState('');
  const [standInStart, setStandInStart] = useState(() => new Date().toISOString().slice(0, 10));
  const [standInEnd, setStandInEnd] = useState(() => new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10));
  const [standInReason, setStandInReason] = useState('');

  // ---- MFA tab state ----
  const [setupSecret, setSetupSecret] = useState<{ secret: string; grouped: string; uri: string } | null>(null);
  const [enableCode, setEnableCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [disablePw, setDisablePw] = useState('');
  const [disableCode, setDisableCode] = useState('');

  // ---- Audit tab state ----
  const [auditFilters, setAuditFilters] = useState({
    userId: '',
    entity: 'all',
    action: 'all',
    dateFrom: '',
    dateTo: '',
    search: '',
    offset: 0,
  });

  // ---- Queries ----
  const usersQuery = useQuery({
    queryKey: ['admin', 'users'],
    queryFn: fetchUsers,
    enabled: canManageUsers && (activeTab === 'users' || activeTab === 'approvals'),
  });

  const rolesQuery = useQuery({
    queryKey: ['admin', 'roles'],
    queryFn: fetchRoles,
    enabled: (canManageUsers || canManageAccess) && (activeTab === 'users' || activeTab === 'roles'),
  });

  const capsQuery = useQuery({
    queryKey: ['admin', 'capabilities'],
    queryFn: fetchCapabilities,
    enabled: (canManageUsers || canManageAccess) && activeTab === 'roles',
  });

  const limitsQuery = useQuery({
    queryKey: ['admin', 'approval-limits'],
    queryFn: fetchApprovalLimits,
    enabled: canManageAccess && activeTab === 'approvals',
  });

  const standInsQuery = useQuery({
    queryKey: ['admin', 'stand-ins'],
    queryFn: fetchStandIns,
    enabled: activeTab === 'approvals',
  });

  const dualAuthQuery = useQuery({
    queryKey: ['admin', 'dual-auth'],
    queryFn: fetchDualAuthPending,
    enabled: activeTab === 'approvals',
  });

  const mfaQuery = useQuery({
    queryKey: ['admin', 'mfa'],
    queryFn: fetchMfaStatus,
    enabled: activeTab === 'security',
  });

  const auditQuery = useQuery({
    queryKey: ['admin', 'audit', auditFilters],
    queryFn: () => fetchAuditLogs({ ...auditFilters, limit: 40 }),
    enabled: canViewAudit && activeTab === 'audit',
  });

  const postureQuery = useQuery({
    queryKey: ['admin', 'posture'],
    queryFn: fetchSecurityPosture,
    enabled: (canManageUsers || canManageAccess) && activeTab === 'system',
  });

  const workshopsQuery = useQuery({
    queryKey: ['admin', 'workshops'],
    queryFn: fetchWorkshops,
    enabled: activeTab === 'system',
  });

  // ---- Mutations ----
  const createUserMut = useMutation({
    mutationFn: () => createUser({ username: newUsername.trim(), password: newPassword, full_name: newFullName.trim() || undefined, roles: newUserRoles }),
    onSuccess: () => {
      notify('User created');
      setNewUsername('');
      setNewFullName('');
      setNewPassword('');
      setNewUserRoles([]);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const toggleActiveMut = useMutation({
    mutationFn: (u: AdminUserRow) => updateUser(u.id, { active: u.active === 0 }),
    onSuccess: () => {
      notify('User status updated');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const resetMfaMut = useMutation({
    mutationFn: (id: number) => resetUserMfa(id),
    onSuccess: () => {
      notify('User 2FA reset');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const createRoleMut = useMutation({
    mutationFn: () => createRole({ label: newRoleLabel.trim(), description: newRoleDesc.trim() || undefined, clone_from: cloneFromRole || null }),
    onSuccess: (created) => {
      notify(`Role "${created.label}" created`);
      setNewRoleLabel('');
      setNewRoleDesc('');
      setCloneFromRole('');
      setSelectedRoleName(created.name);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'roles'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'capabilities'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const toggleRoleMfaMut = useMutation({
    mutationFn: (r: AdminRoleRow) => updateRole(r.name, { require_mfa: !r.require_mfa }),
    onSuccess: () => {
      notify('Role MFA requirement updated');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'roles'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'capabilities'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const toggleCapMut = useMutation({
    mutationFn: ({ roleName, capKey, granted }: { roleName: string; capKey: string; granted: boolean }) =>
      toggleRoleCapability(roleName, capKey, granted),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'capabilities'] });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'roles'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const saveLimitMut = useMutation({
    mutationFn: ({ roleName, kind, raw }: { roleName: string; kind: string; raw: string }) => {
      const trimmed = raw.trim();
      const maxAmount = trimmed === '' ? null : Number(trimmed);
      return saveApprovalLimit({ role: roleName, kind, max_amount: maxAmount });
    },
    onSuccess: () => {
      notify('Approval limit saved');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'approval-limits'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const createStandInMut = useMutation({
    mutationFn: () =>
      createStandIn({
        granter_id: Number(standInGranter || me?.id || 0),
        stand_in_id: Number(standInUser),
        start_date: standInStart,
        end_date: standInEnd,
        reason: standInReason.trim(),
      }),
    onSuccess: () => {
      notify('Stand-in delegation created');
      setStandInReason('');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'stand-ins'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const revokeStandInMut = useMutation({
    mutationFn: (id: number) => revokeStandIn(id, 'Revoked in Admin console'),
    onSuccess: () => {
      notify('Delegation revoked');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'stand-ins'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const decideDualAuthMut = useMutation({
    mutationFn: ({ id, decision }: { id: number; decision: 'approve' | 'reject' }) =>
      decision === 'approve' ? approveDualAuth(id) : rejectDualAuth(id, 'Rejected in Admin console'),
    onSuccess: (res) => {
      notify(res.message || 'Dual-auth decision recorded');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'dual-auth'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const verifyIntegrityMut = useMutation({
    mutationFn: fetchDualAuthIntegrity,
    onSuccess: (res) => notify(res.ok ? 'Audit ledger hash chain verified' : 'Ledger integrity mismatch detected', res.ok ? 'ok' : 'err'),
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const setupMfaMut = useMutation({
    mutationFn: setupMfa,
    onSuccess: (res) => {
      setSetupSecret(res);
      setRecoveryCodes([]);
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const enableMfaMut = useMutation({
    mutationFn: () => enableMfa(enableCode.trim()),
    onSuccess: (res) => {
      notify('Two-factor authentication enabled');
      setSetupSecret(null);
      setEnableCode('');
      setRecoveryCodes(res.recoveryCodes || []);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'mfa'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const disableMfaMut = useMutation({
    mutationFn: () => disableMfa(disablePw, disableCode.trim()),
    onSuccess: () => {
      notify('Two-factor authentication disabled');
      setDisablePw('');
      setDisableCode('');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'mfa'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const backupVerifyMut = useMutation({
    mutationFn: runVerifiedBackup,
    onSuccess: (res) => {
      notify(res.message || 'Verified PostgreSQL backup completed');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'posture'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const separateWsMut = useMutation({
    mutationFn: (on: boolean) => setWorkshopsSeparate(on),
    onSuccess: (res) => {
      notify(`Workshop isolation ${res.separate ? 'enabled' : 'disabled'}`);
      void queryClient.invalidateQueries({ queryKey: ['admin', 'workshops'] });
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const filteredUsers = useMemo(() => {
    const list = usersQuery.data || [];
    const q = userSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter((u) => u.username.toLowerCase().includes(q) || (u.full_name || '').toLowerCase().includes(q));
  }, [usersQuery.data, userSearch]);

  const activeRoles = rolesQuery.data?.roles || capsQuery.data?.roles || [];
  const pickedRole = activeRoles.find((r) => r.name === selectedRoleName) || activeRoles.find((r) => !r.locked) || activeRoles[0];

  const filteredCaps = useMemo(() => {
    const allCaps = capsQuery.data?.capabilities || [];
    const q = capSearch.trim().toLowerCase();
    if (!q) return allCaps.slice(0, 80);
    return allCaps.filter((c) => c.key.toLowerCase().includes(q) || c.label.toLowerCase().includes(q) || c.domain.toLowerCase().includes(q)).slice(0, 80);
  }, [capsQuery.data, capSearch]);

  const denyCard = (needed: string) => (
    <div className="rounded-2xl border border-amber-200 bg-white p-8 text-center dark:border-amber-900 dark:bg-slate-900">
      <ShieldAlert className="mx-auto mb-3 h-8 w-8 text-amber-500" />
      <h2 className="text-base font-semibold">Access Restricted</h2>
      <p className="mt-1 text-sm text-slate-500">You need {needed} to view this administration tab.</p>
    </div>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-2 dark:border-slate-800 dark:bg-slate-900">
        <nav aria-label="Administration sections" className="flex flex-1 items-center gap-1 overflow-x-auto">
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
      </div>

      {/* USERS TAB */}
      {activeTab === 'users' && (!canManageUsers ? denyCard('users.manage') : (
        <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
          <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-semibold">Users ({filteredUsers.length})</h2>
              <input
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="Filter by username or name…"
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950"
              />
            </div>
            {usersQuery.isLoading && <p className="text-sm text-slate-500">Loading users…</p>}
            {usersQuery.error && <p role="alert" className="text-sm text-red-600">{usersQuery.error.message}</p>}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b text-xs uppercase text-slate-500 dark:border-slate-800">
                  <tr>
                    <th className="py-2 pr-3">User</th>
                    <th className="py-2 pr-3">Roles</th>
                    <th className="py-2 pr-3">MFA</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y dark:divide-slate-800">
                  {filteredUsers.map((u) => (
                    <tr key={u.id}>
                      <td className="py-2.5 pr-3">
                        <div className="font-medium">{u.username}</div>
                        <div className="text-xs text-slate-500">{u.full_name || '—'}</div>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div className="flex flex-wrap gap-1">
                          {u.roles.map((r) => (
                            <span key={r} className="rounded-md bg-slate-100 px-2 py-0.5 text-xs dark:bg-slate-800">{r}</span>
                          ))}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 text-xs">
                        {u.mfa_enabled ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">2FA On</span>
                        ) : (
                          <span className="text-slate-400">Off</span>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 text-xs">
                        <span className={`rounded-full px-2 py-0.5 font-medium ${u.active !== 0 ? 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200' : 'bg-slate-200 text-slate-600 dark:bg-slate-800'}`}>
                          {u.active !== 0 ? 'Active' : 'Disabled'}
                        </span>
                      </td>
                      <td className="py-2.5 text-right space-x-2 whitespace-nowrap">
                        {u.mfa_enabled ? (
                          <button type="button" onClick={() => resetMfaMut.mutate(u.id)} className="rounded-lg border px-2 py-1 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                            Reset 2FA
                          </button>
                        ) : null}
                        <button type="button" onClick={() => toggleActiveMut.mutate(u)} className="rounded-lg border px-2 py-1 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                          {u.active !== 0 ? 'Disable' : 'Enable'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="flex items-center gap-2 text-base font-semibold"><UserPlus className="h-4 w-4 text-indigo-600" /> Create User</h2>
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                createUserMut.mutate();
              }}
            >
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">Username</label>
                <input required value={newUsername} onChange={(e) => setNewUsername(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950" />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">Full Name</label>
                <input value={newFullName} onChange={(e) => setNewFullName(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950" />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">Temporary Password</label>
                <input required type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950" />
              </div>
              <div>
                <span className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">Assign Roles</span>
                <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border p-2 dark:border-slate-800">
                  {activeRoles.filter((r) => r.active).map((r) => (
                    <label key={r.name} className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={newUserRoles.includes(r.name)}
                        onChange={(e) =>
                          setNewUserRoles((prev) => (e.target.checked ? [...prev, r.name] : prev.filter((x) => x !== r.name)))
                        }
                      />
                      <span>{r.label}</span>
                    </label>
                  ))}
                </div>
              </div>
              <button
                type="submit"
                disabled={createUserMut.isPending}
                className="w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {createUserMut.isPending ? 'Creating…' : 'Create User'}
              </button>
            </form>
          </section>
        </div>
      ))}

      {/* ROLES & CAPABILITIES TAB */}
      {activeTab === 'roles' && (!canManageAccess ? denyCard('access.manage') : (
        <div className="space-y-6">
          <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
            <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="text-lg font-semibold">Roles ({activeRoles.length})</h2>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b text-xs uppercase text-slate-500 dark:border-slate-800">
                    <tr>
                      <th className="py-2 pr-3">Role</th>
                      <th className="py-2 pr-3">Users</th>
                      <th className="py-2 pr-3">Caps</th>
                      <th className="py-2 pr-3">Require 2FA</th>
                      <th className="py-2 text-right">Inspect</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y dark:divide-slate-800">
                    {activeRoles.map((r) => (
                      <tr key={r.name} className={pickedRole?.name === r.name ? 'bg-indigo-50/50 dark:bg-indigo-950/30' : ''}>
                        <td className="py-2 pr-3">
                          <div className="font-medium">{r.label}</div>
                          <div className="text-xs text-slate-500">{r.name}</div>
                        </td>
                        <td className="py-2 pr-3">{r.users}</td>
                        <td className="py-2 pr-3">{r.caps.length}</td>
                        <td className="py-2 pr-3">
                          <button
                            type="button"
                            onClick={() => toggleRoleMfaMut.mutate(r)}
                            className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${r.require_mfa ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
                          >
                            {r.require_mfa ? 'Required' : 'Optional'}
                          </button>
                        </td>
                        <td className="py-2 text-right">
                          <button
                            type="button"
                            onClick={() => setSelectedRoleName(r.name)}
                            className="rounded-lg border px-2.5 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                          >
                            Edit Caps
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="text-base font-semibold">Create Custom Role</h2>
              <form
                className="space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  createRoleMut.mutate();
                }}
              >
                <input required value={newRoleLabel} onChange={(e) => setNewRoleLabel(e.target.value)} placeholder="Role display name" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950" />
                <input value={newRoleDesc} onChange={(e) => setNewRoleDesc(e.target.value)} placeholder="Description (optional)" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950" />
                <select value={cloneFromRole} onChange={(e) => setCloneFromRole(e.target.value)} className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950">
                  <option value="">Start with blank permissions</option>
                  {activeRoles.filter((r) => r.name !== 'admin').map((r) => (
                    <option key={r.name} value={r.name}>Clone from {r.label}</option>
                  ))}
                </select>
                <button type="submit" disabled={createRoleMut.isPending} className="w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50">
                  Create Role
                </button>
              </form>
            </section>
          </div>

          {pickedRole && (
            <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold">Capabilities for {pickedRole.label}</h3>
                  <p className="text-xs text-slate-500">{pickedRole.locked ? 'Admin role is locked with full access.' : 'Toggle granular capabilities below.'}</p>
                </div>
                <input
                  value={capSearch}
                  onChange={(e) => setCapSearch(e.target.value)}
                  placeholder="Search capability key or domain…"
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950"
                />
              </div>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {filteredCaps.map((cap) => {
                  const granted = pickedRole.locked || pickedRole.caps.includes(cap.key);
                  return (
                    <label key={cap.key} className="flex items-start gap-2 rounded-xl border p-2.5 text-xs dark:border-slate-800">
                      <input
                        type="checkbox"
                        checked={granted}
                        disabled={pickedRole.locked || toggleCapMut.isPending}
                        onChange={(e) => toggleCapMut.mutate({ roleName: pickedRole.name, capKey: cap.key, granted: e.target.checked })}
                      />
                      <div className="min-w-0">
                        <div className="font-semibold truncate">{cap.label}</div>
                        <div className="font-mono text-[11px] text-slate-500 truncate">{cap.key} · {cap.domain}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      ))}

      {/* APPROVALS & STAND-INS TAB */}
      {activeTab === 'approvals' && (
        <div className="space-y-6">
          {canManageAccess && limitsQuery.data && (
            <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="text-lg font-semibold">Approval Limits (LKR)</h2>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b text-xs uppercase text-slate-500 dark:border-slate-800">
                    <tr>
                      <th className="py-2 pr-3">Role</th>
                      {limitsQuery.data.kinds.map((k) => (
                        <th key={k.key} className="py-2 pr-3">{k.label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y dark:divide-slate-800">
                    {limitsQuery.data.roles.map((r) => (
                      <tr key={r.name}>
                        <td className="py-2 pr-3 font-medium">{r.label}</td>
                        {limitsQuery.data!.kinds.map((k) => {
                          const cellKey = `${r.name}:${k.key}`;
                          const currentVal = limitEdits[cellKey] ?? (r.limits[k.key] == null ? '' : String(r.limits[k.key]));
                          return (
                            <td key={k.key} className="py-2 pr-3">
                              {r.gives[k.key] || r.limits[k.key] != null ? (
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="number"
                                    placeholder="No limit"
                                    value={currentVal}
                                    onChange={(e) => setLimitEdits((prev) => ({ ...prev, [cellKey]: e.target.value }))}
                                    className="w-28 rounded-lg border px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => saveLimitMut.mutate({ roleName: r.name, kind: k.key, raw: currentVal })}
                                    className="rounded-lg border px-2 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                                  >
                                    Save
                                  </button>
                                </div>
                              ) : (
                                <span className="text-xs text-slate-400">N/A</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold">4-Eyes / No-Self-Approval Queue</h2>
                <button
                  type="button"
                  onClick={() => verifyIntegrityMut.mutate()}
                  className="rounded-lg border px-2.5 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                >
                  Verify Hash Chain
                </button>
              </div>
              {dualAuthQuery.data?.requests?.length ? (
                <ul className="space-y-2">
                  {dualAuthQuery.data.requests.map((req) => (
                    <li key={req.id} className="rounded-xl border p-3 text-xs dark:border-slate-800">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">{req.operation_type} · {req.entity_type} #{req.entity_id}</span>
                        <span className="text-slate-500">{req.requested_at}</span>
                      </div>
                      <p className="mt-1 text-slate-600 dark:text-slate-400">{req.reason || 'No reason provided'}</p>
                      <div className="mt-2 flex gap-2">
                        <button type="button" onClick={() => decideDualAuthMut.mutate({ id: req.id, decision: 'approve' })} className="rounded-lg bg-emerald-600 px-2.5 py-1 font-medium text-white">Approve</button>
                        <button type="button" onClick={() => decideDualAuthMut.mutate({ id: req.id, decision: 'reject' })} className="rounded-lg border border-red-300 px-2.5 py-1 font-medium text-red-600">Reject</button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-slate-500">No pending dual-authorization requests.</p>
              )}
            </section>

            <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="text-base font-semibold">Stand-In Delegations</h2>
              <form
                className="grid gap-2 sm:grid-cols-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  createStandInMut.mutate();
                }}
              >
                <select value={standInGranter || String(me?.id || '')} onChange={(e) => setStandInGranter(e.target.value)} className="rounded-lg border px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950">
                  {usersQuery.data ? usersQuery.data.map((u) => <option key={u.id} value={u.id}>From: {u.username}</option>) : <option value={me?.id || ''}>From: {me?.username}</option>}
                </select>
                <select required value={standInUser} onChange={(e) => setStandInUser(e.target.value)} className="rounded-lg border px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950">
                  <option value="">Select stand-in user…</option>
                  {(usersQuery.data || []).map((u) => <option key={u.id} value={u.id}>To: {u.username}</option>)}
                </select>
                <input type="date" required value={standInStart} onChange={(e) => setStandInStart(e.target.value)} className="rounded-lg border px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950" />
                <input type="date" required value={standInEnd} onChange={(e) => setStandInEnd(e.target.value)} className="rounded-lg border px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950" />
                <input required value={standInReason} onChange={(e) => setStandInReason(e.target.value)} placeholder="Delegation reason…" className="sm:col-span-2 rounded-lg border px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950" />
                <button type="submit" disabled={createStandInMut.isPending} className="sm:col-span-2 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white">
                  Grant Stand-In Delegation
                </button>
              </form>
              <div className="space-y-2">
                {(standInsQuery.data?.delegations || []).map((d) => (
                  <div key={d.id} className="flex items-center justify-between gap-2 rounded-xl border p-2.5 text-xs dark:border-slate-800">
                    <div>
                      <div className="font-semibold">{d.granter_username || d.granter_id} → {d.stand_in_username || d.stand_in_id}</div>
                      <div className="text-slate-500">{d.start_date} to {d.end_date} · {d.status} · {d.reason}</div>
                    </div>
                    {d.status === 'active' && (
                      <button type="button" onClick={() => revokeStandInMut.mutate(d.id)} className="rounded-lg border border-red-200 px-2 py-1 text-red-600">Revoke</button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* MFA & SESSIONS TAB */}
      {activeTab === 'security' && (
        <div className="grid gap-6 lg:grid-cols-2">
          <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-base font-semibold"><Lock className="h-4 w-4 text-indigo-600" /> Two-Factor Authentication (MFA)</h2>
              {mfaQuery.data && (
                <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${mfaQuery.data.enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>
                  {mfaQuery.data.enabled ? 'Enabled' : mfaQuery.data.required ? 'Required by Role' : 'Disabled'}
                </span>
              )}
            </div>
            {mfaQuery.data && !mfaQuery.data.enabled && (
              <div className="space-y-3">
                {!setupSecret ? (
                  <button type="button" onClick={() => setupMfaMut.mutate()} className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white">
                    Begin Authenticator Setup
                  </button>
                ) : (
                  <div className="space-y-3 rounded-xl border bg-slate-50 p-4 text-xs dark:border-slate-800 dark:bg-slate-950">
                    <div><span className="font-semibold">Authenticator Key:</span> <code className="font-mono text-sm">{setupSecret.grouped}</code></div>
                    <div className="break-all text-slate-500">URI: {setupSecret.uri}</div>
                    <div className="flex gap-2">
                      <input value={enableCode} onChange={(e) => setEnableCode(e.target.value)} placeholder="6-digit code" className="rounded-lg border px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-900" />
                      <button type="button" onClick={() => enableMfaMut.mutate()} className="rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white">Verify & Enable</button>
                    </div>
                  </div>
                )}
              </div>
            )}
            {recoveryCodes.length > 0 && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs dark:border-amber-900 dark:bg-amber-950">
                <p className="font-semibold">Save these one-time recovery codes:</p>
                <div className="mt-2 grid grid-cols-2 gap-1 font-mono">{recoveryCodes.map((c) => <span key={c}>{c}</span>)}</div>
              </div>
            )}
            {mfaQuery.data?.enabled && (
              <form
                className="space-y-3 rounded-xl border p-4 dark:border-slate-800"
                onSubmit={(e) => {
                  e.preventDefault();
                  disableMfaMut.mutate();
                }}
              >
                <p className="text-xs text-slate-500">Recovery codes remaining: <strong>{mfaQuery.data.recoveryCodesLeft}</strong></p>
                <input required type="password" value={disablePw} onChange={(e) => setDisablePw(e.target.value)} placeholder="Current password" className="w-full rounded-lg border px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950" />
                <input required value={disableCode} onChange={(e) => setDisableCode(e.target.value)} placeholder="6-digit MFA code" className="w-full rounded-lg border px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950" />
                <button type="submit" disabled={disableMfaMut.isPending} className="rounded-lg border border-red-300 px-3 py-1.5 text-xs font-semibold text-red-600">Disable 2FA</button>
              </form>
            )}
          </section>

          <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <h2 className="flex items-center gap-2 text-base font-semibold"><Laptop className="h-4 w-4 text-indigo-600" /> Active Signed-In Sessions</h2>
            <p className="text-sm text-slate-500">Inspect every browser and mobile device signed into your WorkshopOne session and disconnect lost or idle terminals.</p>
            <button type="button" onClick={() => setSessionsOpen(true)} className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white">
              Manage Active Sessions
            </button>
          </section>
        </div>
      )}

      {/* AUDIT LOGS TAB */}
      {activeTab === 'audit' && (!canViewAudit ? denyCard('audit.logs.view') : (
        <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
            <input
              placeholder="Search reason, user, entity…"
              value={auditFilters.search}
              onChange={(e) => setAuditFilters((f) => ({ ...f, search: e.target.value, offset: 0 }))}
              className="rounded-lg border px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 lg:col-span-2"
            />
            <select
              value={auditFilters.userId}
              onChange={(e) => setAuditFilters((f) => ({ ...f, userId: e.target.value, offset: 0 }))}
              className="rounded-lg border px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950"
            >
              <option value="">All Users</option>
              {(auditQuery.data?.filterOptions.actors || []).map((a) => (
                <option key={a.id} value={a.id}>{a.username}</option>
              ))}
            </select>
            <select
              value={auditFilters.action}
              onChange={(e) => setAuditFilters((f) => ({ ...f, action: e.target.value, offset: 0 }))}
              className="rounded-lg border px-3 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950"
            >
              <option value="all">All Actions</option>
              {(auditQuery.data?.filterOptions.actions || []).map((act) => (
                <option key={act} value={act}>{act}</option>
              ))}
            </select>
            <input type="date" value={auditFilters.dateFrom} onChange={(e) => setAuditFilters((f) => ({ ...f, dateFrom: e.target.value, offset: 0 }))} className="rounded-lg border px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950" />
            <input type="date" value={auditFilters.dateTo} onChange={(e) => setAuditFilters((f) => ({ ...f, dateTo: e.target.value, offset: 0 }))} className="rounded-lg border px-2 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950" />
          </div>
          {auditQuery.isLoading && <p className="text-sm text-slate-500">Loading audit stream…</p>}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b uppercase text-slate-500 dark:border-slate-800">
                <tr>
                  <th className="py-2 pr-3">When</th>
                  <th className="py-2 pr-3">Actor</th>
                  <th className="py-2 pr-3">Entity / Action</th>
                  <th className="py-2 pr-3">Delta</th>
                  <th className="py-2">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y dark:divide-slate-800">
                {(auditQuery.data?.logs || []).map((row) => (
                  <tr key={row.id}>
                    <td className="py-2 pr-3 font-mono whitespace-nowrap">{row.created_at}</td>
                    <td className="py-2 pr-3 font-medium">{row.username}</td>
                    <td className="py-2 pr-3">{row.entity}{row.entity_id ? ` #${row.entity_id}` : ''} · <strong>{row.action}</strong></td>
                    <td className="py-2 pr-3 text-slate-500">{row.changes_summary}</td>
                    <td className="py-2 text-slate-600 dark:text-slate-400">{row.reason || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {auditQuery.data && (
            <div className="flex items-center justify-between text-xs text-slate-500">
              <span>Total: {auditQuery.data.pagination.total}</span>
              <div className="space-x-2">
                <button
                  type="button"
                  disabled={auditFilters.offset === 0}
                  onClick={() => setAuditFilters((f) => ({ ...f, offset: Math.max(0, f.offset - 40) }))}
                  className="rounded border px-2.5 py-1 disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={auditFilters.offset + 40 >= auditQuery.data.pagination.total}
                  onClick={() => setAuditFilters((f) => ({ ...f, offset: f.offset + 40 }))}
                  className="rounded border px-2.5 py-1 disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </section>
      ))}

      {/* SYSTEM & BACKUPS TAB */}
      {activeTab === 'system' && (
        <div className="space-y-6">
          {postureQuery.data && (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                <div className="text-xs text-slate-500">Active Users</div>
                <div className="mt-1 text-2xl font-bold">{postureQuery.data.summary.active_users}</div>
              </div>
              <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                <div className="text-xs text-slate-500">MFA Enrollment</div>
                <div className="mt-1 text-2xl font-bold">{postureQuery.data.summary.mfa_enrolled_pct}%</div>
              </div>
              <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                <div className="text-xs text-slate-500">Active Sessions</div>
                <div className="mt-1 text-2xl font-bold">{postureQuery.data.summary.active_sessions_total}</div>
              </div>
              <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                <div className="text-xs text-slate-500">PostgreSQL Dumps</div>
                <div className="mt-1 text-2xl font-bold">{postureQuery.data.backup.snapshot_count}</div>
              </div>
            </div>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="flex items-center gap-2 text-base font-semibold"><ShieldCheck className="h-4 w-4 text-indigo-600" /> PostgreSQL Backup Health</h2>
              {postureQuery.data ? (
                <div className="space-y-2 text-sm">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className={`h-4 w-4 ${postureQuery.data.backup.ok ? 'text-emerald-600' : 'text-amber-500'}`} />
                    <span>{postureQuery.data.backup.ok ? 'Backup posture healthy' : 'Verification or snapshot attention needed'}</span>
                  </div>
                  <p className="text-xs text-slate-500">
                    Snapshots: {postureQuery.data.backup.snapshot_count} · Size: {postureQuery.data.backup.total_mb ?? 0} MB · Retention: {postureQuery.data.backup.retention ?? 10}
                  </p>
                  {canManageAccess && (
                    <button
                      type="button"
                      disabled={backupVerifyMut.isPending}
                      onClick={() => backupVerifyMut.mutate()}
                      className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white"
                    >
                      {backupVerifyMut.isPending ? 'Verifying…' : 'Run Verified PG Backup'}
                    </button>
                  )}
                </div>
              ) : (
                <p className="text-sm text-slate-500">Backup health summary requires `access.manage` or `users.manage`.</p>
              )}
            </section>

            <section className="space-y-3 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="flex items-center gap-2 text-base font-semibold"><Activity className="h-4 w-4 text-indigo-600" /> Workshop Isolation</h2>
              {workshopsQuery.data && (
                <div className="space-y-3 text-sm">
                  <p className="text-slate-600 dark:text-slate-400">
                    Separate workshops: <strong>{workshopsQuery.data.separate ? 'ON' : 'OFF'}</strong> ({workshopsQuery.data.workshops.length} workshops configured)
                  </p>
                  {canManageWorkshops && (
                    <button
                      type="button"
                      onClick={() => separateWsMut.mutate(!workshopsQuery.data!.separate)}
                      className="rounded-xl border px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"
                    >
                      {workshopsQuery.data.separate ? 'Disable Isolation' : 'Enable Isolation'}
                    </button>
                  )}
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      <SessionsModal isOpen={sessionsOpen} onClose={() => setSessionsOpen(false)} />
    </div>
  );
};
