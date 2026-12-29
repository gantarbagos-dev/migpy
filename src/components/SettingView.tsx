import React, { memo, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Flame,
  FolderUp,
  KeyRound,
  LogIn,
  LogOut,
  Palette,
  Save,
  Shield,
  Sun,
  Swords,
  Trash2,
} from 'lucide-react';
import type {
  MigPyAccountState,
  UiThemeId,
} from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest, type ConnectionMode } from '../lib/api';
import { exportPresetFile } from '../lib/presetFiles';
import { ThemePickerModal } from './ThemePickerModal';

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
  accounts: MigPyAccountState[];
  bridgeConnected: boolean;
  connectionMode: ConnectionMode;
  onOpenModePicker?: () => void;
  slots: AccountSlotDraft[];
  onChangeSlots: (next: AccountSlotDraft[]) => void;
  allowExtraSlots?: boolean;
  slotMode?: 'duel' | 'flood';
  onChangeSlotMode?: (mode: 'duel' | 'flood') => void;
  accessUsername?: string;
  onOpenAdminPanel?: () => void;
  onLogoutAccess?: () => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

interface SavedPresetEntry {
  name: string;
  format: 'JSON' | 'TXT';
  slots: AccountSlotDraft[];
  updatedAt: string;
}

const PRESET_STORAGE_KEY = 'migpy_account_presets_v1';
const MAX_LOGIN_SLOTS = 10;

function normalizePresetSlots(raw: unknown, allowExtra = false): AccountSlotDraft[] {
  const arr = Array.isArray(raw) ? raw : [];
  const length = allowExtra ? Math.max(MAX_LOGIN_SLOTS, arr.length) : MAX_LOGIN_SLOTS;
  return Array.from({ length }, (_, idx) => {
    const item = (arr[idx] && typeof arr[idx] === 'object'
      ? arr[idx]
      : {}) as Partial<AccountSlotDraft>;
    return {
      slotIndex: idx + 1,
      username: typeof item.username === 'string' ? item.username.trim() : '',
      password: typeof item.password === 'string' ? item.password : '',
      invisible: Boolean(item.invisible),
    };
  });
}

function replaceAccountSlots(
  incoming: AccountSlotDraft[]
): { nextSlots: AccountSlotDraft[]; loadedCount: number } {
  const normalized = normalizePresetSlots(incoming, false);
  const loadedCount = normalized.filter((s) => s.username.trim() || s.password).length;
  return { nextSlots: normalized, loadedCount };
}

function appendAccountSlots(
  existing: AccountSlotDraft[],
  incoming: AccountSlotDraft[]
): { nextSlots: AccountSlotDraft[]; addedCount: number } {
  const filledExisting = existing
    .filter((s) => s.username.trim() || s.password)
    .map((s) => ({
      username: s.username.trim(),
      password: s.password,
      invisible: Boolean(s.invisible),
    }));
  const existingIndexByUser = new Map<string, number>();
  filledExisting.forEach((s, idx) => {
    const lower = s.username.toLowerCase();
    if (lower) existingIndexByUser.set(lower, idx);
  });

  const merged = [...filledExisting];
  let addedCount = 0;
  for (const item of incoming) {
    const username = item.username.trim();
    const password = item.password ?? '';
    if (!username && !password) continue;
    const lower = username.toLowerCase();
    if (lower && existingIndexByUser.has(lower)) {
      const idx = existingIndexByUser.get(lower)!;
      if (password) {
        merged[idx] = {
          ...merged[idx],
          password,
          invisible: Boolean(item.invisible),
        };
      }
      continue;
    }
    if (lower) existingIndexByUser.set(lower, merged.length);
    merged.push({
      username,
      password,
      invisible: Boolean(item.invisible),
    });
    addedCount += 1;
  }

  const totalLen = Math.max(MAX_LOGIN_SLOTS, merged.length);
  const nextSlots: AccountSlotDraft[] = Array.from({ length: totalLen }, (_, idx) => {
    const item = merged[idx];
    return item
      ? { slotIndex: idx + 1, ...item }
      : { slotIndex: idx + 1, username: '', password: '', invisible: false };
  });
  return { nextSlots, addedCount };
}

