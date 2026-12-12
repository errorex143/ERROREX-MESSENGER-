import React, { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../../lib/apiClient';
import { useAuth } from '../../context/AuthContext';
import { UserProfile } from '../../types';
import { CrownLogo } from '../common/CrownLogo';
import {
  ShieldCheck,
  Users,
  MessageSquare,
  HardDrive,
  Sparkles,
  Settings,
  RefreshCw,
  Search,
  Ban,
  CheckCircle2,
  KeyRound,
  Unlock,
  Trash2,
  Crown,
  Globe,
  Lock,
  AlertCircle,
  Save,
  Cloud,
  Download,
  RotateCcw,
  Check,
  Database
} from 'lucide-react';

interface AdminStats {
  totalUsers: number;
  onlineUsers: number;
  bannedUsers: number;
  adminUsers: number;
  totalConversations: number;
  totalGroups: number;
  publicGroups: number;
  totalMessages: number;
  activeStatuses: number;
  mediaFilesCount: number;
  mediaTotalBytes: number;
}

interface AdminSettings {
  allow_registration: boolean;
  max_upload_mb: number;
  site_announcement: string;
  maintenance_mode: boolean;
}

interface AdminUserRow extends UserProfile {
  failedPinAttempts?: number;
  isPinLocked?: boolean;
}

interface AdminGroupRow {
  id: string;
  groupName?: string;
  groupDescription?: string;
  groupPhoto?: string;
  groupVisibility?: 'public' | 'private';
  isPersonalGroup?: boolean;
  ownerId?: string;
  participants: string[];
  updatedAt?: string;
}

interface CloudflareStatusOverview {
  config: {
    r2Configured: boolean;
    workerConfigured: boolean;
    anyConfigured: boolean;
    r2Bucket: string;
    r2EndpointHost: string;
    workerHost: string;
  };
  isRunning: boolean;
  mediaStats: {
    total: number;
    backedUp: number;
    pending: number;
    totalBytes: number;
  };
  policy: {
    cf_auto_backup_enabled: boolean;
    cf_auto_backup_interval_hours: number;
    cf_mirror_media_on_upload: boolean;
  };
  history: Array<{
    id: string;
    mode: string;
    status: string;
    triggerType: string;
    snapshotKey: string;
    dbCounts: Record<string, number>;
    mediaBackedUp: number;
    mediaSkipped: number;
    totalBytes: number;
    checksumSha256: string;
    errorMessage: string;
    createdAt: string;
    completedAt: string | null;
  }>;
}

interface CloudflareTestDiag {
  r2: { configured: boolean; ok: boolean; message: string; snapshotCount?: number };
  worker: { configured: boolean; ok: boolean; message: string };
}

interface CloudflareSnapshotItem {
  key: string;
  size: number;
  lastModified: string;
  source: string;
}

export const AdminDashboard: React.FC = () => {
  const { user } = useAuth();
  const [subTab, setSubTab] = useState<'overview' | 'users' | 'groups' | 'cloudflare'>('overview');

  const [stats, setStats] = useState<AdminStats | null>(null);
  const [settings, setSettings] = useState<AdminSettings>({
    allow_registration: true,
    max_upload_mb: 25,
    site_announcement: '',
    maintenance_mode: false
  });
  const [usersList, setUsersList] = useState<AdminUserRow[]>([]);
  const [groupsList, setGroupsList] = useState<AdminGroupRow[]>([]);
  const [cfOverview, setCfOverview] = useState<CloudflareStatusOverview | null>(null);
  const [cfTestDiag, setCfTestDiag] = useState<CloudflareTestDiag | null>(null);
  const [cfSnapshots, setCfSnapshots] = useState<CloudflareSnapshotItem[]>([]);
  const [cfPolicy, setCfPolicy] = useState({
    cf_auto_backup_enabled: false,
    cf_auto_backup_interval_hours: 6,
    cf_mirror_media_on_upload: true
  });
  const [cfBusy, setCfBusy] = useState<'test' | 'backup' | 'policy' | 'restore' | 'export' | null>(null);
  const [confirmRestoreKey, setConfirmRestoreKey] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [confirmDeleteUserId, setConfirmDeleteUserId] = useState<string | null>(null);
  const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<string | null>(null);
  const [issuedResetToken, setIssuedResetToken] = useState<{
    uid: string;
    email: string;
    token: string;
    expiresAt: string;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const flashNotice = (msg: string) => {
    setNoticeMsg(msg);
    setTimeout(() => setNoticeMsg(prev => (prev === msg ? null : prev)), 3500);
  };

  const loadAdminData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {

      const [overviewRes, usersRes, groupsRes, cfRes] = await Promise.all([
        apiFetch('/api/admin/overview'),
        apiFetch('/api/admin/users'),
        apiFetch('/api/admin/groups'),
        apiFetch('/api/admin/cloudflare/status')
      ]);

      const overviewData = await overviewRes.json();
      if (!overviewRes.ok) throw new Error(overviewData?.error || 'Admin access denied.');
      setStats(overviewData.stats || null);
      if (overviewData.settings) {
        setSettings({
          allow_registration: overviewData.settings.allow_registration !== false,
          max_upload_mb: Number(overviewData.settings.max_upload_mb || 25),
          site_announcement: String(overviewData.settings.site_announcement || ''),
          maintenance_mode: Boolean(overviewData.settings.maintenance_mode)
        });
      }

      if (usersRes.ok) {
        const uData = await usersRes.json();
        setUsersList(Array.isArray(uData.users) ? uData.users : []);
      }
      if (groupsRes.ok) {
        const gData = await groupsRes.json();
        setGroupsList(Array.isArray(gData.groups) ? gData.groups : []);
      }
      if (cfRes.ok) {
        const cfData = (await cfRes.json()) as CloudflareStatusOverview;
        setCfOverview(cfData);
        if (cfData.policy) {
          setCfPolicy({
            cf_auto_backup_enabled: Boolean(cfData.policy.cf_auto_backup_enabled),
            cf_auto_backup_interval_hours: Number(cfData.policy.cf_auto_backup_interval_hours || 6),
            cf_mirror_media_on_upload: cfData.policy.cf_mirror_media_on_upload !== false
          });
        }
        if (cfData.config?.anyConfigured) {
          const snapRes = await apiFetch('/api/admin/cloudflare/snapshots');
          if (snapRes.ok) {
            const snapData = await snapRes.json();
            setCfSnapshots(Array.isArray(snapData.snapshots) ? snapData.snapshots : []);
          }
        }
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load admin console.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAdminData();
  }, [loadAdminData]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify(settings)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not save settings.');
      if (data.settings) setSettings(data.settings);
      flashNotice('Cloudflare platform settings saved.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handlePatchUser = async (
    uid: string,
    payload: { role?: 'admin' | 'member'; isBanned?: boolean; unlockPin?: boolean; resetPin?: boolean },
    successText: string
  ) => {
    setBusyId(uid);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/admin/users/${encodeURIComponent(uid)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Action failed.');
      setUsersList(prev => prev.map(u => (u.uid === uid ? { ...u, ...data.user } : u)));
      flashNotice(successText);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update user.');
    } finally {
      setBusyId(null);
    }
  };

  const handleGenerateResetToken = async (uid: string, username?: string) => {
    setBusyId(uid);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/admin/users/${encodeURIComponent(uid)}/reset-token`, {
        method: 'POST'
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not issue reset token.');
      setIssuedResetToken({
        uid,
        email: data.email || username || uid,
        token: data.resetToken,
        expiresAt: data.expiresAt
      });
      flashNotice(`Generated 30-minute recovery reset token for @${username || uid}.`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to issue reset token.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteUser = async (uid: string) => {
    setBusyId(uid);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/admin/users/${encodeURIComponent(uid)}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to delete user.');
      setUsersList(prev => prev.filter(u => u.uid !== uid));
      setConfirmDeleteUserId(null);
      flashNotice('User account and R2 media removed.');
      void loadAdminData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not delete user.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteGroup = async (groupId: string) => {
    setBusyId(groupId);
    setErrorMsg(null);
    try {
      const res = await apiFetch(`/api/admin/groups/${encodeURIComponent(groupId)}`, {
        method: 'DELETE'
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to delete group.');
      setGroupsList(prev => prev.filter(g => g.id !== groupId));
      setConfirmDeleteGroupId(null);
      flashNotice('Group deleted from Cloudflare D1.');
      void loadAdminData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not delete group.');
    } finally {
      setBusyId(null);
    }
  };

  const handleTestCloudflare = async () => {
    setCfBusy('test');
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/admin/cloudflare/test', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Connection test failed.');
      setCfTestDiag(data);
      flashNotice('Cloudflare connection diagnostics updated.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Cloudflare test failed.');
    } finally {
      setCfBusy(null);
    }
  };

  const handleRunCompleteCloudflareBackup = async () => {
    setCfBusy('backup');
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/admin/cloudflare/backup-all', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Complete Cloudflare backup failed.');
      const run = data.backup;
      flashNotice(
        `Complete backup pushed to Cloudflare (${run?.mediaBackedUp || 0} new media files · ${Object.values(
          (run?.dbCounts || {}) as Record<string, number>
        ).reduce((a, b) => a + b, 0)} database rows).`
      );
      await loadAdminData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Complete Cloudflare backup failed.');
    } finally {
      setCfBusy(null);
    }
  };

  const handleSaveCloudflarePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setCfBusy('policy');
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/admin/cloudflare/settings', {
        method: 'PATCH',
        body: JSON.stringify(cfPolicy)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to save backup schedule.');
      if (data.policy) setCfPolicy(data.policy);
      flashNotice('Cloudflare auto-backup & live media mirroring policy saved.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save backup schedule.');
    } finally {
      setCfBusy(null);
    }
  };

  const handleRestoreSnapshot = async (snapshotKey: string) => {
    setCfBusy('restore');
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/admin/cloudflare/restore', {
        method: 'POST',
        body: JSON.stringify({ snapshotKey })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Restore failed.');
      setConfirmRestoreKey(null);
      flashNotice(`Restored snapshot ${snapshotKey} (${data.restoredMediaCount || 0} media files recovered).`);
      await loadAdminData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Cloudflare restore failed.');
    } finally {
      setCfBusy(null);
    }
  };

  const handleExportArchiveDownload = async () => {
    setCfBusy('export');
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/admin/cloudflare/export-archive');
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error || 'Could not export archive.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `errorex-complete-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      flashNotice('Portable backup JSON archive downloaded.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to export backup archive.');
    } finally {
      setCfBusy(null);
    }
  };

  const formatBytes = (bytes: number) => {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  const filteredUsers = usersList.filter(u => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return (
      u.displayName?.toLowerCase().includes(q) ||
      u.username?.toLowerCase().includes(q) ||
      (u.email || '').toLowerCase().includes(q)
    );
  });

  const filteredGroups = groupsList.filter(g => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return (g.groupName || '').toLowerCase().includes(q) || g.id.toLowerCase().includes(q);
  });

  return (
    <div className="flex-1 h-full overflow-y-auto bg-[var(--bg-window)] p-3 sm:p-6">
      <div className="max-w-5xl mx-auto space-y-4">
        {/* Branded ERROREX Admin Header */}
        <div className="p-4 sm:p-5 rounded-3xl bg-[var(--bg-card)] border border-[var(--accent-border)] gold-glow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <CrownLogo size="md" showWordmark={false} />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base sm:text-lg font-display font-bold gold-gradient-text">
                  ERROREX Admin Console
                </h1>
                <span className="px-2 py-0.5 rounded-full bg-[var(--accent-surface)] border border-[var(--accent-primary)]/40 text-[10px] font-mono uppercase text-[var(--accent-primary)]">
                  Cloudflare Native
                </span>
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                Edge-enforced moderation, Cloudflare Workers, D1, R2 &amp; Durable Objects metrics, PIN &amp; account recovery
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadAdminData()}
            disabled={loading}
            className="min-h-[38px] px-3.5 py-2 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-semibold text-[var(--text-main)] flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[var(--accent-primary)] ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {errorMsg && (
          <div className="p-3.5 rounded-2xl bg-rose-500/10 border border-rose-500/35 text-rose-400 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {noticeMsg && (
          <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/35 text-emerald-400 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{noticeMsg}</span>
          </div>
        )}

        {issuedResetToken && (
          <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/35 text-amber-300 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="space-y-0.5 min-w-0">
              <p className="font-bold">One-Time Account Reset Token ({issuedResetToken.email})</p>
              <p className="font-mono text-[11px] break-all select-all">{issuedResetToken.token}</p>
              <p className="text-[10px] opacity-80">
                Expires {new Date(issuedResetToken.expiresAt).toLocaleTimeString()} · Share directly with the user for Sign-In recovery
              </p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(issuedResetToken.token).catch(() => {});
                  flashNotice('Reset token copied to clipboard.');
                }}
                className="px-3 py-1.5 rounded-xl bg-amber-500 text-black font-bold text-[11px] cursor-pointer"
              >
                Copy Token
              </button>
              <button
                type="button"
                onClick={() => setIssuedResetToken(null)}
                className="px-2.5 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] text-[11px] cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Sub-navigation Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 p-1 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)]">
            {[
              { id: 'overview' as const, label: 'Overview & Settings', icon: Settings },
              { id: 'users' as const, label: `Members (${usersList.length})`, icon: Users },
              { id: 'groups' as const, label: `Groups (${groupsList.length})`, icon: Sparkles },
              { id: 'cloudflare' as const, label: 'Cloudflare Backup', icon: Cloud }
            ].map(tab => {
              const Icon = tab.icon;
              const active = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-[var(--accent-primary)] text-black shadow-sm'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          {(subTab === 'users' || subTab === 'groups') && (
            <div className="relative flex-1 min-w-[200px] max-w-xs">
              <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                placeholder={subTab === 'users' ? 'Search name, @handle, email...' : 'Search group name...'}
                className="w-full pl-8 pr-3 py-2 text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
              />
            </div>
          )}
        </div>

        {/* OVERVIEW & SETTINGS */}
        {subTab === 'overview' && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                {
                  label: 'Total Members',
                  value: stats?.totalUsers ?? 0,
                  sub: `${stats?.onlineUsers ?? 0} online · ${stats?.adminUsers ?? 0} admin`,
                  icon: Users
                },
                {
                  label: 'Messages Stored',
                  value: stats?.totalMessages ?? 0,
                  sub: `${stats?.totalConversations ?? 0} chats total`,
                  icon: MessageSquare
                },
                {
                  label: 'Groups & Statuses',
                  value: stats?.totalGroups ?? 0,
                  sub: `${stats?.publicGroups ?? 0} public · ${stats?.activeStatuses ?? 0} live stories`,
                  icon: Sparkles
                },
                {
                  label: 'Disk Media Storage',
                  value: formatBytes(stats?.mediaTotalBytes ?? 0),
                  sub: `${stats?.mediaFilesCount ?? 0} uploaded files`,
                  icon: HardDrive
                }
              ].map(card => {
                const Icon = card.icon;
                return (
                  <div
                    key={card.label}
                    className="p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-1.5"
                  >
                    <div className="flex items-center justify-between text-[var(--text-muted)]">
                      <span className="text-[11px] font-semibold uppercase tracking-wider">{card.label}</span>
                      <Icon className="w-4 h-4 text-[var(--accent-primary)]" />
                    </div>
                    <p className="text-xl font-display font-bold text-[var(--text-main)]">{card.value}</p>
                    <p className="text-[11px] text-[var(--text-muted)]">{card.sub}</p>
                  </div>
                );
              })}
            </div>

            <form
              onSubmit={handleSaveSettings}
              className="p-4 sm:p-5 rounded-3xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-4"
            >
              <div className="flex items-center gap-2 pb-2 border-b border-neutral-200 dark:border-white/5">
                <ShieldCheck className="w-4 h-4 text-[var(--accent-primary)]" />
                <h2 className="text-sm font-bold text-[var(--text-main)]">Server Policy &amp; Runtime Configuration</h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="p-3.5 rounded-2xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] flex items-center justify-between gap-3 cursor-pointer">
                  <div>
                    <p className="text-xs font-bold text-[var(--text-main)]">Allow New Registrations</p>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Turn off to make this VPS invite/admin-only
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.allow_registration}
                    onChange={e => setSettings(s => ({ ...s, allow_registration: e.target.checked }))}
                    className="w-4 h-4 accent-[var(--accent-primary)] cursor-pointer"
                  />
                </label>

                <label className="p-3.5 rounded-2xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] flex items-center justify-between gap-3 cursor-pointer">
                  <div>
                    <p className="text-xs font-bold text-[var(--text-main)]">Maintenance Mode</p>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Blocks non-admin logins during server maintenance
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.maintenance_mode}
                    onChange={e => setSettings(s => ({ ...s, maintenance_mode: e.target.checked }))}
                    className="w-4 h-4 accent-rose-500 cursor-pointer"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-[var(--text-muted)] mb-1">
                    Max Upload Size (MB)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={settings.max_upload_mb}
                    onChange={e =>
                      setSettings(s => ({
                        ...s,
                        max_upload_mb: Math.max(1, Math.min(100, Number(e.target.value) || 25))
                      }))
                    }
                    className="w-full px-3 py-2 text-xs font-mono rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-[var(--text-muted)] mb-1">
                    Server Announcement Banner (optional)
                  </label>
                  <input
                    type="text"
                    maxLength={300}
                    value={settings.site_announcement}
                    onChange={e => setSettings(s => ({ ...s, site_announcement: e.target.value }))}
                    placeholder="e.g. Scheduled backup nightly at 03:00 UTC"
                    className="w-full px-3 py-2 text-xs rounded-xl bg-[var(--input-bg)] border border-[var(--input-border)] focus:border-[var(--accent-primary)] text-[var(--text-main)] focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="min-h-[40px] px-5 py-2 rounded-xl gold-button-accent text-xs font-bold text-black flex items-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{savingSettings ? 'Saving...' : 'Save Server Policy'}</span>
                </button>
              </div>
            </form>
          </div>
        )}

        {/* USERS MANAGEMENT */}
        {subTab === 'users' && (
          <div className="space-y-2.5">
            {filteredUsers.length === 0 ? (
              <div className="p-8 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-center text-xs text-[var(--text-muted)]">
                No matching members found.
              </div>
            ) : (
              filteredUsers.map(member => {
                const isSelf = member.uid === user?.uid;
                const isBusy = busyId === member.uid;
                return (
                  <div
                    key={member.uid}
                    className="p-3.5 sm:p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-11 h-11 rounded-full bg-[var(--accent-surface)] border border-[var(--accent-border)] flex items-center justify-center font-bold text-sm text-[var(--accent-primary)] overflow-hidden shrink-0">
                        {member.photoURL ? (
                          <img src={member.photoURL} alt={member.displayName} className="w-full h-full object-cover" />
                        ) : (
                          (member.displayName || 'U').slice(0, 1).toUpperCase()
                        )}
                      </div>
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <p className="text-xs font-bold text-[var(--text-main)] truncate">{member.displayName}</p>
                          {member.role === 'admin' && (
                            <span className="px-2 py-0.5 rounded-full bg-[var(--accent-surface)] border border-[var(--accent-primary)]/40 text-[10px] font-bold text-[var(--accent-primary)] inline-flex items-center gap-1">
                              <Crown className="w-3 h-3" />
                              Admin
                            </span>
                          )}
                          {member.isBanned && (
                            <span className="px-2 py-0.5 rounded-full bg-rose-500/15 border border-rose-500/40 text-[10px] font-bold text-rose-400">
                              Banned
                            </span>
                          )}
                          {member.isPinLocked && (
                            <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-[10px] font-bold text-amber-400">
                              PIN Locked
                            </span>
                          )}
                          {isSelf && (
                            <span className="text-[10px] font-mono text-emerald-400">(You)</span>
                          )}
                        </div>
                        <p className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                          @{member.username} · {member.email || member.uid}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {!isSelf && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            handlePatchUser(
                              member.uid,
                              { role: member.role === 'admin' ? 'member' : 'admin' },
                              member.role === 'admin'
                                ? `Demoted @${member.username} to member.`
                                : `Promoted @${member.username} to Admin.`
                            )
                          }
                          className="px-2.5 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--text-main)] cursor-pointer disabled:opacity-50"
                        >
                          {member.role === 'admin' ? 'Demote Member' : 'Make Admin'}
                        </button>
                      )}

                      {member.isPinLocked && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            handlePatchUser(member.uid, { unlockPin: true }, `Unlocked PIN cooldown for @${member.username}.`)
                          }
                          className="px-2.5 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/40 text-[11px] font-semibold text-amber-400 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <Unlock className="w-3 h-3" />
                          <span>Unlock PIN</span>
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          handlePatchUser(
                            member.uid,
                            { resetPin: true },
                            `Cleared 8-digit PIN for @${member.username}; they will set a new PIN on next sign-in.`
                          )
                        }
                        className="px-2.5 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--text-main)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <KeyRound className="w-3 h-3 text-[var(--accent-primary)]" />
                        <span>Reset PIN</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleGenerateResetToken(member.uid, member.username)}
                        className="px-2.5 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--text-main)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <ShieldCheck className="w-3 h-3 text-amber-400" />
                        <span>Reset Token</span>
                      </button>

                      {!isSelf && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            handlePatchUser(
                              member.uid,
                              { isBanned: !member.isBanned },
                              member.isBanned ? `Unbanned @${member.username}.` : `Banned @${member.username}.`
                            )
                          }
                          className={`px-2.5 py-1.5 rounded-xl border text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 ${
                            member.isBanned
                              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-400'
                              : 'bg-rose-500/10 border-rose-500/35 text-rose-400'
                          }`}
                        >
                          <Ban className="w-3 h-3" />
                          <span>{member.isBanned ? 'Unban' : 'Ban'}</span>
                        </button>
                      )}

                      {!isSelf &&
                        (confirmDeleteUserId === member.uid ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDeleteUser(member.uid)}
                              className="px-2.5 py-1.5 rounded-xl bg-rose-600 text-white text-[11px] font-bold cursor-pointer"
                            >
                              Confirm Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteUserId(null)}
                              className="px-2 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] text-[11px] text-[var(--text-muted)] cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDeleteUserId(member.uid)}
                            className="px-2.5 py-1.5 rounded-xl bg-rose-500/10 border border-rose-500/35 hover:bg-rose-600 hover:text-white text-rose-400 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Delete</span>
                          </button>
                        ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* GROUPS MANAGEMENT */}
        {subTab === 'groups' && (
          <div className="space-y-2.5">
            {filteredGroups.length === 0 ? (
              <div className="p-8 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] text-center text-xs text-[var(--text-muted)]">
                No groups created yet.
              </div>
            ) : (
              filteredGroups.map(group => {
                const isBusy = busyId === group.id;
                const isPublic = group.groupVisibility === 'public';
                return (
                  <div
                    key={group.id}
                    className="p-3.5 sm:p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-11 h-11 rounded-full bg-[var(--accent-surface)] border border-[var(--accent-border)] flex items-center justify-center font-bold text-sm text-[var(--accent-primary)] overflow-hidden shrink-0">
                        {group.groupPhoto ? (
                          <img src={group.groupPhoto} alt={group.groupName} className="w-full h-full object-cover" />
                        ) : (
                          (group.groupName || 'G').slice(0, 1).toUpperCase()
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <p className="text-xs font-bold text-[var(--text-main)] truncate">
                            {group.groupName || 'Unnamed Group'}
                          </p>
                          <span className="px-2 py-0.5 rounded-full bg-[var(--bg-sidebar)] border border-[var(--accent-border)] text-[10px] font-semibold inline-flex items-center gap-1 text-[var(--accent-primary)]">
                            {isPublic ? <Globe className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
                            {isPublic ? 'Public' : group.isPersonalGroup ? 'Personal' : 'Private'}
                          </span>
                        </div>
                        <p className="text-[11px] text-[var(--text-muted)] truncate">
                          {(group.participants || []).length} members · ID: {group.id}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {confirmDeleteGroupId === group.id ? (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleDeleteGroup(group.id)}
                            className="px-3 py-1.5 rounded-xl bg-rose-600 text-white text-[11px] font-bold cursor-pointer"
                          >
                            Confirm Delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteGroupId(null)}
                            className="px-2.5 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] text-[11px] text-[var(--text-muted)] cursor-pointer"
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmDeleteGroupId(group.id)}
                          className="px-3 py-1.5 rounded-xl bg-rose-500/10 border border-rose-500/35 hover:bg-rose-600 hover:text-white text-rose-400 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Delete Group</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* CLOUDFLARE COMPLETE BACKUP */}
        {subTab === 'cloudflare' && (
          <div className="space-y-4">
            {/* Summary Metrics */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-1.5">
                <div className="flex items-center justify-between text-[var(--text-muted)]">
                  <span className="text-[11px] font-semibold">Cloudflare R2 Storage</span>
                  <Cloud className="w-4 h-4 text-[var(--accent-primary)]" />
                </div>
                <p className="text-sm font-bold text-[var(--text-main)] flex items-center gap-1.5">
                  {cfOverview?.config.r2Configured ? (
                    <>
                      <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>Configured ({cfOverview.config.r2Bucket})</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-4 h-4 text-amber-500 shrink-0" />
                      <span>Credentials Pending</span>
                    </>
                  )}
                </p>
                <p className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                  {cfOverview?.config.r2EndpointHost || 'Set CF_ACCOUNT_ID & CF_R2_BUCKET in .env'}
                </p>
              </div>

              <div className="p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-1.5">
                <div className="flex items-center justify-between text-[var(--text-muted)]">
                  <span className="text-[11px] font-semibold">Cloudflare Worker (D1 + R2)</span>
                  <Database className="w-4 h-4 text-[var(--accent-primary)]" />
                </div>
                <p className="text-sm font-bold text-[var(--text-main)] flex items-center gap-1.5">
                  {cfOverview?.config.workerConfigured ? (
                    <>
                      <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                      <span>Connected</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-4 h-4 text-amber-500 shrink-0" />
                      <span>Optional Worker Pending</span>
                    </>
                  )}
                </p>
                <p className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                  {cfOverview?.config.workerHost || 'Deploy /cloudflare worker & set CF_WORKER_URL'}
                </p>
              </div>

              <div className="p-4 rounded-2xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-1.5">
                <div className="flex items-center justify-between text-[var(--text-muted)]">
                  <span className="text-[11px] font-semibold">Media Objects Mirrored</span>
                  <HardDrive className="w-4 h-4 text-[var(--accent-primary)]" />
                </div>
                <p className="text-xl font-display font-bold tabular-nums text-[var(--text-main)]">
                  {cfOverview?.mediaStats.backedUp ?? 0} / {cfOverview?.mediaStats.total ?? 0}
                </p>
                <p className="text-[11px] font-mono tabular-nums text-[var(--text-muted)]">
                  {cfOverview?.mediaStats.pending ?? 0} pending · {formatBytes(cfOverview?.mediaStats.totalBytes ?? 0)}
                </p>
              </div>
            </div>

            {/* Action Toolbar */}
            <div className="p-4 sm:p-5 rounded-3xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-[var(--text-main)]">Complete Backup Actions</h2>
                  <p className="text-xs text-[var(--text-muted)]">
                    Backs up all users, messages, groups, friends, 24h statuses, settings, and every uploaded media file to Cloudflare.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={cfBusy !== null}
                    onClick={handleTestCloudflare}
                    className="min-h-[40px] px-4 py-2 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 text-[var(--accent-primary)] ${cfBusy === 'test' ? 'animate-spin' : ''}`} />
                    <span>{cfBusy === 'test' ? 'Testing...' : 'Test Connection'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={cfBusy !== null}
                    onClick={handleExportArchiveDownload}
                    className="min-h-[40px] px-4 py-2 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                    <span>{cfBusy === 'export' ? 'Exporting...' : 'Download JSON Archive'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={cfBusy !== null || !cfOverview?.config.anyConfigured}
                    onClick={handleRunCompleteCloudflareBackup}
                    className="min-h-[40px] px-4 py-2 rounded-xl gold-button-accent text-xs font-bold text-black inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Cloud className="w-3.5 h-3.5" />
                    <span>{cfBusy === 'backup' ? 'Backing Up...' : 'Backup All to Cloudflare'}</span>
                  </button>
                </div>
              </div>

              {cfTestDiag && (
                <div className="pt-3 border-t border-neutral-200 dark:border-white/5 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="flex items-start gap-2">
                    {cfTestDiag.r2.ok ? (
                      <Check className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
                    )}
                    <div>
                      <p className="font-semibold text-[var(--text-main)]">Direct R2 Bucket Check</p>
                      <p className="text-[11px] text-[var(--text-muted)]">{cfTestDiag.r2.message}</p>
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    {cfTestDiag.worker.ok ? (
                      <Check className="w-4 h-4 text-emerald-500 mt-0.5 shrink-0" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
                    )}
                    <div>
                      <p className="font-semibold text-[var(--text-main)]">Cloudflare Worker (D1 + R2) Check</p>
                      <p className="text-[11px] text-[var(--text-muted)]">{cfTestDiag.worker.message}</p>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Auto-Backup Schedule & Live Media Mirroring */}
            <form
              onSubmit={handleSaveCloudflarePolicy}
              className="p-4 sm:p-5 rounded-3xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-4"
            >
              <h3 className="text-sm font-bold text-[var(--text-main)] pb-2 border-b border-neutral-200 dark:border-white/5">
                Automatic Backup &amp; Media Sync Policy
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="p-3.5 rounded-2xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] flex items-center justify-between gap-3 cursor-pointer">
                  <div>
                    <p className="text-xs font-bold text-[var(--text-main)]">Scheduled Auto-Backup</p>
                    <p className="text-[11px] text-[var(--text-muted)]">Push full snapshots automatically</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={cfPolicy.cf_auto_backup_enabled}
                    onChange={e => setCfPolicy(p => ({ ...p, cf_auto_backup_enabled: e.target.checked }))}
                    className="w-4 h-4 accent-[var(--accent-primary)] cursor-pointer"
                  />
                </label>

                <label className="p-3.5 rounded-2xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] flex items-center justify-between gap-3 cursor-pointer">
                  <div>
                    <p className="text-xs font-bold text-[var(--text-main)]">Live Media R2 Mirror</p>
                    <p className="text-[11px] text-[var(--text-muted)]">Mirror uploads to Cloudflare immediately</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={cfPolicy.cf_mirror_media_on_upload}
                    onChange={e => setCfPolicy(p => ({ ...p, cf_mirror_media_on_upload: e.target.checked }))}
                    className="w-4 h-4 accent-[var(--accent-primary)] cursor-pointer"
                  />
                </label>

                <div className="p-3.5 rounded-2xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)]">
                  <label className="block text-xs font-bold text-[var(--text-main)] mb-1">
                    Interval (Hours)
                  </label>
                  <select
                    value={cfPolicy.cf_auto_backup_interval_hours}
                    onChange={e =>
                      setCfPolicy(p => ({ ...p, cf_auto_backup_interval_hours: Number(e.target.value) || 6 }))
                    }
                    className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg bg-[var(--input-bg)] border border-[var(--input-border)] text-[var(--text-main)]"
                  >
                    <option value={1}>Every 1 Hour</option>
                    <option value={6}>Every 6 Hours</option>
                    <option value={12}>Every 12 Hours</option>
                    <option value={24}>Every 24 Hours</option>
                    <option value={168}>Weekly (168 Hours)</option>
                  </select>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={cfBusy !== null}
                  className="min-h-[40px] px-4 py-2 rounded-xl gold-button-accent text-xs font-bold text-black inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{cfBusy === 'policy' ? 'Saving...' : 'Save Backup Policy'}</span>
                </button>
              </div>
            </form>

            {/* Remote Cloudflare Snapshots (One-Click Restore) */}
            <div className="p-4 sm:p-5 rounded-3xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-3">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-neutral-200 dark:border-white/5">
                <h3 className="text-sm font-bold text-[var(--text-main)]">
                  Cloudflare Remote Snapshots ({cfSnapshots.length})
                </h3>
                <span className="text-[11px] font-mono text-[var(--text-muted)]">
                  R2 snapshots/ + Worker D1
                </span>
              </div>

              {cfSnapshots.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)] py-3">
                  {cfOverview?.config.anyConfigured
                    ? 'No snapshots uploaded to Cloudflare yet. Run "Backup All to Cloudflare" above to create the first full backup.'
                    : 'Configure CF_ACCOUNT_ID + CF_R2_BUCKET + R2 keys or CF_WORKER_URL + CF_BACKUP_TOKEN in your server .env to sync snapshots with Cloudflare.'}
                </p>
              ) : (
                <div className="divide-y divide-neutral-200 dark:divide-white/5">
                  {cfSnapshots.map(snap => (
                    <div key={snap.key} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-mono font-semibold text-[var(--text-main)] truncate">{snap.key}</p>
                        <p className="text-[11px] font-mono tabular-nums text-[var(--text-muted)]">
                          {formatBytes(snap.size)} · {snap.source.toUpperCase()} · {snap.lastModified ? new Date(snap.lastModified).toLocaleString() : '—'}
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {confirmRestoreKey === snap.key ? (
                          <>
                            <button
                              type="button"
                              disabled={cfBusy !== null}
                              onClick={() => handleRestoreSnapshot(snap.key)}
                              className="px-3 py-1.5 rounded-xl bg-rose-600 text-white text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                            >
                              {cfBusy === 'restore' ? 'Restoring...' : 'Confirm Restore'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRestoreKey(null)}
                              className="px-2.5 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] text-[11px] text-[var(--text-muted)] cursor-pointer whitespace-nowrap shrink-0"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={cfBusy !== null}
                            onClick={() => setConfirmRestoreKey(snap.key)}
                            className="px-3 py-1.5 rounded-xl bg-[var(--bg-sidebar)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[11px] font-semibold text-[var(--text-main)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                          >
                            <RotateCcw className="w-3 h-3 text-[var(--accent-primary)]" />
                            <span>Restore</span>
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Local Backup Run Audit Log */}
            <div className="p-4 sm:p-5 rounded-3xl bg-[var(--bg-card)] border border-[var(--accent-border)] space-y-3">
              <h3 className="text-sm font-bold text-[var(--text-main)] pb-2 border-b border-neutral-200 dark:border-white/5">
                Backup Run History ({cfOverview?.history.length ?? 0})
              </h3>
              {!cfOverview?.history.length ? (
                <p className="text-xs text-[var(--text-muted)] py-2">No Cloudflare backup runs recorded yet.</p>
              ) : (
                <div className="divide-y divide-neutral-200 dark:divide-white/5">
                  {cfOverview.history.map(run => (
                    <div key={run.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-semibold text-[var(--text-main)] capitalize">{run.status}</span>
                          <span className="text-[var(--text-muted)]">·</span>
                          <span className="font-mono text-[11px] text-[var(--text-muted)]">{run.mode}</span>
                          <span className="text-[var(--text-muted)]">·</span>
                          <span className="text-[11px] text-[var(--text-muted)] capitalize">{run.triggerType}</span>
                        </div>
                        <p className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                          {run.snapshotKey || run.errorMessage || 'Pending'}
                        </p>
                      </div>
                      <div className="text-left sm:text-right font-mono tabular-nums text-[11px] text-[var(--text-muted)] shrink-0">
                        <p>
                          {run.mediaBackedUp} media · {formatBytes(run.totalBytes)}
                        </p>
                        <p>{run.createdAt ? new Date(run.createdAt).toLocaleString() : ''}</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
