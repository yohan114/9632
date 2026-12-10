import React, { useCallback, useEffect, useState } from 'react';
import { Laptop, Smartphone, Monitor, ShieldAlert, LogOut, CheckCircle, X } from 'lucide-react';
import { useOptionalAuth } from '../../context/AuthContext';
import {
  fetchWorkshopSessions,
  revokeOtherWorkshopSessions,
  revokeWorkshopSession,
} from '../../api/admin';
import type { UserSession } from '../../types/auth';

interface SessionsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SessionsModal: React.FC<SessionsModalProps> = ({ isOpen, onClose }) => {
  const hydAuth = useOptionalAuth();
  const [standaloneSessions, setStandaloneSessions] = useState<UserSession[]>([]);
  const [loading, setLoading] = useState(false);

  const loadStandaloneSessions = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchWorkshopSessions();
      setStandaloneSessions(
        (res.sessions || []).map((s) => ({
          sessionId: String(s.id),
          ipAddress: s.ip || 'Unknown',
          userAgent: s.device || 'Browser',
          createdAt: s.signed_in_at,
          lastSeenAt: s.last_active_at,
          isCurrent: Boolean(s.current),
        }))
      );
    } catch {
      setStandaloneSessions([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen && !hydAuth) {
      void loadStandaloneSessions();
    }
  }, [isOpen, hydAuth, loadStandaloneSessions]);

  if (!isOpen) return null;

  const sessions = hydAuth ? hydAuth.sessions : standaloneSessions;

  const handleRevoke = async (sessionId: string) => {
    if (hydAuth) {
      await hydAuth.revokeSession(sessionId);
      return;
    }
    await revokeWorkshopSession(sessionId);
    await loadStandaloneSessions();
  };

  const handleRevokeOthers = async () => {
    if (hydAuth) {
      await hydAuth.revokeOthers();
      return;
    }
    await revokeOtherWorkshopSessions();
    await loadStandaloneSessions();
  };

  const getDeviceIcon = (ua: string) => {
    const lower = ua.toLowerCase();
    if (lower.includes('mobile') || lower.includes('android') || lower.includes('iphone')) {
      return <Smartphone className="w-5 h-5 text-indigo-500" />;
    }
    if (lower.includes('macintosh') || lower.includes('windows') || lower.includes('linux')) {
      return <Laptop className="w-5 h-5 text-indigo-500" />;
    }
    return <Monitor className="w-5 h-5 text-indigo-500" />;
  };

  const otherSessionsCount = sessions.filter((s) => !s.isCurrent).length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-100 dark:border-slate-800 max-w-lg w-full overflow-hidden flex flex-col max-h-[85vh]">
        {/* Modal Header */}
        <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50/50 dark:bg-slate-900">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-300 rounded-lg">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-slate-800 dark:text-slate-100">Active Logged-in Devices</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">Computers and terminals connected to this account</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-6 overflow-y-auto space-y-3.5 flex-1">
          {loading ? (
            <div className="text-center py-8 text-slate-400 text-sm">Loading active sessions…</div>
          ) : sessions.length === 0 ? (
            <div className="text-center py-8 text-slate-400 text-sm">No active sessions found.</div>
          ) : (
            sessions.map((session) => (
              <div
                key={session.sessionId}
                className={`p-4 rounded-xl border transition-all ${
                  session.isCurrent
                    ? 'border-indigo-200 bg-indigo-50/30 dark:border-indigo-800 dark:bg-indigo-950/30 ring-1 ring-indigo-500/10'
                    : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 bg-white dark:bg-slate-950'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start space-x-3">
                    <div className="p-2 bg-slate-100 dark:bg-slate-800 rounded-lg mt-0.5">
                      {getDeviceIcon(session.userAgent)}
                    </div>
                    <div>
                      <div className="flex items-center space-x-2">
                        <span className="font-medium text-sm text-slate-800 dark:text-slate-100">
                          {session.isCurrent ? 'Current Terminal' : 'Other Connected Device'}
                        </span>
                        {session.isCurrent && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300">
                            <CheckCircle className="w-3 h-3" /> Active Now
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 font-mono mt-0.5">
                        IP: {session.ipAddress}
                      </p>
                      <p className="text-xs text-slate-400 truncate max-w-xs mt-1" title={session.userAgent}>
                        {session.userAgent || 'Standard Web Browser'}
                      </p>
                      <p className="text-xs text-slate-400 mt-0.5">
                        Last Active: {session.lastSeenAt || session.createdAt}
                      </p>
                    </div>
                  </div>

                  {!session.isCurrent && (
                    <button
                      type="button"
                      onClick={() => void handleRevoke(session.sessionId)}
                      className="text-xs text-red-600 hover:text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 px-2.5 py-1.5 rounded-lg transition font-medium"
                    >
                      Disconnect
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Modal Footer */}
        <div className="px-6 py-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900 flex items-center justify-between">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-800 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg transition"
          >
            Close
          </button>

          {otherSessionsCount > 0 && (
            <button
              type="button"
              onClick={() => void handleRevokeOthers()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg shadow-sm transition"
            >
              <LogOut className="w-3.5 h-3.5" /> Log Out All Other Devices
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
