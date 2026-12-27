import React, { memo, useRef, useState } from 'react';
import {
  Flame,
  FolderOpen,
  Plus,
  Repeat,
  Save,
  Square,
  Trash2,
  Zap,
} from 'lucide-react';
import type { FloodMode, FloodRunState, MigPyAccountState } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';
import { exportPresetFile } from '../lib/presetFiles';

interface FloodViewProps {
  theme: UiThemeTokens;
  accounts: MigPyAccountState[];
  floodRun: FloodRunState;
  floodRoomInput: string;
  onChangeFloodRoomInput: (next: string) => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const INITIAL_TEXTBOX_COUNT = 5;
const FLOOD_PRESETS_KEY = 'migpy_flood_presets_v1';

interface FloodPresetConfig {
  roomId: string;
  delayFlood: string;
  delayRollflood: string;
  delayFastroll: string;
  messages: string[];
}

interface SavedFloodPreset {
  name: string;
  format: 'JSON' | 'TXT';
  config: FloodPresetConfig;
  updatedAt: string;
}

function parseDelayDraft(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.floor(parsed));
}

function normalizeFloodMessages(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw.map((m) => String(m ?? '')) : [];
  const targetLen = Math.max(INITIAL_TEXTBOX_COUNT, arr.length);
  return Array.from({ length: targetLen }, (_, idx) => arr[idx] ?? '');
}

function normalizeFloodPresetConfig(raw: Record<string, unknown>): FloodPresetConfig {
  const toDelayStr = (primary: unknown, secondary: unknown, fallback: string): string => {
    const val = primary ?? secondary;
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(Math.max(0, Math.floor(val)));
    }
    if (typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val.trim()))) {
      return String(Math.max(0, Math.floor(Number(val.trim()))));
    }
    return fallback;
  };

  return {
    roomId: typeof raw.roomId === 'string' ? raw.roomId.trim() : '',
    delayFlood: toDelayStr(raw.delayFlood, raw.delayFloodMs, '2'),
    delayRollflood: toDelayStr(raw.delayRollflood, raw.delayRollfloodMs, '75'),
    delayFastroll: toDelayStr(raw.delayFastroll, raw.delayFastrollMs, '50'),
    messages: normalizeFloodMessages(raw.messages),
  };
}

function loadFloodPresets(): SavedFloodPreset[] {
  try {
    const raw = localStorage.getItem(FLOOD_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p): p is Partial<SavedFloodPreset> => Boolean(p && typeof p === 'object'))
      .map((p) => ({
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : 'floodset1',
        format: p.format === 'TXT' ? 'TXT' : 'JSON',
        config:
          p.config && typeof p.config === 'object'
            ? normalizeFloodPresetConfig(p.config as unknown as Record<string, unknown>)
            : normalizeFloodPresetConfig({}),
        updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
      }));
  } catch {
    return [];
  }
}

function parseFloodPresetContent(
  text: string,
  fileName = ''
): { format: 'JSON' | 'TXT'; config: FloodPresetConfig } {
  const trimmed = text.trim();
  const isJson = fileName.toLowerCase().endsWith('.json') || trimmed.startsWith('{');
  if (isJson) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Struktur JSON preset flood tidak valid.');
    }
    const inner =
      parsed.config && typeof parsed.config === 'object' && !Array.isArray(parsed.config)
        ? (parsed.config as Record<string, unknown>)
        : parsed;
    return { format: 'JSON', config: normalizeFloodPresetConfig(inner) };
  }

  const lines = text.split(/\r?\n/);
  const rawMap: Record<string, unknown> = {};
  const indexedMsgs: Array<{ idx: number; val: string }> = [];
  const plainLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0) {
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1);
      const msgMatch = /^msg(\d+)$/i.exec(key);
      if (msgMatch) {
        const idx = Math.max(0, Number.parseInt(msgMatch[1], 10) - 1);
        indexedMsgs.push({ idx, val });
      } else {
        rawMap[key] = val.trim();
      }
    } else {
      plainLines.push(line.trim());
    }
  }

  if (indexedMsgs.length > 0) {
    const maxIdx = indexedMsgs.reduce((m, item) => Math.max(m, item.idx), INITIAL_TEXTBOX_COUNT - 1);
    const msgs = Array.from({ length: maxIdx + 1 }, () => '');
    for (const item of indexedMsgs) {
      msgs[item.idx] = item.val;
    }
    rawMap.messages = msgs;
  } else if (plainLines.length > 0 && Object.keys(rawMap).length === 0) {
    rawMap.messages = plainLines;
  }

  if (
    Object.keys(rawMap).length === 0 &&
    indexedMsgs.length === 0 &&
    plainLines.length === 0
  ) {
    throw new Error('File TXT preset flood kosong.');
  }

  return { format: 'TXT', config: normalizeFloodPresetConfig(rawMap) };
}

