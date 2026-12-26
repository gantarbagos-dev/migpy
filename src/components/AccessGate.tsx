import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type { UiThemeTokens } from '../lib/themes';
import {
  AccessApiError,
  createAccessUser,
  deleteAccessDevice,
  deleteAccessUser,
  fetchAccessStatus,
  fetchAdminOverview,
  getClientDeviceInfo,
  getCustomLicenseServerUrl,
  getInMemoryAdminToken,
  loginAdminPanel,
  loginWithAccessCredentials,
  logoutAdminPanel,
  resolveLicenseServerUrl,
  setCustomLicenseServerUrl,
  setupFirstAdminPassword,
  updateAccessDevice,
  updateAccessUser,
  updateDeviceLockEnabled,
  type AccessDeviceRecord,
  type AccessUserPublic,
} from '../lib/accessClient';

export interface BlockedAccessNotice {
  code: 'DEVICE_PENDING' | 'DEVICE_BLOCKED' | 'DEVICE_BOUND_OTHER' | 'USER_DISABLED' | 'USER_REMOVED';
  message: string;
  deviceId: string;
}

interface AdminPanelModalProps {
  theme: UiThemeTokens;
  onClose: () => void;
  onNotify?: (type: 'success' | 'error', message: string) => void;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export const AdminPanelModal: React.FC<AdminPanelModalProps> = memo(
  ({ theme, onClose, onNotify }) => {
    const [loadingStatus, setLoadingStatus] = useState(true);
    const [adminConfigured, setAdminConfigured] = useState(true);
    const [isAdminAuthed, setIsAdminAuthed] = useState(() => Boolean(getInMemoryAdminToken()));
    const [adminPassword, setAdminPassword] = useState('');
    const [adminConfirmPassword, setAdminConfirmPassword] = useState('');
    const [authError, setAuthError] = useState<string | null>(null);
    const [authBusy, setAuthBusy] = useState(false);

    const [activeSection, setActiveSection] = useState<'users' | 'devices'>('users');
    const [adminSource, setAdminSource] = useState<'env' | 'store'>('store');
    const [deviceLockEnabled, setDeviceLockEnabled] = useState(true);
    const [users, setUsers] = useState<AccessUserPublic[]>([]);
    const [devices, setDevices] = useState<AccessDeviceRecord[]>([]);
    const [loadingData, setLoadingData] = useState(false);
    const [panelMessage, setPanelMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(
      null
    );

    const [newUsername, setNewUsername] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [newBypassDevice, setNewBypassDevice] = useState(false);
    const [creatingUser, setCreatingUser] = useState(false);

    const [editingPassUser, setEditingPassUser] = useState<string | null>(null);
    const [replacementPass, setReplacementPass] = useState('');
    const [confirmDeleteUser, setConfirmDeleteUser] = useState<string | null>(null);
    const [confirmDeleteDevice, setConfirmDeleteDevice] = useState<string | null>(null);
    const [boundDrafts, setBoundDrafts] = useState<Record<string, string>>({});

    const flash = useCallback(
      (type: 'success' | 'error', text: string) => {
        setPanelMessage({ type, text });
        onNotify?.(type, text);
      },
      [onNotify]
    );

    const loadOverview = useCallback(async () => {
      setLoadingData(true);
      try {
        const overview = await fetchAdminOverview();
        setAdminSource(overview.adminSource);
        setDeviceLockEnabled(overview.deviceLockEnabled);
        setUsers(overview.users);
        setDevices(overview.devices);
        setBoundDrafts(() => {
          const next: Record<string, string> = {};
          for (const d of overview.devices) {
            next[d.deviceId] = d.boundUsername;
          }
          return next;
        });
      } catch (err) {
        if (err instanceof AccessApiError && err.status === 401) {
          setIsAdminAuthed(false);
          setAuthError('Sesi admin berakhir. Silakan masuk ulang.');
        } else {
          flash('error', (err as Error).message || 'Gagal memuat data admin.');
        }
      } finally {
        setLoadingData(false);
      }
    }, [flash]);

    useEffect(() => {
      let alive = true;
      setLoadingStatus(true);
      void fetchAccessStatus()
        .then((status) => {
          if (!alive) return;
          setAdminConfigured(status.adminConfigured);
          setDeviceLockEnabled(status.deviceLockEnabled);
          if (getInMemoryAdminToken()) {
            setIsAdminAuthed(true);
            void loadOverview();
          }
        })
        .catch((err) => {
          if (!alive) return;
          setAuthError((err as Error).message || 'Tidak dapat terhubung ke server.');
        })
        .finally(() => {
          if (alive) setLoadingStatus(false);
        });
      return () => {
        alive = false;
      };
    }, [loadOverview]);

    const handleAdminSetup = async (e: React.FormEvent) => {
      e.preventDefault();
      if (adminPassword.length < 6) {
        setAuthError('Password admin minimal 6 karakter.');
        return;
      }
      if (adminPassword !== adminConfirmPassword) {
        setAuthError('Konfirmasi password admin tidak sama.');
        return;
      }
      setAuthBusy(true);
      setAuthError(null);
      try {
        await setupFirstAdminPassword(adminPassword);
        setAdminPassword('');
        setAdminConfirmPassword('');
        setAdminConfigured(true);
        setIsAdminAuthed(true);
        await loadOverview();
        flash('success', 'Password admin berhasil dibuat.');
      } catch (err) {
        setAuthError((err as Error).message || 'Gagal membuat password admin.');
      } finally {
        setAuthBusy(false);
      }
    };

    const handleAdminLogin = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!adminPassword) {
        setAuthError('Masukkan password admin.');
        return;
      }
      setAuthBusy(true);
      setAuthError(null);
      try {
        await loginAdminPanel(adminPassword);
        setAdminPassword('');
        setIsAdminAuthed(true);
        await loadOverview();
      } catch (err) {
        if (err instanceof AccessApiError && err.code === 'ADMIN_NOT_CONFIGURED') {
          setAdminConfigured(false);
        }
        setAuthError((err as Error).message || 'Password admin salah.');
      } finally {
        setAuthBusy(false);
      }
    };

    const handleAdminLogout = async () => {
      await logoutAdminPanel();
      setIsAdminAuthed(false);
      setUsers([]);
      setDevices([]);
      setPanelMessage(null);
    };

    const handleToggleDeviceLock = async () => {
      try {
        const next = await updateDeviceLockEnabled(!deviceLockEnabled);
        setDeviceLockEnabled(next);
        flash('success', next ? 'Lock Device diaktifkan.' : 'Lock Device dinonaktifkan.');
      } catch (err) {
        flash('error', (err as Error).message || 'Gagal mengubah pengaturan.');
      }
    };

    const handleCreateUser = async (e: React.FormEvent) => {
      e.preventDefault();
      const uname = newUsername.trim().toLowerCase();
      if (!/^[a-z0-9._-]{2,32}$/.test(uname)) {
        flash('error', 'Username hanya boleh huruf kecil, angka, titik, _, atau - (2-32 karakter).');
        return;
      }
      if (newPassword.length < 4) {
        flash('error', 'Password user minimal 4 karakter.');
        return;
      }
      setCreatingUser(true);
      try {
        const created = await createAccessUser({
          username: uname,
          password: newPassword,
          enabled: true,
          bypassDeviceLock: newBypassDevice,
        });
        setUsers((prev) =>
          [...prev, created].sort((a, b) => a.username.localeCompare(b.username))
        );
        setNewUsername('');
        setNewPassword('');
        setNewBypassDevice(false);
        flash('success', `User "${created.username}" berhasil ditambahkan.`);
      } catch (err) {
        flash('error', (err as Error).message || 'Gagal menambah user.');
      } finally {
        setCreatingUser(false);
      }
    };

    const handleToggleUserEnabled = async (user: AccessUserPublic) => {
      try {
        const updated = await updateAccessUser(user.username, { enabled: !user.enabled });
        setUsers((prev) => prev.map((u) => (u.username === updated.username ? updated : u)));
        flash(
          'success',
          `User "${updated.username}" ${updated.enabled ? 'diaktifkan' : 'dinonaktifkan'}.`
        );
      } catch (err) {
        flash('error', (err as Error).message || 'Gagal mengubah status user.');
      }
    };

    const handleToggleUserBypass = async (user: AccessUserPublic) => {
      try {
        const updated = await updateAccessUser(user.username, {
          bypassDeviceLock: !user.bypassDeviceLock,
        });
        setUsers((prev) => prev.map((u) => (u.username === updated.username ? updated : u)));
        flash(
          'success',
          `Bypass device "${updated.username}" ${updated.bypassDeviceLock ? 'aktif' : 'nonaktif'}.`
        );
      } catch (err) {
        flash('error', (err as Error).message || 'Gagal mengubah bypass device.');
      }
    };

    const handleSaveUserPassword = async (username: string) => {
      if (replacementPass.length < 4) {
        flash('error', 'Password baru minimal 4 karakter.');
        return;
      }
      try {
        const updated = await updateAccessUser(username, { password: replacementPass });
        setUsers((prev) => prev.map((u) => (u.username === updated.username ? updated : u)));
        setEditingPassUser(null);
        setReplacementPass('');
        flash('success', `Password "${username}" berhasil diperbarui.`);
      } catch (err) {
        flash('error', (err as Error).message || 'Gagal mengubah password.');
      }
    };

    const handleDeleteUser = async (username: string) => {
      if (confirmDeleteUser !== username) {
        setConfirmDeleteUser(username);
        return;
      }
      try {
        await deleteAccessUser(username);
        setUsers((prev) => prev.filter((u) => u.username !== username));
        setConfirmDeleteUser(null);
        flash('success', `User "${username}" berhasil dihapus.`);
      } catch (err) {
        flash('error', (err as Error).message || 'Gagal menghapus user.');
      }
    };

    const handleUpdateDevice = async (
      deviceId: string,
      payload: { status?: 'pending' | 'approved' | 'blocked'; boundUsername?: string }
    ) => {
      try {
        const updated = await updateAccessDevice(deviceId, payload);
        setDevices((prev) => prev.map((d) => (d.deviceId === updated.deviceId ? updated : d)));
        setBoundDrafts((prev) => ({ ...prev, [updated.deviceId]: updated.boundUsername }));
        flash('success', `Perangkat "${updated.label}" diperbarui.`);
      } catch (err) {
        flash('error', (err as Error).message || 'Gagal memperbarui perangkat.');
      }
    };

    const handleDeleteDevice = async (deviceId: string) => {
      if (confirmDeleteDevice !== deviceId) {
        setConfirmDeleteDevice(deviceId);
        return;
      }
      try {
        await deleteAccessDevice(deviceId);
        setDevices((prev) => prev.filter((d) => d.deviceId !== deviceId));
        setConfirmDeleteDevice(null);
        flash('success', 'Data perangkat dihapus.');
      } catch (err) {
        flash('error', (err as Error).message || 'Gagal menghapus perangkat.');
      }
    };

    const pendingCount = useMemo(
      () => devices.filter((d) => d.status === 'pending').length,
      [devices]
    );

    return (
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-3 sm:p-4 backdrop-blur-sm">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-panel-title"
          className={`flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border shadow-2xl ${theme.cardBg} ${theme.cardBorder}`}
        >
          {/* Header */}
          <div className={`flex items-center justify-between gap-2 border-b px-4 py-3 ${theme.cardBorder}`}>
            <div className="flex items-center gap-2 min-w-0">
              <Shield className="h-4 w-4 shrink-0 text-[#D6F943]" />
              <h2
                id="admin-panel-title"
                className={`truncate text-sm font-extrabold uppercase tracking-wider ${theme.textPrimary}`}
              >
                Panel Admin Akses
              </h2>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {isAdminAuthed && (
                <>
                  <button
                    type="button"
                    onClick={() => void loadOverview()}
                    title="Muat ulang data"
                    className={`inline-flex h-8 w-8 items-center justify-center rounded-lg ${theme.darkBtn}`}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingData ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleAdminLogout()}
                    className={`inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-[10px] font-bold uppercase tracking-wider ${theme.darkBtn}`}
                  >
                    <LogOut className="h-3 w-3" />
                    <span>Keluar</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label="Tutup panel admin"
                className={`inline-flex h-8 w-8 items-center justify-center rounded-lg ${theme.darkBtn}`}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {loadingStatus ? (
              <p className={`py-8 text-center text-xs ${theme.textMuted}`}>
                Memeriksa status server admin...
              </p>
            ) : !isAdminAuthed ? (
              !adminConfigured ? (
                <form onSubmit={(e) => void handleAdminSetup(e)} className="mx-auto max-w-sm space-y-3 py-2">
                  <div className="space-y-1 text-center">
                    <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
                      <KeyRound className="h-5 w-5" />
                    </div>
                    <h3 className={`text-sm font-extrabold uppercase tracking-wider ${theme.textPrimary}`}>
                      Setup Password Admin
                    </h3>
                    <p className={`text-xs ${theme.textMuted}`}>
                      Buat password admin pertama kali untuk mengelola user dan perangkat tanpa update APK.
                    </p>
                  </div>
                  <input
                    type="password"
                    placeholder="Password admin (min. 6 karakter)"
                    autoComplete="new-password"
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    className={`h-10 w-full rounded-xl border px-3 text-sm outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                  />
                  <input
                    type="password"
                    placeholder="Konfirmasi password admin"
                    autoComplete="new-password"
                    value={adminConfirmPassword}
                    onChange={(e) => setAdminConfirmPassword(e.target.value)}
                    className={`h-10 w-full rounded-xl border px-3 text-sm outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                  />
                  {authError && <p className="text-xs font-medium text-rose-400">{authError}</p>}
                  <button
                    type="submit"
                    disabled={authBusy}
                    className={`h-10 w-full rounded-xl text-xs font-extrabold uppercase tracking-wider disabled:opacity-50 ${theme.limeBtn}`}
                  >
                    {authBusy ? 'MENYIMPAN...' : 'SIMPAN PASSWORD ADMIN'}
                  </button>
                </form>
              ) : (
                <form onSubmit={(e) => void handleAdminLogin(e)} className="mx-auto max-w-sm space-y-3 py-2">
                  <div className="space-y-1 text-center">
                    <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/10 text-sky-400">
                      <Lock className="h-5 w-5" />
                    </div>
                    <h3 className={`text-sm font-extrabold uppercase tracking-wider ${theme.textPrimary}`}>
                      Login Admin
                    </h3>
                    <p className={`text-xs ${theme.textMuted}`}>
                      Masukkan password admin untuk mengatur user, password, dan izin perangkat.
                    </p>
                  </div>
                  <input
                    type="password"
                    placeholder="Password admin"
                    autoComplete="current-password"
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    className={`h-10 w-full rounded-xl border px-3 text-sm outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                  />
                  {authError && <p className="text-xs font-medium text-rose-400">{authError}</p>}
                  <button
                    type="submit"
                    disabled={authBusy}
                    className={`h-10 w-full rounded-xl text-xs font-extrabold uppercase tracking-wider disabled:opacity-50 ${theme.limeBtn}`}
                  >
                    {authBusy ? 'MEMERIKSA...' : 'MASUK ADMIN'}
                  </button>
                </form>
              )
            ) : (
              <>
                {panelMessage && (
                  <div
                    role="status"
                    className={`rounded-xl border px-3 py-2 text-xs font-medium ${
                      panelMessage.type === 'success'
                        ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-400'
                        : 'border-rose-500/35 bg-rose-500/10 text-rose-400'
                    }`}
                  >
                    {panelMessage.text}
                  </div>
                )}

                {/* Lock Device global switch */}
                <div className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-3 ${theme.cardBorder}`}>
                  <div className="space-y-0.5">
                    <p className={`text-xs font-extrabold uppercase tracking-wider ${theme.textPrimary}`}>
                      Lock Device Global
                    </p>
                    <p className={`text-[11px] ${theme.textMuted}`}>
                      {deviceLockEnabled
                        ? 'Aktif — perangkat baru harus disetujui admin sebelum bisa masuk.'
                        : 'Nonaktif — semua perangkat bisa masuk selama username & password benar.'}
                      {adminSource === 'env' ? ' · Admin via .env' : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleToggleDeviceLock()}
                    className={`h-8 shrink-0 rounded-lg px-3 text-[11px] font-extrabold uppercase tracking-wider ${
                      deviceLockEnabled ? theme.emeraldBtn : theme.darkBtn
                    }`}
                  >
                    {deviceLockEnabled ? 'AKTIF' : 'NONAKTIF'}
                  </button>
                </div>

                {/* Section Switcher */}
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveSection('users')}
                    className={`flex h-9 items-center justify-center gap-1.5 rounded-xl text-xs font-extrabold uppercase tracking-wider ${
                      activeSection === 'users' ? theme.limeBtn : theme.darkBtn
                    }`}
                  >
                    <Users className="h-3.5 w-3.5" />
                    <span>USER ({users.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveSection('devices')}
                    className={`flex h-9 items-center justify-center gap-1.5 rounded-xl text-xs font-extrabold uppercase tracking-wider ${
                      activeSection === 'devices' ? theme.limeBtn : theme.darkBtn
                    }`}
                  >
                    <Smartphone className="h-3.5 w-3.5" />
                    <span>
                      DEVICE ({devices.length}
                      {pendingCount > 0 ? ` · ${pendingCount} baru` : ''})
                    </span>
                  </button>
                </div>

                {activeSection === 'users' ? (
                  <div className="space-y-4">
                    <form
                      onSubmit={(e) => void handleCreateUser(e)}
                      className={`rounded-xl border p-3.5 space-y-2.5 ${theme.cardBorder}`}
                    >
                      <p className={`flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider ${theme.textPrimary}`}>
                        <UserPlus className="h-3.5 w-3.5 text-[#D6F943]" />
                        <span>Tambah User Baru</span>
                      </p>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <input
                          type="text"
                          placeholder="Username (huruf kecil/angka)"
                          autoCapitalize="none"
                          autoComplete="off"
                          value={newUsername}
                          onChange={(e) => setNewUsername(e.target.value.toLowerCase().replace(/\s+/g, ''))}
                          className={`h-9 rounded-lg border px-3 text-xs outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                        />
                        <input
                          type="password"
                          placeholder="Password (min. 4 karakter)"
                          autoComplete="new-password"
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          className={`h-9 rounded-lg border px-3 text-xs outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                        />
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className={`inline-flex cursor-pointer items-center gap-2 text-xs ${theme.textMuted}`}>
                          <input
                            type="checkbox"
                            checked={newBypassDevice}
                            onChange={(e) => setNewBypassDevice(e.target.checked)}
                            className="h-4 w-4 accent-[#D6F943]"
                          />
                          <span>Bypass Lock Device</span>
                        </label>
                        <button
                          type="submit"
                          disabled={creatingUser}
                          className={`h-9 rounded-lg px-4 text-xs font-extrabold uppercase tracking-wider disabled:opacity-50 ${theme.limeBtn}`}
                        >
                          {creatingUser ? 'MENYIMPAN...' : 'TAMBAH USER'}
                        </button>
                      </div>
                    </form>

                    {users.length === 0 ? (
                      <p className={`py-6 text-center text-xs ${theme.textMuted}`}>
                        Belum ada user. Tambahkan user pertama di atas agar bisa login.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {users.map((user) => (
                          <div
                            key={user.username}
                            className={`rounded-xl border p-3 space-y-2 ${theme.cardBorder}`}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="min-w-0">
                                <p className={`truncate text-sm font-bold ${theme.textPrimary}`}>
                                  {user.username}
                                </p>
                                <p className={`text-[11px] ${theme.textMuted}`}>
                                  {user.enabled ? 'Aktif' : 'Nonaktif'}
                                  {' · '}
                                  {user.bypassDeviceLock ? 'Bypass Device' : 'Wajib Lock Device'}
                                </p>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => void handleToggleUserEnabled(user)}
                                  className={`h-7 rounded-lg px-2.5 text-[10px] font-bold uppercase tracking-wider ${
                                    user.enabled ? theme.emeraldBtn : theme.darkBtn
                                  }`}
                                >
                                  {user.enabled ? 'ON' : 'OFF'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleToggleUserBypass(user)}
                                  className={`h-7 rounded-lg px-2.5 text-[10px] font-bold uppercase tracking-wider ${theme.darkBtn}`}
                                >
                                  {user.bypassDeviceLock ? 'Cabut Bypass' : 'Bypass'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingPassUser(
                                      editingPassUser === user.username ? null : user.username
                                    );
                                    setReplacementPass('');
                                  }}
                                  className={`h-7 rounded-lg px-2.5 text-[10px] font-bold uppercase tracking-wider ${theme.darkBtn}`}
                                >
                                  Password
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteUser(user.username)}
                                  className={`inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[10px] font-bold uppercase tracking-wider ${
                                    confirmDeleteUser === user.username
                                      ? theme.coralBtn
                                      : theme.darkBtn
                                  }`}
                                >
                                  <Trash2 className="h-3 w-3" />
                                  <span>{confirmDeleteUser === user.username ? 'Yakin?' : 'Hapus'}</span>
                                </button>
                              </div>
                            </div>

                            {editingPassUser === user.username && (
                              <div className="flex flex-wrap gap-2 pt-1">
                                <input
                                  type="password"
                                  placeholder="Password baru (min. 4 karakter)"
                                  autoComplete="new-password"
                                  value={replacementPass}
                                  onChange={(e) => setReplacementPass(e.target.value)}
                                  className={`h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-xs outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleSaveUserPassword(user.username)}
                                  className={`h-8 rounded-lg px-3 text-[10px] font-extrabold uppercase tracking-wider ${theme.limeBtn}`}
                                >
                                  Simpan
                                </button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {devices.length === 0 ? (
                      <p className={`py-6 text-center text-xs ${theme.textMuted}`}>
                        Belum ada perangkat terdaftar. Perangkat otomatis muncul saat user mencoba login.
                      </p>
                    ) : (
                      devices.map((device) => (
                        <div
                          key={device.deviceId}
                          className={`rounded-xl border p-3 space-y-2.5 ${theme.cardBorder}`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 space-y-0.5">
                              <p className={`text-sm font-bold ${theme.textPrimary}`}>
                                {device.label}
                              </p>
                              <p className={`break-all font-mono text-[11px] ${theme.textMuted}`}>
                                {device.deviceId}
                              </p>
                              <p className={`text-[11px] ${theme.textMuted}`}>
                                {device.platform === 'android-apk' ? 'APK Android' : 'Web'}
                                {' · '}
                                User diminta: {device.requestedUsername}
                                {' · '}
                                Status:{' '}
                                <span
                                  className={
                                    device.status === 'approved'
                                      ? 'font-bold text-emerald-400'
                                      : device.status === 'blocked'
                                        ? 'font-bold text-rose-400'
                                        : 'font-bold text-amber-400'
                                  }
                                >
                                  {device.status === 'approved'
                                    ? 'Disetujui'
                                    : device.status === 'blocked'
                                      ? 'Diblokir'
                                      : 'Menunggu'}
                                </span>
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {device.status !== 'approved' && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleUpdateDevice(device.deviceId, { status: 'approved' })
                                  }
                                  className={`h-7 rounded-lg px-2.5 text-[10px] font-extrabold uppercase tracking-wider ${theme.emeraldBtn}`}
                                >
                                  Setujui
                                </button>
                              )}
                              {device.status !== 'blocked' && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleUpdateDevice(device.deviceId, { status: 'blocked' })
                                  }
                                  className={`h-7 rounded-lg px-2.5 text-[10px] font-extrabold uppercase tracking-wider ${theme.coralBtn}`}
                                >
                                  Blokir
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void handleDeleteDevice(device.deviceId)}
                                className={`inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[10px] font-bold uppercase tracking-wider ${
                                  confirmDeleteDevice === device.deviceId
                                    ? theme.coralBtn
                                    : theme.darkBtn
                                }`}
                              >
                                <Trash2 className="h-3 w-3" />
                                <span>
                                  {confirmDeleteDevice === device.deviceId ? 'Yakin?' : 'Hapus'}
                                </span>
                              </button>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              placeholder="Kunci ke username tertentu (kosong = semua user)"
                              autoCapitalize="none"
                              value={boundDrafts[device.deviceId] ?? ''}
                              onChange={(e) =>
                                setBoundDrafts((prev) => ({
                                  ...prev,
                                  [device.deviceId]: e.target.value.toLowerCase().replace(/\s+/g, ''),
                                }))
                              }
                              className={`h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-xs outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                            />
                            <button
                              type="button"
                              onClick={() =>
                                void handleUpdateDevice(device.deviceId, {
                                  boundUsername: boundDrafts[device.deviceId] ?? '',
                                })
                              }
                              className={`h-8 rounded-lg px-3 text-[10px] font-extrabold uppercase tracking-wider ${theme.darkBtn}`}
                            >
                              Simpan Ikat
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    );
  }
);

interface AccessGateScreenProps {
  theme: UiThemeTokens;
  notice: BlockedAccessNotice | null;
  onClearNotice: () => void;
  onAuthenticated: (info: { username: string; deviceId: string }) => void;
}

export const AccessGateScreen: React.FC<AccessGateScreenProps> = memo(
  ({ theme, notice, onClearNotice, onAuthenticated }) => {
    const deviceInfo = useMemo(() => getClientDeviceInfo(), []);
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [blocked, setBlocked] = useState<BlockedAccessNotice | null>(notice);
    const [copied, setCopied] = useState(false);
    const [showAdminModal, setShowAdminModal] = useState(false);
    const [showServerBox, setShowServerBox] = useState(false);
    const [serverInput, setServerInput] = useState(() => getCustomLicenseServerUrl());
    const [serverMsg, setServerMsg] = useState<string | null>(null);

    useEffect(() => {
      if (notice) setBlocked(notice);
    }, [notice]);

    const handleCopyDeviceId = async () => {
      const ok = await copyTextSafe(deviceInfo.deviceId);
      if (ok) {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }
    };

    const runLogin = async (u: string, p: string) => {
      const cleanUser = u.trim().toLowerCase();
      if (!cleanUser || !p) {
        setErrorMsg('Masukkan username dan password.');
        return;
      }
      setSubmitting(true);
      setErrorMsg(null);
      try {
        const res = await loginWithAccessCredentials(cleanUser, p);
        setBlocked(null);
        onClearNotice();
        setPassword('');
        onAuthenticated({ username: res.username, deviceId: res.deviceId });
      } catch (err) {
        if (err instanceof AccessApiError && err.code) {
          if (
            err.code === 'DEVICE_PENDING' ||
            err.code === 'DEVICE_BLOCKED' ||
            err.code === 'DEVICE_BOUND_OTHER'
          ) {
            setBlocked({
              code: err.code,
              message: err.message,
              deviceId: err.deviceId || deviceInfo.deviceId,
            });
            return;
          }
          if (err.code === 'NETWORK_ERROR') {
            setShowServerBox(true);
          }
        }
        setErrorMsg((err as Error).message || 'Login gagal.');
      } finally {
        setSubmitting(false);
      }
    };

    const handleSubmit = (e: React.FormEvent) => {
      e.preventDefault();
      void runLogin(username, password);
    };

    const handleSaveServerUrl = () => {
      try {
        const saved = setCustomLicenseServerUrl(serverInput);
        setServerInput(saved);
        setServerMsg(saved ? `Server lisensi disimpan: ${saved}` : 'Kembali ke server default.');
        setErrorMsg(null);
      } catch (err) {
        setServerMsg((err as Error).message);
      }
    };

    const activeServerUrl = resolveLicenseServerUrl();

    return (
      <div className={`min-h-screen flex items-center justify-center p-4 ${theme.pageBg}`}>
        <div
          className={`w-full max-w-[380px] overflow-hidden rounded-3xl border shadow-2xl ${theme.cardBg} ${theme.cardBorder}`}
        >
          <div className="w-full overflow-hidden border-b border-sky-500/20 bg-[#010A1B]">
            <img
              src="/assets/migsockpy-logo.png"
              alt="MIGSOCKPY"
              referrerPolicy="no-referrer"
              className="block aspect-square max-h-[38dvh] w-full bg-[#010A1B] object-contain"
            />
          </div>

          <div className="space-y-4 px-5 pb-5 pt-4 sm:px-6 sm:pb-6">
            {blocked ? (
              <div className="space-y-3.5 text-center">
                <div
                  className={`mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border ${
                    blocked.code === 'DEVICE_PENDING'
                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-400'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-400'
                  }`}
                >
                  {blocked.code === 'DEVICE_PENDING' ? (
                    <ShieldCheck className="h-6 w-6" />
                  ) : (
                    <ShieldAlert className="h-6 w-6" />
                  )}
                </div>
                <div className="space-y-1">
                  <h1 className={`text-base font-extrabold uppercase tracking-wider ${theme.textPrimary}`}>
                    {blocked.code === 'DEVICE_PENDING'
                      ? 'Menunggu Persetujuan'
                      : blocked.code === 'DEVICE_BLOCKED'
                        ? 'Perangkat Diblokir'
                        : blocked.code === 'DEVICE_BOUND_OTHER'
                          ? 'Perangkat Terkunci'
                          : 'Akses Ditutup'}
                  </h1>
                  <p className={`text-xs ${theme.textMuted}`}>{blocked.message}</p>
                </div>

                <div className={`rounded-xl border px-3 py-2.5 text-left ${theme.inputBg} ${theme.inputBorder}`}>
                  <p className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                    Device ID Perangkat Ini
                  </p>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs font-semibold">
                      {blocked.deviceId || deviceInfo.deviceId}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyDeviceId()}
                      className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[10px] font-bold uppercase ${theme.darkBtn}`}
                    >
                      {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                      <span>{copied ? 'Tersalin' : 'Salin'}</span>
                    </button>
                  </div>
                </div>

                {errorMsg && <p className="text-xs font-medium text-rose-400">{errorMsg}</p>}

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setBlocked(null);
                      onClearNotice();
                      setErrorMsg(null);
                    }}
                    className={`h-10 rounded-xl text-xs font-extrabold uppercase tracking-wider ${theme.darkBtn}`}
                  >
                    Ganti Akun
                  </button>
                  <button
                    type="button"
                    disabled={submitting || !username || !password}
                    onClick={() => void runLogin(username, password)}
                    className={`h-10 rounded-xl text-xs font-extrabold uppercase tracking-wider disabled:opacity-50 ${theme.limeBtn}`}
                  >
                    {submitting ? 'Cek...' : 'Cek Status'}
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-3">
                <div className="text-center">
                  <h1 className={`text-base font-extrabold uppercase tracking-[0.12em] ${theme.textPrimary}`}>
                    LOGIN AKSES
                  </h1>
                  <p className={`text-[11px] ${theme.textMuted}`}>
                    Berlaku untuk mode FLOOD dan DUEL
                  </p>
                </div>

                <input
                  type="text"
                  placeholder="Username"
                  autoCapitalize="none"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value.toLowerCase().replace(/\s+/g, ''));
                    if (errorMsg) setErrorMsg(null);
                  }}
                  className={`h-10 w-full rounded-xl border px-3 text-sm outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
                <input
                  type="password"
                  placeholder="Password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (errorMsg) setErrorMsg(null);
                  }}
                  className={`h-10 w-full rounded-xl border px-3 text-sm outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />

                {errorMsg && (
                  <p className="text-center text-xs font-medium text-rose-400">{errorMsg}</p>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className={`flex h-10 w-full items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider disabled:opacity-50 ${theme.limeBtn}`}
                >
                  <Lock className="h-3.5 w-3.5" />
                  <span>{submitting ? 'MEMERIKSA...' : 'MASUK'}</span>
                </button>

                <div className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.inputBorder}`}>
                  <div className="min-w-0">
                    <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                      Device ID
                    </span>
                    <span className="block truncate font-mono text-[11px]">
                      {deviceInfo.deviceId}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyDeviceId()}
                    className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[10px] font-bold uppercase ${theme.darkBtn}`}
                  >
                    {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                    <span>{copied ? 'Tersalin' : 'Salin'}</span>
                  </button>
                </div>
              </form>
            )}

            <div className={`flex items-center justify-between gap-2 border-t pt-3 ${theme.cardBorder}`}>
              <button
                type="button"
                onClick={() => setShowServerBox((v) => !v)}
                className={`inline-flex items-center gap-1 text-[11px] font-semibold hover:underline ${theme.textMuted}`}
              >
                <Server className="h-3.5 w-3.5" />
                <span>Server Lisensi</span>
              </button>
              <button
                type="button"
                onClick={() => setShowAdminModal(true)}
                className={`inline-flex items-center gap-1 text-[11px] font-bold hover:underline ${theme.textPrimary}`}
              >
                <Shield className="h-3.5 w-3.5 text-[#D6F943]" />
                <span>Panel Admin</span>
              </button>
            </div>

            {showServerBox && (
              <div className={`space-y-2 rounded-xl border p-2.5 ${theme.inputBg} ${theme.inputBorder}`}>
                <p className={`truncate text-[10px] ${theme.textMuted}`}>
                  Aktif: {activeServerUrl}
                </p>
                <div className="flex gap-1.5">
                  <input
                    type="url"
                    placeholder="Kosong = default"
                    value={serverInput}
                    onChange={(e) => setServerInput(e.target.value)}
                    className={`h-8 min-w-0 flex-1 rounded-lg border px-2 text-xs outline-none focus:border-[#D6F943] ${theme.cardBg} ${theme.inputBorder}`}
                  />
                  <button
                    type="button"
                    onClick={handleSaveServerUrl}
                    className={`h-8 shrink-0 rounded-lg px-2.5 text-[10px] font-extrabold uppercase ${theme.darkBtn}`}
                  >
                    Simpan
                  </button>
                </div>
                {serverMsg && <p className={`text-[10px] ${theme.textMuted}`}>{serverMsg}</p>}
              </div>
            )}
          </div>
        </div>

        {showAdminModal && (
          <AdminPanelModal theme={theme} onClose={() => setShowAdminModal(false)} />
        )}
      </div>
    );
  }
);
