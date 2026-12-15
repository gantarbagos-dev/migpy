import React, { memo, useMemo, useRef, useState } from 'react';
import {
  Activity,
  FolderUp,
  KeyRound,
  LogIn,
  LogOut,
  Palette,
  Save,
  Shield,
  Sun,
  Trash2,
} from 'lucide-react';
import type {
  MigPyAccountState,
  MigPyEndpointConfig,
  UiThemeId,
} from '../types';
import { UI_THEMES, type UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';
import { MenuModal } from './MenuModal';

export interface AccountSlotDraft {
  slotIndex: number;
  username: string;
  password: string;
  invisible: boolean;
}

interface SettingViewProps {
  theme: UiThemeTokens;
  themeId: UiThemeId;
  onChangeTheme: (id: UiThemeId) => void;
  config: MigPyEndpointConfig;
  accounts: MigPyAccountState[];
  slots: AccountSlotDraft[];
  onChangeSlots: (next: AccountSlotDraft[]) => void;
  whitelist: string[];
  activeRoomId: string;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

interface SavedPresetEntry {
  name: string;
  format: 'JSON' | 'TXT';
  slots: AccountSlotDraft[];
  updatedAt: string;
}

const PRESET_STORAGE_KEY = 'migpy_account_presets_v1';

function readSavedPresets(): SavedPresetEntry[] {
  try {
    const raw = localStorage.getItem(PRESET_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedPresetEntry[]) : [];
  } catch {
    return [];
  }
}

export const SettingView: React.FC<SettingViewProps> = memo(({
  theme,
  themeId,
  onChangeTheme,
  config,
  accounts,
  slots,
  onChangeSlots,
  whitelist,
  activeRoomId,
  onNotify,
}) => {
  const [prefix, setPrefix] = useState('');
  const [suffix, setSuffix] = useState('');
  const [rangeStart, setRangeStart] = useState('00');
  const [rangeEnd, setRangeEnd] = useState('99');
  const [passwordAll, setPasswordAll] = useState('');

  const [presetName, setPresetName] = useState('poh_1');
  const [presetFormat, setPresetFormat] = useState<'JSON' | 'TXT'>('JSON');
  const [savedPresets, setSavedPresets] = useState<SavedPresetEntry[]>(readSavedPresets);
  const [showLoadDrawer, setShowLoadDrawer] = useState(false);

  const [menuOpen, setMenuOpen] = useState(false);
  const [deviceLockEnabled, setDeviceLockEnabled] = useState<boolean>(
    () => localStorage.getItem('migpy_device_lock') === '1'
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const updateSlotField = (slotIndex: number, patch: Partial<AccountSlotDraft>) => {
    onChangeSlots(
      slots.map((s) => (s.slotIndex === slotIndex ? { ...s, ...patch } : s))
    );
  };

  const handleGenerate = () => {
    const startTrim = rangeStart.trim() || '1';
    const endTrim = rangeEnd.trim() || '10';
    const startNum = Number.parseInt(startTrim, 10);
    const endNum = Number.parseInt(endTrim, 10);
    if (!Number.isFinite(startNum) || !Number.isFinite(endNum)) {
      onNotify('error', 'Angka AWAL dan AKHIR tidak valid.');
      return;
    }
    const padWidth = startTrim.length > 1 && startTrim.startsWith('0') ? startTrim.length : 0;
    const step = startNum <= endNum ? 1 : -1;
    const generated = slots.map((slot, idx) => {
      const num = startNum + idx * step;
      if ((step > 0 && num > endNum) || (step < 0 && num < endNum)) {
        return slot;
      }
      const numStr = padWidth > 0 ? String(Math.abs(num)).padStart(padWidth, '0') : String(num);
      return {
        ...slot,
        username: `${prefix.trim()}${numStr}${suffix.trim()}`,
      };
    });
    onChangeSlots(generated);
    onNotify('success', 'Daftar username troop berhasil di-generate.');
  };

  const handleSetPassAll = () => {
    if (!passwordAll) {
      onNotify('error', 'Isi PASSWORDALL terlebih dahulu.');
      return;
    }
    onChangeSlots(
      slots.map((s) => ({
        ...s,
        password: passwordAll,
      }))
    );
    onNotify('success', 'Password diterapkan ke seluruh 10 slot ID.');
  };

  const handleSavePreset = () => {
    const cleanName = presetName.trim() || 'poh_1';
    const entry: SavedPresetEntry = {
      name: cleanName,
      format: presetFormat,
      slots,
      updatedAt: new Date().toISOString(),
    };
    const nextList = [
      entry,
      ...savedPresets.filter((p) => p.name.toLowerCase() !== cleanName.toLowerCase()),
    ].slice(0, 20);
    setSavedPresets(nextList);
    localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(nextList));

    const content =
      presetFormat === 'JSON'
        ? JSON.stringify(slots, null, 2)
        : slots
            .filter((s) => s.username.trim())
            .map((s) => `${s.username}:${s.password}`)
            .join('\n');
    const blob = new Blob([content], {
      type: presetFormat === 'JSON' ? 'application/json' : 'text/plain',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${cleanName}.${presetFormat.toLowerCase()}`;
    a.click();
    URL.revokeObjectURL(url);
    onNotify('success', `Preset "${cleanName}.${presetFormat.toLowerCase()}" tersimpan.`);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (file.name.toLowerCase().endsWith('.json') || text.trim().startsWith('[')) {
        const parsed = JSON.parse(text) as Array<Partial<AccountSlotDraft>>;
        const merged = slots.map((base, idx) => ({
          ...base,
          username: String(parsed[idx]?.username ?? '').trim(),
          password: String(parsed[idx]?.password ?? ''),
          invisible: Boolean(parsed[idx]?.invisible),
        }));
        onChangeSlots(merged);
      } else {
        const lines = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const merged = slots.map((base, idx) => {
          const line = lines[idx];
          if (!line) return { ...base, username: '', password: '' };
          const sep = line.includes(':') ? ':' : line.includes('|') ? '|' : ' ';
          const parts = line.split(sep);
          return {
            ...base,
            username: (parts[0] ?? '').trim(),
            password: parts.slice(1).join(sep).trim() || base.password,
          };
        });
        onChangeSlots(merged);
      }
      setShowLoadDrawer(false);
      onNotify('success', `File "${file.name}" dimuat ke tabel akun.`);
    } catch {
      onNotify('error', 'Format file tidak valid.');
    } finally {
      e.target.value = '';
    }
  };

  const handleLoginAll = async () => {
    const filled = slots.filter((s) => s.username.trim() && s.password);
    if (filled.length === 0) {
      onNotify('error', 'Isi minimal 1 username dan password pada tabel.');
      return;
    }
    setBusyAction('login_all');
    try {
      const res = await apiRequest<{
        succeeded: number;
        failed: Array<{ username: string; error: string }>;
      }>('/api/accounts/login-batch', 'POST', { slots: filled });
      if (res.failed.length === 0) {
        onNotify('success', `${res.succeeded} akun berhasil login & terhubung ke UDP v4.`);
      } else {
        onNotify(
          'error',
          `${res.succeeded} berhasil, ${res.failed.length} gagal (${res.failed[0].username}: ${res.failed[0].error})`
        );
      }
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleLogoutAll = async () => {
    setBusyAction('logout_all');
    try {
      await apiRequest('/api/accounts/disconnect-all', 'POST', {
        roomId: activeRoomId.trim() || undefined,
      });
      onNotify('success', 'Seluruh sesi akun telah leave room & logout.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handlePingAll = async () => {
    setBusyAction('ping');
    try {
      const res = await apiRequest<{ count: number }>('/api/accounts/ping', 'POST', {});
      onNotify('success', `OP_PING dikirim ke ${res.count} socket aktif.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  const { accountByUsername, activeAccountBySlot, accountBySlot, avgLatencyMs } = useMemo(() => {
    const byName = new Map<string, MigPyAccountState>();
    const activeBySlot = new Map<number, MigPyAccountState>();
    const bySlot = new Map<number, MigPyAccountState>();
    let latSum = 0;
    let latCount = 0;

    for (const acc of accounts) {
      byName.set(acc.username.toLowerCase(), acc);
      if (acc.slotIndex !== null) {
        if (!bySlot.has(acc.slotIndex)) bySlot.set(acc.slotIndex, acc);
        if (acc.phase !== 'disconnected' && !activeBySlot.has(acc.slotIndex)) {
          activeBySlot.set(acc.slotIndex, acc);
        }
      }
      if (acc.phase === 'ready' && acc.latencyMs !== null) {
        latSum += acc.latencyMs;
        latCount += 1;
      }
    }

    return {
      accountByUsername: byName,
      activeAccountBySlot: activeBySlot,
      accountBySlot: bySlot,
      avgLatencyMs: latCount > 0 ? Math.round(latSum / latCount) : null,
    };
  }, [accounts]);

  const findAccountForSlot = (slot: AccountSlotDraft): MigPyAccountState | undefined => {
    const cleanName = slot.username.trim().toLowerCase();
    if (cleanName) {
      return accountByUsername.get(cleanName);
    }
    return activeAccountBySlot.get(slot.slotIndex) ?? accountBySlot.get(slot.slotIndex);
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
      {/* Left Column: Theme, Menu Lock, Generator & SaveLoad */}
      <div className="space-y-4 lg:col-span-5">
        {/* Card: Ganti UI */}
        <section className={`rounded-2xl border p-4 sm:p-5 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="mb-3 flex items-center gap-2.5">
            <Palette className="h-4 w-4 text-rose-400" />
            <h2 className="text-sm font-bold tracking-tight">Ganti UI</h2>
          </div>
          <select
            aria-label="Pilih tema UI"
            value={themeId}
            onChange={(e) => onChangeTheme(e.target.value as UiThemeId)}
            className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-medium outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
          >
            {Object.values(UI_THEMES).map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </section>

        {/* Card: Kelola Lock Username & Device */}
        <section className={`rounded-2xl border p-4 sm:p-5 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <Shield className="h-4 w-4 shrink-0 text-[#D6F943]" />
              <span className="truncate text-sm font-bold tracking-tight">
                Kelola Lock Username &amp; Device
              </span>
            </div>
            <button
              type="button"
              onClick={() => setMenuOpen(true)}
              className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl px-4 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap shrink-0 transition-transform active:scale-[0.98] ${theme.limeBtn}`}
            >
              <Shield className="h-3.5 w-3.5" />
              <span>BUKA MENU</span>
            </button>
          </div>
        </section>

        {/* Card: Troop Generator & Password All */}
        <section className={`rounded-2xl border p-4 sm:p-5 space-y-4 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                NAMETROOP AWAL
              </span>
              <input
                type="text"
                value={prefix}
                onChange={(e) => setPrefix(e.target.value)}
                placeholder="contoh: multy."
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                NAMETROOP AKHIR
              </span>
              <input
                type="text"
                value={suffix}
                onChange={(e) => setSuffix(e.target.value)}
                placeholder="contoh: .multy"
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                AWAL
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={rangeStart}
                onChange={(e) => setRangeStart(e.target.value)}
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-center text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                AKHIR
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={rangeEnd}
                onChange={(e) => setRangeEnd(e.target.value)}
                className={`min-h-[46px] w-full rounded-xl border px-3.5 text-center text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          <button
            type="button"
            onClick={handleGenerate}
            className={`flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-transform active:scale-[0.99] ${theme.limeBtn}`}
          >
            <Sun className="h-4 w-4" />
            <span>GENERATE</span>
          </button>

          <div className="space-y-1.5 pt-1">
            <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              PASSWORDALL
            </span>
            <div className="flex items-center gap-2.5">
              <input
                type="password"
                autoComplete="new-password"
                value={passwordAll}
                onChange={(e) => setPasswordAll(e.target.value)}
                placeholder="Password semua ID"
                className={`min-h-[46px] min-w-0 flex-1 rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              <button
                type="button"
                onClick={handleSetPassAll}
                className={`inline-flex min-h-[46px] items-center gap-2 rounded-xl px-4 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.darkBtn}`}
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>SET PASS</span>
              </button>
            </div>
          </div>
        </section>

        {/* Card: SAVELOAD */}
        <section className={`rounded-2xl border p-4 sm:p-5 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
          <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
            SAVELOAD
          </span>
          <div className="flex flex-wrap items-center gap-2.5">
            <input
              type="text"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              placeholder="poh_1"
              className={`min-h-[46px] min-w-[120px] flex-1 rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
            <select
              aria-label="Format preset akun"
              value={presetFormat}
              onChange={(e) => setPresetFormat(e.target.value as 'JSON' | 'TXT')}
              className={`min-h-[46px] rounded-xl border px-3 text-xs font-bold uppercase outline-none ${theme.inputBg} ${theme.inputBorder}`}
            >
              <option value="JSON">JSON</option>
              <option value="TXT">TXT</option>
            </select>
            <button
              type="button"
              onClick={handleSavePreset}
              className={`inline-flex min-h-[46px] items-center gap-2 rounded-xl px-4 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.limeBtn}`}
            >
              <Save className="h-3.5 w-3.5" />
              <span>SAVE</span>
            </button>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setShowLoadDrawer((prev) => !prev)}
              className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl px-4 text-xs font-bold uppercase tracking-wider ${theme.darkBtn}`}
            >
              <FolderUp className="h-3.5 w-3.5" />
              <span>LOAD</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.txt"
              className="hidden"
              onChange={(e) => void handleImportFile(e)}
            />
          </div>

          {showLoadDrawer && (
            <div className={`space-y-2 rounded-xl border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">Pilih Preset Tersimpan</span>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="text-xs font-bold text-[#D6F943] hover:underline"
                >
                  + Import File (.json/.txt)
                </button>
              </div>
              {savedPresets.length === 0 ? (
                <p className={`text-xs ${theme.textMuted}`}>
                  Belum ada preset tersimpan di browser ini.
                </p>
              ) : (
                <div className="space-y-1.5 max-h-40 overflow-y-auto">
                  {savedPresets.map((p) => (
                    <div
                      key={p.name}
                      className="flex items-center justify-between gap-2 rounded-lg border border-white/10 px-2.5 py-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onChangeSlots(p.slots);
                          setPresetName(p.name);
                          setShowLoadDrawer(false);
                          onNotify('success', `Preset "${p.name}" dimuat.`);
                        }}
                        className="flex-1 text-left font-mono text-xs font-semibold hover:text-[#D6F943]"
                      >
                        {p.name}.{p.format.toLowerCase()}
                      </button>
                      <button
                        type="button"
                        aria-label={`Hapus preset ${p.name}`}
                        onClick={() => {
                          const filtered = savedPresets.filter((x) => x.name !== p.name);
                          setSavedPresets(filtered);
                          localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(filtered));
                        }}
                        className="p-1 text-slate-400 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Right Column: 10-Slot Account Table + LOGIN ALL / LOGOUT ALL */}
      <div className="space-y-4 lg:col-span-7">
        <section className={`rounded-2xl border overflow-hidden ${theme.cardBg} ${theme.cardBorder}`}>
          {/* Table Header */}
          <div className="flex items-center justify-between gap-2.5 border-b border-white/10 px-3.5 py-3 sm:px-5">
            <div className="flex items-center gap-2 min-w-0">
              <span className={`truncate text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                TROOP · SALDO &amp; PING
              </span>
            </div>
            <button
              type="button"
              disabled={busyAction === 'ping'}
              onClick={() => void handlePingAll()}
              className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 text-[11px] font-bold uppercase tracking-wider text-emerald-400 hover:bg-emerald-500/20 disabled:opacity-50"
            >
              <Activity className="h-3.5 w-3.5" />
              <span className="tabular-nums">
                {avgLatencyMs !== null ? `PING · ${avgLatencyMs}ms` : 'PING'}
              </span>
            </button>
          </div>

          {/* 10 Rows */}
          <div className="divide-y divide-white/5 px-3 py-1 sm:px-4">
            {slots.map((slot) => {
              const liveAcc = findAccountForSlot(slot);
              const phase = liveAcc?.phase ?? 'disconnected';
              const balance = liveAcc?.balance ?? 0;
              const latencyMs = liveAcc?.latencyMs ?? null;
              const statusTitle = liveAcc
                ? `${liveAcc.username}: ${phase}${latencyMs !== null ? ` (${latencyMs}ms)` : ''}${liveAcc.lastError ? ` — ${liveAcc.lastError}` : ''}`
                : 'Belum terhubung';

              const dotColor =
                phase === 'ready'
                  ? 'bg-emerald-400'
                  : phase === 'error'
                    ? 'bg-rose-500'
                    : phase === 'disconnected'
                      ? 'bg-slate-600'
                      : 'bg-amber-400';

              const pingText =
                phase === 'ready'
                  ? latencyMs !== null
                    ? `${latencyMs}ms`
                    : '...'
                  : phase === 'error'
                    ? 'ERR'
                    : phase === 'disconnected'
                      ? '--'
                      : '...';

              const pingColor =
                phase === 'ready' && latencyMs !== null
                  ? latencyMs <= 120
                    ? 'text-emerald-400'
                    : latencyMs <= 300
                      ? 'text-amber-300'
                      : 'text-rose-400'
                  : phase === 'error'
                    ? 'text-rose-400'
                    : 'text-slate-400';

              return (
                <div key={slot.slotIndex} className="py-2.5">
                  <div className="flex flex-col gap-2 sm:grid sm:grid-cols-[auto_1.35fr_1fr_auto_auto] sm:items-center sm:gap-2.5">
                    {/* Mobile top strip: Slot + Saldo on left, Ping + Indicator on right */}
                    <div className="flex items-center justify-between gap-2 sm:contents">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex h-6 min-w-[26px] items-center justify-center rounded-md border border-white/10 bg-white/[0.04] px-1.5 font-mono text-[10px] font-bold tabular-nums text-slate-400">
                          {String(slot.slotIndex).padStart(2, '0')}
                        </span>
                        <span className="font-mono text-xs font-bold tabular-nums text-emerald-400 sm:hidden">
                          Saldo {balance}
                        </span>
                      </div>

                      <div
                        title={statusTitle}
                        aria-label={statusTitle}
                        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] px-2.5 sm:hidden"
                      >
                        <span className={`font-mono text-[11px] font-bold tabular-nums ${pingColor}`}>
                          {pingText}
                        </span>
                        <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotColor}`} />
                      </div>
                    </div>

                    {/* Username & Password inputs */}
                    <div className="grid grid-cols-[1.25fr_1fr] gap-2 sm:contents">
                      <input
                        type="text"
                        aria-label={`Username slot ${slot.slotIndex}`}
                        value={slot.username}
                        onChange={(e) => updateSlotField(slot.slotIndex, { username: e.target.value })}
                        placeholder={`kicker_pahpoh${slot.slotIndex}`}
                        className={`min-h-[42px] sm:min-h-[44px] w-full min-w-0 rounded-xl border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                      />
                      <input
                        type="password"
                        autoComplete="off"
                        aria-label={`Password slot ${slot.slotIndex}`}
                        value={slot.password}
                        onChange={(e) => updateSlotField(slot.slotIndex, { password: e.target.value })}
                        placeholder={`Pass ${slot.slotIndex}`}
                        className={`min-h-[42px] sm:min-h-[44px] w-full min-w-0 rounded-xl border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                      />
                    </div>

                    {/* Desktop Saldo */}
                    <span
                      className="hidden sm:inline-block min-w-[32px] text-right font-mono text-sm font-bold tabular-nums text-emerald-400"
                      title={`Saldo ${balance}`}
                    >
                      {balance}
                    </span>

                    {/* Desktop Ping + Indicator */}
                    <div
                      title={statusTitle}
                      aria-label={statusTitle}
                      className="hidden sm:inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] px-2.5"
                    >
                      <span className={`font-mono text-[11px] font-bold tabular-nums ${pingColor}`}>
                        {pingText}
                      </span>
                      <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotColor}`} />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Bottom LOGIN ALL / LOGOUT ALL */}
        <section className={`rounded-2xl border p-3.5 sm:p-4 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              disabled={busyAction === 'login_all'}
              onClick={() => void handleLoginAll()}
              className={`flex min-h-[48px] items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-transform active:scale-[0.98] disabled:opacity-50 ${theme.limeBtn}`}
            >
              <LogIn className="h-4 w-4" />
              <span>{busyAction === 'login_all' ? 'MEMPROSES...' : 'LOGIN ALL'}</span>
            </button>
            <button
              type="button"
              disabled={busyAction === 'logout_all'}
              onClick={() => void handleLogoutAll()}
              className={`flex min-h-[48px] items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-transform active:scale-[0.98] disabled:opacity-50 ${theme.coralBtn}`}
            >
              <LogOut className="h-4 w-4" />
              <span>LOGOUT ALL</span>
            </button>
          </div>
        </section>
      </div>

      <MenuModal
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        theme={theme}
        config={config}
        accounts={accounts}
        whitelist={whitelist}
        deviceLockEnabled={deviceLockEnabled}
        onToggleDeviceLock={(enabled) => {
          setDeviceLockEnabled(enabled);
          localStorage.setItem('migpy_device_lock', enabled ? '1' : '0');
        }}
        onNotify={onNotify}
      />
    </div>
  );
});