function readSavedPresets(): SavedPresetEntry[] {
  try {
    const raw = localStorage.getItem(PRESET_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Partial<SavedPresetEntry> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'preset',
        format: item.format === 'TXT' ? 'TXT' : 'JSON',
        slots: normalizePresetSlots(item.slots, true),
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
      }));
  } catch {
    return [];
  }
}

export const SettingView: React.FC<SettingViewProps> = memo(({
  theme,
  themeId,
  onChangeTheme,
  accounts,
  bridgeConnected,
  connectionMode,
  onOpenModePicker,
  slots,
  onChangeSlots,
  allowExtraSlots = false,
  slotMode = 'duel',
  onChangeSlotMode,
  accessUsername,
  onOpenAdminPanel,
  onLogoutAccess,
  onNotify,
}) => {
  const canExpandSlots = connectionMode === 'localhost' && (slotMode === 'flood' || allowExtraSlots);
  const [prefix, setPrefix] = useState('');
  const [suffix, setSuffix] = useState('');
  const [rangeStart, setRangeStart] = useState('00');
  const [rangeEnd, setRangeEnd] = useState('99');
  const [passwordAll, setPasswordAll] = useState('');

  const [presetName, setPresetName] = useState('');
  const [presetFormat, setPresetFormat] = useState<'JSON' | 'TXT'>('JSON');
  const [savedPresets, setSavedPresets] = useState<SavedPresetEntry[]>(readSavedPresets);
  const [showLoadDrawer, setShowLoadDrawer] = useState(false);
  const [showThemePicker, setShowThemePicker] = useState(false);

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
    const padWidth =
      startTrim.length > 1 && startTrim.startsWith('0')
        ? startTrim.length
        : endTrim.length > 1 && endTrim.startsWith('0')
          ? endTrim.length
          : 0;
    const maxIndex = Math.max(1, slots.length - 1);
    const span = Math.abs(endNum - startNum);
    const useEvenDistribution = span >= maxIndex;
    const step = startNum <= endNum ? 1 : -1;

    const generated = slots.map((slot, idx) => {
      const num = useEvenDistribution
        ? Math.round(startNum + ((endNum - startNum) * idx) / maxIndex)
        : startNum + idx * step;
      if (!useEvenDistribution && ((step > 0 && num > endNum) || (step < 0 && num < endNum))) {
        return slot;
      }
      const sign = num < 0 ? '-' : '';
      const absStr = String(Math.abs(num));
      const numStr = sign + (padWidth > 0 ? absStr.padStart(padWidth, '0') : absStr);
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
    onNotify('success', `Password diterapkan ke seluruh ${slots.length} slot ID.`);
  };

  const handleClearAllSlotsToTen = () => {
    onChangeSlots(
      Array.from({ length: 10 }, (_, idx) => ({
        slotIndex: idx + 1,
        username: '',
        password: '',
        invisible: false,
      }))
    );
    onNotify('success', 'Semua slot login dihapus dan direset menjadi 10 slot.');
  };

  const handleSavePreset = () => {
    const cleanName = presetName.trim().replace(/\.(json|txt)$/i, '') || 'poh_1';
    const clonedSlots = normalizePresetSlots(slots, canExpandSlots);
    const entry: SavedPresetEntry = {
      name: cleanName,
      format: presetFormat,
      slots: clonedSlots,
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
        ? JSON.stringify(clonedSlots, null, 2)
        : clonedSlots
            .filter((s) => s.username.trim())
            .map((s) => `${s.username}:${s.password}`)
            .join('\n');
    const filename = `${cleanName}.${presetFormat.toLowerCase()}`;
    const mime = presetFormat === 'JSON' ? 'application/json' : 'text/plain';
    const res = exportPresetFile(filename, content, mime, 'download');

    if (res.ok) {
      onNotify(
        'success',
        res.savedToAndroid && res.location
          ? `Preset "${filename}" tersimpan di ${res.location}.`
          : `Preset "${filename}" tersimpan.`
      );
    } else {
      onNotify('success', `Preset "${cleanName}" tersimpan di browser.`);
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const trimmed = text.trim();
      const lowerName = file.name.toLowerCase();
      const isJson = lowerName.endsWith('.json') || trimmed.startsWith('[') || trimmed.startsWith('{');
      let merged: AccountSlotDraft[];

      if (isJson) {
        const parsed = JSON.parse(trimmed) as unknown;
        const rawSlots = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { slots?: unknown }).slots)
            ? (parsed as { slots: unknown[] }).slots
            : null;
        if (!rawSlots) {
          throw new Error('Struktur JSON preset tidak valid.');
        }
        merged = normalizePresetSlots(rawSlots, canExpandSlots);
      } else {
        const rawLines = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const lines = canExpandSlots ? rawLines : rawLines.slice(0, MAX_LOGIN_SLOTS);
        const lineCount = canExpandSlots ? Math.max(MAX_LOGIN_SLOTS, lines.length) : MAX_LOGIN_SLOTS;
        merged = Array.from({ length: lineCount }, (_, idx) => {
          const line = lines[idx];
          if (!line) {
            return { slotIndex: idx + 1, username: '', password: '', invisible: false };
          }
          const sep = line.includes(':') ? ':' : line.includes('|') ? '|' : ' ';
          const parts = line.split(sep);
          return {
            slotIndex: idx + 1,
            username: (parts[0] ?? '').trim(),
            password: parts.length > 1 ? parts.slice(1).join(sep).trim() : '',
            invisible: false,
          };
        });
      }

      const importedName = file.name.replace(/\.(json|txt)$/i, '').trim() || 'imported_preset';
      const importedFormat: 'JSON' | 'TXT' = isJson ? 'JSON' : 'TXT';
      const entry: SavedPresetEntry = {
        name: importedName,
        format: importedFormat,
        slots: merged,
        updatedAt: new Date().toISOString(),
      };
      const nextList = [
        entry,
        ...savedPresets.filter((p) => p.name.toLowerCase() !== importedName.toLowerCase()),
      ].slice(0, 20);
      setSavedPresets(nextList);
      localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(nextList));
      setPresetName(importedName);
      setPresetFormat(importedFormat);

      if (canExpandSlots) {
        const { nextSlots, addedCount } = appendAccountSlots(slots, merged);
        onChangeSlots(nextSlots);
        setShowLoadDrawer(false);
        onNotify(
          'success',
          addedCount > 0
            ? `${addedCount} akun dari "${file.name}" ditambahkan (total ${nextSlots.length} slot).`
            : `Tidak ada akun baru dari "${file.name}" untuk ditambahkan.`
        );
      } else {
        const { nextSlots, loadedCount } = replaceAccountSlots(merged);
        onChangeSlots(nextSlots);
        setShowLoadDrawer(false);
        onNotify(
          'success',
          loadedCount > 0
            ? `${loadedCount} akun dari "${file.name}" dimuat (maksimal ${MAX_LOGIN_SLOTS} slot).`
            : `File "${file.name}" tidak memiliki akun untuk dimuat.`
        );
      }
    } catch {
      onNotify('error', 'Format file preset tidak valid.');
    } finally {
      e.target.value = '';
    }
  };

  const handleLoginAll = async () => {
    const candidateSlots = canExpandSlots ? slots : slots.slice(0, MAX_LOGIN_SLOTS);
    const filled = candidateSlots.filter((s) => s.username.trim() && s.password);
    if (filled.length === 0) {
      onNotify('error', 'Isi minimal 1 username dan password pada tabel.');
      return;
    }
    setBusyAction('login_all');
    try {
      const res = await apiRequest<{
        succeeded: number;
        failed: Array<{ username: string; error: string }>;
      }>('/api/accounts/login-batch', 'POST', {
        slots: filled,
        slotMode: canExpandSlots ? 'flood' : 'duel',
      });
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
      await apiRequest('/api/accounts/disconnect-all', 'POST', undefined, true, {
        timeoutMs: 12_000,
      });
      onNotify('success', 'Seluruh sesi akun telah logout.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      if (!canExpandSlots && slots.length > MAX_LOGIN_SLOTS) {
        onChangeSlots(normalizePresetSlots(slots, false));
      }
      setBusyAction(null);
    }
  };

  const { accountBySlot, accountByLowerUsername, readyAccounts, avgPingMs } = useMemo(() => {
    const bySlot = new Map<number, MigPyAccountState>();
    const byName = new Map<string, MigPyAccountState>();
    const ready: MigPyAccountState[] = [];
    let pingSum = 0;
    let pingCount = 0;

    for (const acc of accounts) {
      if (acc.slotIndex !== null && !bySlot.has(acc.slotIndex)) {
        bySlot.set(acc.slotIndex, acc);
      }
      byName.set(acc.username.toLowerCase(), acc);
      if (acc.phase === 'ready') {
        ready.push(acc);
        if (typeof acc.latencyMs === 'number' && Number.isFinite(acc.latencyMs)) {
          pingSum += acc.latencyMs;
          pingCount += 1;
        }
      }
    }

    return {
      accountBySlot: bySlot,
      accountByLowerUsername: byName,
      readyAccounts: ready,
      avgPingMs: pingCount > 0 ? Math.round(pingSum / pingCount) : null,
    };
  }, [accounts]);

  const findAccountForSlot = (slot: AccountSlotDraft): MigPyAccountState | undefined => {
    const bySlot = accountBySlot.get(slot.slotIndex);
    if (bySlot) return bySlot;
    const clean = slot.username.trim().toLowerCase();
    return clean ? accountByLowerUsername.get(clean) : undefined;
  };

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:items-start">
      {/* Left Column: Compact Theme Selector, Generator & SaveLoad */}
      <div className="space-y-3 lg:col-span-5">
        {/* Compact Card: Brand Logo & Theme UI */}
        <section className={`rounded-xl border p-3 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={onOpenModePicker}
              title="Pilih penggunaan"
              className="shrink-0 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#D6F943]"
            >
              <img
                src="/assets/migsockpy-logo.webp"
                alt="MIGSOCKPY"
                referrerPolicy="no-referrer"
                className="h-9 w-9 rounded-lg border border-sky-500/30 bg-[#010A1B] object-cover"
              />
            </button>
            <button
              type="button"
              onClick={() => setShowThemePicker(true)}
              aria-label={`Pilih tema UI (aktif: ${theme.shortName})`}
              aria-haspopup="dialog"
              aria-expanded={showThemePicker}
              className={`flex h-10 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border px-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current ${theme.inputBg} ${theme.inputBorder} hover:opacity-95`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Palette className={`h-4 w-4 shrink-0 ${theme.textMuted}`} />
                <span className={`truncate text-xs sm:text-sm font-semibold ${theme.textPrimary}`}>
                  {theme.shortName}
                </span>
                <span className={`hidden sm:inline truncate text-xs ${theme.textMuted}`}>
                  · {theme.subtitle}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <span className="flex -space-x-1" aria-hidden="true">
                  <span
                    style={{ backgroundColor: theme.preview.bg, borderColor: theme.preview.border }}
                    className="h-3.5 w-3.5 rounded-full border"
                  />
                  <span
                    style={{ backgroundColor: theme.preview.card, borderColor: theme.preview.border }}
                    className="h-3.5 w-3.5 rounded-full border"
                  />
                  <span
                    style={{ backgroundColor: theme.preview.accent, borderColor: theme.preview.card }}
                    className="h-3.5 w-3.5 rounded-full border"
                  />
                </span>
                <ChevronDown className={`h-3.5 w-3.5 shrink-0 ${theme.textMuted}`} />
              </span>
            </button>
            <button
              type="button"
              onClick={onOpenModePicker}
              title="Pilih penggunaan"
              className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-extrabold uppercase tracking-wider whitespace-nowrap transition-colors ${theme.cardBorder} ${theme.darkBtn} hover:border-[#D6F943]`}
            >
              {connectionMode === 'localhost' ? (
                <Flame className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              ) : (
                <Swords className="h-3.5 w-3.5 shrink-0 text-sky-400" />
              )}
              <span>{connectionMode === 'localhost' ? 'FLOOD' : 'DUEL'}</span>
            </button>
          </div>
        </section>

        {/* Compact Card: Troop Generator & Password All */}
        <section className={`rounded-xl border p-3 space-y-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                NAMETROOP AWAL
              </span>
              <input
                type="text"
                value={prefix}
                onChange={(e) => setPrefix(e.target.value)}
                className={`h-9 w-full rounded-xl border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                NAMETROOP AKHIR
              </span>
              <input
                type="text"
                value={suffix}
                onChange={(e) => setSuffix(e.target.value)}
                className={`h-9 w-full rounded-xl border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          <div className="grid grid-cols-[1fr_1fr_1.3fr] items-end gap-2">
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                AWAL
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={rangeStart}
                onChange={(e) => setRangeStart(e.target.value)}
                className={`h-9 w-full rounded-xl border px-2.5 text-center text-xs sm:text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                AKHIR
              </span>
              <input
                type="text"
                inputMode="numeric"
                value={rangeEnd}
                onChange={(e) => setRangeEnd(e.target.value)}
                className={`h-9 w-full rounded-xl border px-2.5 text-center text-xs sm:text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <button
              type="button"
              onClick={handleGenerate}
              className={`flex h-9 w-full items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap transition-transform active:scale-[0.99] ${theme.limeBtn}`}
            >
              <Sun className="h-3.5 w-3.5" />
              <span>GENERATE</span>
            </button>
          </div>

          <div className="space-y-1 pt-0.5">
            <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              PASSWORDALL
            </span>
            <div className="flex items-center gap-2">
              <input
                type="password"
                autoComplete="new-password"
                value={passwordAll}
                onChange={(e) => setPasswordAll(e.target.value)}
                className={`h-9 flex-1 min-w-0 rounded-xl border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              <button
                type="button"
                onClick={handleSetPassAll}
                className={`inline-flex h-9 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.darkBtn}`}
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>SET PASS</span>
              </button>
            </div>
          </div>
        </section>

        {/* Compact Card: SAVELOAD */}
        <section className={`rounded-xl border p-3 space-y-2 ${theme.cardBg} ${theme.cardBorder}`}>
          <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
            SAVELOAD
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              className={`h-9 min-w-[96px] flex-1 rounded-xl border px-3 text-xs sm:text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
            <select
              aria-label="Format preset akun"
              value={presetFormat}
              onChange={(e) => setPresetFormat(e.target.value as 'JSON' | 'TXT')}
              className={`h-9 rounded-xl border px-2.5 text-xs font-bold uppercase outline-none ${theme.inputBg} ${theme.inputBorder}`}
            >
              <option value="JSON">JSON</option>
              <option value="TXT">TXT</option>
            </select>
            <button
              type="button"
              onClick={handleSavePreset}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.limeBtn}`}
            >
              <Save className="h-3.5 w-3.5" />
              <span>SAVE</span>
            </button>
            <button
              type="button"
              onClick={() => setShowLoadDrawer((prev) => !prev)}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.darkBtn}`}
            >
              <FolderUp className="h-3.5 w-3.5" />
              <span>LOAD</span>
            </button>
            <div
              role="group"
              aria-label="Mode slot login"
              className={`inline-flex h-9 shrink-0 items-center rounded-xl border p-0.5 ${theme.inputBg} ${theme.inputBorder}`}
            >
              {connectionMode === 'localhost' ? (
                <button
                  type="button"
                  aria-pressed={slotMode === 'flood'}
                  onClick={() => onChangeSlotMode?.('flood')}
                  className={`h-full rounded-lg px-2.5 text-[11px] font-extrabold uppercase tracking-wider whitespace-nowrap transition-colors ${
                    slotMode === 'flood' ? theme.limeBtn : theme.textMuted
                  }`}
                >
                  FLOOD
                </button>
              ) : (
                <button
                  type="button"
                  aria-pressed={slotMode === 'duel'}
                  onClick={() => onChangeSlotMode?.('duel')}
                  className={`h-full rounded-lg px-2.5 text-[11px] font-extrabold uppercase tracking-wider whitespace-nowrap transition-colors ${
                    slotMode === 'duel' ? theme.limeBtn : theme.textMuted
                  }`}
                >
                  DUEL
                </button>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.txt"
              className="hidden"
              onChange={(e) => void handleImportFile(e)}
            />
          </div>

          {showLoadDrawer && (
            <div className={`space-y-2 rounded-xl border p-2.5 ${theme.inputBg} ${theme.cardBorder}`}>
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
                <div className="space-y-1 max-h-36 overflow-y-auto">
                  {savedPresets.map((p) => (
                    <div
                      key={p.name}
                      className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${theme.cardBorder}`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setPresetName(p.name);
                          setPresetFormat(p.format);
                          setShowLoadDrawer(false);
                          if (canExpandSlots) {
                            const { nextSlots, addedCount } = appendAccountSlots(slots, p.slots);
                            onChangeSlots(nextSlots);
                            onNotify(
                              'success',
                              addedCount > 0
                                ? `${addedCount} akun dari "${p.name}" ditambahkan (total ${nextSlots.length} slot).`
                                : `Tidak ada akun baru dari "${p.name}".`
                            );
                          } else {
                            const { nextSlots, loadedCount } = replaceAccountSlots(p.slots);
                            onChangeSlots(nextSlots);
                            onNotify(
                              'success',
                              loadedCount > 0
                                ? `${loadedCount} akun dari "${p.name}" dimuat (maksimal ${MAX_LOGIN_SLOTS} slot).`
                                : `Preset "${p.name}" kosong.`
                            );
                          }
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

        {(onOpenAdminPanel || onLogoutAccess) && (
          <section className={`rounded-xl border p-3 ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                  AKSES &amp; DEVICE
                </p>
                <p className={`truncate text-xs font-bold ${theme.textPrimary}`}>
                  {accessUsername || 'Aktif'}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {onOpenAdminPanel && (
                  <button
                    type="button"
                    onClick={onOpenAdminPanel}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[11px] font-extrabold uppercase tracking-wider ${theme.darkBtn}`}
                  >
                    <Shield className="h-3.5 w-3.5 text-[#D6F943]" />
                    <span>ADMIN</span>
                  </button>
                )}
                {onLogoutAccess && (
                  <button
                    type="button"
                    onClick={onLogoutAccess}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[11px] font-bold uppercase tracking-wider ${theme.darkBtn}`}
                  >
                    <LogOut className="h-3.5 w-3.5 text-rose-400" />
                    <span>KELUAR</span>
                  </button>
                )}
              </div>
            </div>
          </section>
        )}
      </div>

      {/* Right Column: Compact Account Table + Live Ping/WS Readout + LOGIN ALL / LOGOUT ALL */}
      <div className="space-y-3 lg:col-span-7">
        <section className={`rounded-xl border overflow-hidden ${theme.cardBg} ${theme.cardBorder}`}>
          {/* Table Header (No PING button; live WS & Ping readout beside indicator) */}
          <div className={`grid grid-cols-[1.2fr_1fr_auto_auto] items-center gap-2 border-b px-3 py-2 sm:px-4 ${theme.cardBorder}`}>
            <span className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              USERNAME
            </span>
            <span className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              PASSWORD
            </span>
            <span className={`min-w-[34px] text-right text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              SALDO
            </span>
            <div
              className="flex min-w-[70px] items-center justify-end gap-1.5 font-mono text-[10px] font-bold uppercase tracking-wider tabular-nums"
              title={
                bridgeConnected
                  ? `WebSocket Bridge aktif (${readyAccounts.length}/${accounts.length} socket ready)`
                  : 'WebSocket Bridge terputus'
              }
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  bridgeConnected ? 'bg-emerald-400' : 'bg-rose-500'
                }`}
              />
              <span className={bridgeConnected ? 'text-emerald-400' : 'text-rose-400'}>
                {avgPingMs !== null ? `WS ${avgPingMs}ms` : bridgeConnected ? 'WS ON' : 'WS OFF'}
              </span>
            </div>
          </div>

          {/* Account Rows */}
          <div className={`divide-y ${theme.cardBorder} px-3 py-1 sm:px-4 migsock-list-opt`}>
            {slots.map((slot) => {
              const liveAcc = findAccountForSlot(slot);
              const phase = liveAcc?.phase ?? 'disconnected';
              const balance = liveAcc?.balance ?? 0;
              const pingMs = liveAcc?.latencyMs ?? null;
              const statusTitle = liveAcc
                ? `${liveAcc.username}: ${phase}${pingMs !== null ? ` (${pingMs}ms)` : ''}${liveAcc.lastError ? ` — ${liveAcc.lastError}` : ''}`
                : 'Belum terhubung';

              const dotColor =
                phase === 'ready'
                  ? 'bg-emerald-400'
                  : phase === 'error'
                    ? 'bg-rose-500'
                    : phase === 'disconnected'
                      ? 'bg-slate-500'
                      : 'bg-amber-400';

              const pingText =
                phase === 'ready'
                  ? pingMs !== null
                    ? `${pingMs}ms`
                    : 'WS'
                  : phase === 'error'
                    ? 'ERR'
                    : phase === 'disconnected'
                      ? '—'
                      : '...';

              const pingTextColor =
                phase === 'ready'
                  ? pingMs !== null && pingMs >= 150
                    ? 'text-amber-400'
                    : 'text-emerald-400'
                  : phase === 'error'
                    ? 'text-rose-400'
                    : theme.textMuted;

              return (
                <div
                  key={slot.slotIndex}
                  className="grid grid-cols-[1.2fr_1fr_auto_auto] items-center gap-2 py-1.5"
                >
                  <input
                    type="text"
                    aria-label={`Username slot ${slot.slotIndex}`}
                    value={slot.username}
                    onChange={(e) => updateSlotField(slot.slotIndex, { username: e.target.value })}
                    className={`h-8 sm:h-9 w-full min-w-0 rounded-lg border px-2.5 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                  />
                  <input
                    type="password"
                    autoComplete="off"
                    aria-label={`Password slot ${slot.slotIndex}`}
                    value={slot.password}
                    onChange={(e) => updateSlotField(slot.slotIndex, { password: e.target.value })}
                    className={`h-8 sm:h-9 w-full min-w-0 rounded-lg border px-2.5 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                  />
                  <span
                    className="min-w-[34px] text-right font-mono text-xs font-bold tabular-nums text-emerald-400"
                    title={`Saldo ${balance}`}
                  >
                    {balance}
                  </span>
                  <div
                    title={statusTitle}
                    aria-label={statusTitle}
                    className={`flex h-8 sm:h-9 min-w-[74px] shrink-0 items-center justify-end gap-1.5 rounded-lg border px-2 ${theme.inputBg} ${theme.cardBorder}`}
                  >
                    <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                    <span className={`font-mono text-[11px] font-semibold tabular-nums ${pingTextColor}`}>
                      {pingText}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Slot List Footer: Slot Count + Tambah Slot (+) + Hapus Semua ke 10 Slot (Sampah) */}
          <div className={`flex items-center justify-between gap-2 border-t px-3 py-2 sm:px-4 ${theme.cardBorder}`}>
            <span className={`font-mono text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              SLOT LOGIN:{' '}
              <strong className={theme.textPrimary}>
                {canExpandSlots ? slots.length : `${slots.length}/${MAX_LOGIN_SLOTS}`}
              </strong>
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleClearAllSlotsToTen}
                aria-label="Hapus semua slot login menjadi 10 slot"
                className={`inline-flex h-8 w-9 items-center justify-center rounded-lg transition-colors ${theme.coralBtn}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </section>

        {/* Compact LOGIN ALL / LOGOUT ALL */}
        <section className={`rounded-xl border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={busyAction === 'login_all'}
              onClick={() => void handleLoginAll()}
              className={`flex h-10 sm:h-11 items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-transform active:scale-[0.98] disabled:opacity-50 ${theme.limeBtn}`}
            >
              <LogIn className="h-4 w-4" />
              <span>{busyAction === 'login_all' ? 'MEMPROSES...' : 'LOGIN ALL'}</span>
            </button>
            <button
              type="button"
              disabled={busyAction === 'logout_all'}
              onClick={() => void handleLogoutAll()}
              className={`flex h-10 sm:h-11 items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-transform active:scale-[0.98] disabled:opacity-50 ${theme.coralBtn}`}
            >
              <LogOut className="h-4 w-4" />
              <span>{busyAction === 'logout_all' ? 'MEMPROSES...' : 'LOGOUT ALL'}</span>
            </button>
          </div>
        </section>
      </div>
      <ThemePickerModal
        open={showThemePicker}
        theme={theme}
        themeId={themeId}
        onSelectTheme={onChangeTheme}
        onClose={() => setShowThemePicker(false)}
      />
    </div>
  );
});