export const FloodView: React.FC<FloodViewProps> = memo(({
  theme,
  accounts,
  floodRun,
  floodRoomInput,
  onChangeFloodRoomInput,
  onNotify,
}) => {
  const [messages, setMessages] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('migpy_flood_active_cfg_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as { messages?: unknown };
        if (Array.isArray(parsed.messages)) return normalizeFloodMessages(parsed.messages);
      }
    } catch {
      // ignore
    }
    return Array.from({ length: INITIAL_TEXTBOX_COUNT }, () => '');
  });
  const [delayFlood, setDelayFlood] = useState<string>(() => {
    try {
      const raw = localStorage.getItem('migpy_flood_active_cfg_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as { delayFlood?: unknown };
        if (typeof parsed.delayFlood === 'string') return parsed.delayFlood;
      }
    } catch {
      // ignore
    }
    return '2';
  });
  const [delayRollflood, setDelayRollflood] = useState<string>(() => {
    try {
      const raw = localStorage.getItem('migpy_flood_active_cfg_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as { delayRollflood?: unknown };
        if (typeof parsed.delayRollflood === 'string') return parsed.delayRollflood;
      }
    } catch {
      // ignore
    }
    return '75';
  });
  const [delayFastroll, setDelayFastroll] = useState<string>(() => {
    try {
      const raw = localStorage.getItem('migpy_flood_active_cfg_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as { delayFastroll?: unknown };
        if (typeof parsed.delayFastroll === 'string') return parsed.delayFastroll;
      }
    } catch {
      // ignore
    }
    return '50';
  });
  const [presetName, setPresetName] = useState<string>('');
  const [presetFormat, setPresetFormat] = useState<'JSON' | 'TXT'>('JSON');
  const [savedPresets, setSavedPresets] = useState<SavedFloodPreset[]>(loadFloodPresets);
  const [showLoadDrawer, setShowLoadDrawer] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    try {
      localStorage.setItem(
        'migpy_flood_active_cfg_v1',
        JSON.stringify({ messages, delayFlood, delayRollflood, delayFastroll })
      );
    } catch {
      // ignore
    }
  }, [messages, delayFlood, delayRollflood, delayFastroll]);

  const readyCount = accounts.filter((a) => a.phase === 'ready').length;
  const totalAccounts = accounts.length;
  const filledCount = messages.filter((m) => m.trim().length > 0).length;

  const handleUpdateMessage = (index: number, value: string) => {
    setMessages((prev) => {
      const next = [...prev];
      next[index] = value;
      return next;
    });
  };

  const handleAddTextbox = () => {
    setMessages((prev) => [...prev, '']);
  };

  const handleRemoveTextbox = (index: number) => {
    setMessages((prev) => {
      if (prev.length <= INITIAL_TEXTBOX_COUNT) return prev;
      return prev.filter((_, i) => i !== index);
    });
  };

  const handleStartFlood = async (mode: FloodMode) => {
    const cleanRoom = floodRoomInput.trim();
    if (!cleanRoom) {
      onNotify('error', 'Nama Room Flood wajib diisi.');
      return;
    }
    const cleanMessages = messages.map((m) => m.trim()).filter((m) => m.length > 0);
    if (mode !== 'fastroll' && cleanMessages.length === 0) {
      onNotify('error', 'Isi minimal 1 textbox pesan terlebih dahulu.');
      return;
    }

    setBusyAction(mode);
    try {
      await apiRequest('/api/flood/run', 'POST', {
        roomId: cleanRoom,
        mode,
        messages,
        delayFloodMs: parseDelayDraft(delayFlood, 2),
        delayRollfloodMs: parseDelayDraft(delayRollflood, 75),
        delayFastrollMs: parseDelayDraft(delayFastroll, 50),
      });
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopFlood = async () => {
    setBusyAction('stop');
    try {
      await apiRequest('/api/flood/stop', 'POST');
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyAction(null);
    }
  };

  const applyFloodPresetConfig = (cfg: FloodPresetConfig) => {
    if (cfg.roomId) {
      onChangeFloodRoomInput(cfg.roomId);
    }
    setDelayFlood(cfg.delayFlood);
    setDelayRollflood(cfg.delayRollflood);
    setDelayFastroll(cfg.delayFastroll);
    setMessages(normalizeFloodMessages(cfg.messages));
  };

  const handleSaveFloodPreset = () => {
    const cleanName = presetName.trim().replace(/\.(json|txt)$/i, '') || 'floodset1';
    const cfgToSave: FloodPresetConfig = {
      roomId: floodRoomInput.trim(),
      delayFlood: String(parseDelayDraft(delayFlood, 2)),
      delayRollflood: String(parseDelayDraft(delayRollflood, 75)),
      delayFastroll: String(parseDelayDraft(delayFastroll, 50)),
      messages: [...messages],
    };
    const entry: SavedFloodPreset = {
      name: cleanName,
      format: presetFormat,
      config: cfgToSave,
      updatedAt: new Date().toISOString(),
    };
    const nextList = [
      entry,
      ...savedPresets.filter((p) => p.name.toLowerCase() !== cleanName.toLowerCase()),
    ].slice(0, 20);
    setSavedPresets(nextList);
    localStorage.setItem(FLOOD_PRESETS_KEY, JSON.stringify(nextList));

    const content =
      presetFormat === 'JSON'
        ? JSON.stringify(cfgToSave, null, 2)
        : [
            `roomId=${cfgToSave.roomId}`,
            `delayFlood=${cfgToSave.delayFlood}`,
            `delayRollflood=${cfgToSave.delayRollflood}`,
            `delayFastroll=${cfgToSave.delayFastroll}`,
            ...cfgToSave.messages.map((msg, idx) => `msg${idx + 1}=${msg}`),
          ].join('\n');
    const filename = `${cleanName}.${presetFormat.toLowerCase()}`;
    const mime = presetFormat === 'JSON' ? 'application/json' : 'text/plain';
    const res = exportPresetFile(filename, content, mime, 'download');
    if (res.ok) {
      onNotify(
        'success',
        res.savedToAndroid && res.location
          ? `Preset flood "${filename}" disimpan di ${res.location}.`
          : `Preset flood "${filename}" disimpan.`
      );
    } else {
      onNotify('success', `Preset flood "${cleanName}" disimpan di browser.`);
    }
  };

  const handleImportFloodFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const { format, config } = parseFloodPresetContent(text, file.name);
      const importedName = file.name.replace(/\.(json|txt)$/i, '').trim() || 'floodset_import';
      const entry: SavedFloodPreset = {
        name: importedName,
        format,
        config,
        updatedAt: new Date().toISOString(),
      };
      const nextList = [
        entry,
        ...savedPresets.filter((p) => p.name.toLowerCase() !== importedName.toLowerCase()),
      ].slice(0, 20);
      setSavedPresets(nextList);
      localStorage.setItem(FLOOD_PRESETS_KEY, JSON.stringify(nextList));
      setPresetName(importedName);
      setPresetFormat(format);
      applyFloodPresetConfig(config);
      setShowLoadDrawer(false);
      onNotify('success', `Preset flood "${file.name}" dimuat.`);
    } catch {
      onNotify('error', 'Format file preset flood harus .json atau .txt yang valid.');
    } finally {
      e.target.value = '';
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-3">
      {/* Delays & Flood Controls */}
      <section className={`rounded-xl border p-3.5 sm:p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
        <div
          className={`flex flex-wrap items-center justify-between gap-2 border-b pb-2.5 text-xs font-mono ${theme.cardBorder}`}
        >
          <span className={theme.textMuted}>
            Room Flood <strong className={theme.textPrimary}>{floodRoomInput.trim() || '-'}</strong>
          </span>
          <div className="flex flex-wrap items-center gap-2.5">
            <span className={theme.textMuted}>
              Socket{' '}
              <strong className={readyCount > 0 ? 'text-emerald-400' : theme.textPrimary}>
                {readyCount}/{totalAccounts}
              </strong>
            </span>
            <span aria-hidden="true" className={theme.textMuted}>·</span>
            <span className={theme.textMuted}>
              Teks <strong className={theme.textPrimary}>{filledCount}/{messages.length}</strong>
            </span>
            <span aria-hidden="true" className={theme.textMuted}>·</span>
            <span className={theme.textMuted}>
              Terkirim <strong className="text-[#D6F943]">{floodRun.sentCount}</strong>
            </span>
          </div>
        </div>

        {/* ROOM FLOOD (terpisah dari tab DUEL) */}
        <label htmlFor="flood-room-input" className="block space-y-1">
          <span className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
            ROOM FLOOD
          </span>
          <input
            id="flood-room-input"
            name="floodRoom"
            type="text"
            autoComplete="off"
            value={floodRoomInput}
            onChange={(e) => onChangeFloodRoomInput(e.target.value)}
            placeholder="Masukkan nama room khusus flood"
            className={`h-10 w-full rounded-lg border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
          />
        </label>

        {/* DELAY FLOOD / DELAY ROLLFLOOD / DELAY FASTROLL */}
        <div className="grid grid-cols-3 gap-2">
          <label className="block space-y-1">
            <span className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
              DELAY FLOOD
            </span>
            <input
              type="number"
              min={0}
              value={delayFlood}
              onChange={(e) => setDelayFlood(e.target.value)}
              className={`h-10 w-full rounded-lg border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          <label className="block space-y-1">
            <span className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
              DELAY ROLLFLOOD
            </span>
            <input
              type="number"
              min={0}
              value={delayRollflood}
              onChange={(e) => setDelayRollflood(e.target.value)}
              className={`h-10 w-full rounded-lg border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          <label className="block space-y-1">
            <span className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
              DELAY FASTROLL
            </span>
            <input
              type="number"
              min={0}
              value={delayFastroll}
              onChange={(e) => setDelayFastroll(e.target.value)}
              className={`h-10 w-full rounded-lg border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>
        </div>

        {/* FLOOD / ROLLFLOOD / FASTROLL / STOP */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <button
            type="button"
            disabled={floodRun.running || busyAction !== null}
            onClick={() => void handleStartFlood('flood')}
            className={`flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap transition-colors disabled:opacity-45 ${
              theme.limeBtn
            } ${floodRun.running && floodRun.mode === 'flood' ? 'ring-2 ring-white/40 opacity-100!' : ''}`}
          >
            <Flame className="h-3.5 w-3.5 shrink-0" />
            <span>{floodRun.running && floodRun.mode === 'flood' ? 'FLOOD AKTIF' : 'FLOOD'}</span>
          </button>

          <button
            type="button"
            disabled={floodRun.running || busyAction !== null}
            onClick={() => void handleStartFlood('rollflood')}
            className={`flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap transition-colors disabled:opacity-45 ${
              theme.emeraldBtn
            } ${floodRun.running && floodRun.mode === 'rollflood' ? 'ring-2 ring-white/40 opacity-100!' : ''}`}
          >
            <Repeat className="h-3.5 w-3.5 shrink-0" />
            <span>
              {floodRun.running && floodRun.mode === 'rollflood' ? 'ROLL AKTIF' : 'ROLLFLOOD'}
            </span>
          </button>

          <button
            type="button"
            disabled={floodRun.running || busyAction !== null}
            onClick={() => void handleStartFlood('fastroll')}
            className={`flex h-10 items-center justify-center gap-1.5 rounded-lg bg-amber-400 px-3 text-xs font-extrabold uppercase tracking-wider text-slate-950 whitespace-nowrap hover:bg-amber-300 transition-colors disabled:opacity-45 ${
              floodRun.running && floodRun.mode === 'fastroll' ? 'ring-2 ring-white/40 opacity-100!' : ''
            }`}
          >
            <Zap className="h-3.5 w-3.5 shrink-0" />
            <span>
              {floodRun.running && floodRun.mode === 'fastroll' ? 'FAST AKTIF' : 'FASTROLL'}
            </span>
          </button>

          <button
            type="button"
            disabled={!floodRun.running || busyAction === 'stop'}
            onClick={() => void handleStopFlood()}
            className={`flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap transition-colors disabled:opacity-45 ${theme.coralBtn}`}
          >
            <Square className="h-3.5 w-3.5 shrink-0" />
            <span>STOP</span>
          </button>
        </div>

        <p className={`text-xs font-mono ${floodRun.running ? 'text-emerald-400' : theme.textMuted}`}>
          {floodRun.statusText}
        </p>
      </section>

      {/* 5+ Dynamic Message Textboxes */}
      <section className={`rounded-xl border p-3.5 sm:p-4 space-y-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
        <div className="flex items-center justify-between gap-2">
          <span className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
            TEXTBOX FLOOD ({messages.length})
          </span>
          <button
            type="button"
            onClick={handleAddTextbox}
            aria-label="Tambah textbox flood"
            className={`inline-flex h-8 w-10 items-center justify-center rounded-xl text-sm font-extrabold transition-colors ${theme.limeBtn}`}
          >
            <Plus className="h-4 w-4 stroke-[2.5]" />
          </button>
        </div>

        <div className="space-y-2">
          {messages.map((value, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <span
                className={`w-5 shrink-0 text-right text-xs font-mono font-semibold tabular-nums ${theme.textMuted}`}
              >
                {idx + 1}
              </span>
              <input
                type="text"
                value={value}
                onChange={(e) => handleUpdateMessage(idx, e.target.value)}
                className={`h-10 flex-1 rounded-lg border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              {idx >= INITIAL_TEXTBOX_COUNT && (
                <button
                  type="button"
                  onClick={() => handleRemoveTextbox(idx)}
                  aria-label={`Hapus textbox ${idx + 1}`}
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border transition-colors hover:text-rose-400 ${theme.inputBg} ${theme.inputBorder} ${theme.textMuted}`}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* SAVELOAD Flood Settings */}
      <section className={`rounded-xl border p-3.5 sm:p-4 space-y-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
        <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
          SAVELOAD FLOOD
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={presetName}
            onChange={(e) => setPresetName(e.target.value)}
            className={`h-10 min-w-[110px] flex-1 rounded-xl border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
          />
          <select
            aria-label="Format preset flood"
            value={presetFormat}
            onChange={(e) => setPresetFormat(e.target.value as 'JSON' | 'TXT')}
            className={`h-10 rounded-xl border px-2.5 text-xs font-bold uppercase outline-none ${theme.inputBg} ${theme.inputBorder}`}
          >
            <option value="JSON">JSON</option>
            <option value="TXT">TXT</option>
          </select>
          <button
            type="button"
            onClick={handleSaveFloodPreset}
            className={`inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.limeBtn}`}
          >
            <Save className="h-3.5 w-3.5" />
            <span>SAVE FLOOD</span>
          </button>
          <button
            type="button"
            onClick={() => setShowLoadDrawer((prev) => !prev)}
            className={`inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.darkBtn}`}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span>LOAD FLOOD</span>
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,.txt"
            className="hidden"
            onChange={(e) => void handleImportFloodFile(e)}
          />
        </div>

        {showLoadDrawer && (
          <div className={`space-y-2 rounded-xl border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">Preset Pengaturan Flood</span>
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="text-xs font-bold text-[#D6F943] hover:underline"
              >
                + Import File (.json/.txt)
              </button>
            </div>
            {savedPresets.length === 0 ? (
              <p className={`text-xs ${theme.textMuted}`}>
                Belum ada preset flood tersimpan di browser ini.
              </p>
            ) : (
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {savedPresets.map((p) => (
                  <div
                    key={p.name}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${theme.cardBorder}`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        applyFloodPresetConfig(p.config);
                        setPresetName(p.name);
                        setPresetFormat(p.format);
                        setShowLoadDrawer(false);
                        onNotify('success', `Preset flood "${p.name}" dimuat.`);
                      }}
                      className="flex flex-1 items-center justify-between text-left font-mono text-xs hover:text-[#D6F943]"
                    >
                      <span>{p.name}.{p.format.toLowerCase()}</span>
                      <span className="text-[10px] text-slate-400">Muat</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Hapus preset flood ${p.name}`}
                      onClick={() => {
                        const filtered = savedPresets.filter((x) => x.name !== p.name);
                        setSavedPresets(filtered);
                        localStorage.setItem(FLOOD_PRESETS_KEY, JSON.stringify(filtered));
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
  );
});
