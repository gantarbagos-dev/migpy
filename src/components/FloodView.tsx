import React, { memo, useState } from 'react';
import {
  Flame,
  Hash,
  Plus,
  Repeat,
  Square,
  Trash2,
  Zap,
} from 'lucide-react';
import type { FloodMode, FloodRunState, MigPyAccountState } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';

interface FloodViewProps {
  theme: UiThemeTokens;
  accounts: MigPyAccountState[];
  floodRun: FloodRunState;
  roomInput: string;
  onChangeRoomInput: (next: string) => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const INITIAL_TEXTBOX_COUNT = 5;

function parseDelayDraft(raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.floor(parsed));
}

export const FloodView: React.FC<FloodViewProps> = memo(({
  theme,
  accounts,
  floodRun,
  roomInput,
  onChangeRoomInput,
  onNotify,
}) => {
  const [messages, setMessages] = useState<string[]>(() =>
    Array.from({ length: INITIAL_TEXTBOX_COUNT }, () => '')
  );
  const [delayFlood, setDelayFlood] = useState<string>('250');
  const [delayRollflood, setDelayRollflood] = useState<string>('250');
  const [delayFastroll, setDelayFastroll] = useState<string>('150');
  const [busyAction, setBusyAction] = useState<string | null>(null);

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
    const cleanRoom = roomInput.trim();
    if (!cleanRoom) {
      onNotify('error', 'Nama Room wajib diisi.');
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
        delayFloodMs: parseDelayDraft(delayFlood, 250),
        delayRollfloodMs: parseDelayDraft(delayRollflood, 250),
        delayFastrollMs: parseDelayDraft(delayFastroll, 150),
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

  return (
    <div className="mx-auto max-w-4xl space-y-3">
      {/* Room, Delays & Flood Controls */}
      <section className={`rounded-2xl border p-3.5 sm:p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
        <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
          <label className="block flex-1 space-y-1">
            <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              NAMA ROOM
            </span>
            <div className="relative flex items-center">
              <Hash className={`pointer-events-none absolute left-3 h-4 w-4 ${theme.textMuted}`} />
              <input
                type="text"
                value={roomInput}
                onChange={(e) => onChangeRoomInput(e.target.value)}
                placeholder="contoh: goths"
                className={`h-10 w-full rounded-xl border pl-9 pr-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </div>
          </label>

          <div
            className={`flex h-10 items-center justify-between sm:justify-end gap-3 rounded-xl border px-3 text-xs font-mono ${theme.inputBg} ${theme.inputBorder}`}
          >
            <span className={theme.textMuted}>
              Socket:{' '}
              <strong className={readyCount > 0 ? 'text-emerald-400' : theme.textPrimary}>
                {readyCount}/{totalAccounts}
              </strong>
            </span>
            <span className={theme.textMuted}>
              Teks: <strong className={theme.textPrimary}>{filledCount}/{messages.length}</strong>
            </span>
            <span className={theme.textMuted}>
              Terkirim: <strong className="text-[#D6F943]">{floodRun.sentCount}</strong>
            </span>
          </div>
        </div>

        {/* DELAY FLOOD / DELAY ROLLFLOOD / DELAY FASTROLL */}
        <div className="grid grid-cols-3 gap-2">
          <label className="block space-y-1">
            <span className={`block text-[10px] sm:text-[11px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
              DELAY FLOOD (MS)
            </span>
            <input
              type="number"
              min={0}
              value={delayFlood}
              onChange={(e) => setDelayFlood(e.target.value)}
              placeholder="250"
              className={`h-10 w-full rounded-xl border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          <label className="block space-y-1">
            <span className={`block text-[10px] sm:text-[11px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
              DELAY ROLLFLOOD (MS)
            </span>
            <input
              type="number"
              min={0}
              value={delayRollflood}
              onChange={(e) => setDelayRollflood(e.target.value)}
              placeholder="250"
              className={`h-10 w-full rounded-xl border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          <label className="block space-y-1">
            <span className={`block text-[10px] sm:text-[11px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
              DELAY FASTROLL (MS)
            </span>
            <input
              type="number"
              min={0}
              value={delayFastroll}
              onChange={(e) => setDelayFastroll(e.target.value)}
              placeholder="150"
              className={`h-10 w-full rounded-xl border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>
        </div>

        {/* FLOOD / ROLLFLOOD / FASTROLL / STOP */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <button
            type="button"
            disabled={floodRun.running || busyAction !== null}
            onClick={() => void handleStartFlood('flood')}
            className={`flex h-10 items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap transition-all disabled:opacity-45 ${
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
            className={`flex h-10 items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap transition-all disabled:opacity-45 ${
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
            className={`flex h-10 items-center justify-center gap-1.5 rounded-xl bg-amber-400 px-3 text-xs font-extrabold uppercase tracking-wider text-slate-950 whitespace-nowrap hover:bg-amber-300 transition-all disabled:opacity-45 ${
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
            className={`flex h-10 items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap transition-all disabled:opacity-45 ${theme.coralBtn}`}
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
      <section className={`rounded-2xl border p-3.5 sm:p-4 space-y-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
        <div className="flex items-center justify-between gap-2">
          <span className={`text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
            TEXTBOX FLOOD ({messages.length})
          </span>
          <button
            type="button"
            onClick={handleAddTextbox}
            aria-label="Tambah textbox flood"
            title="Tambah textbox"
            className={`inline-flex h-8 w-10 items-center justify-center rounded-xl text-sm font-extrabold transition-colors ${theme.limeBtn}`}
          >
            <Plus className="h-4 w-4 stroke-[2.5]" />
          </button>
        </div>

        <div className="space-y-2">
          {messages.map((value, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <span
                className={`flex h-10 w-8 shrink-0 items-center justify-center rounded-xl border text-xs font-mono font-bold tabular-nums ${theme.inputBg} ${theme.inputBorder} ${theme.textMuted}`}
              >
                {idx + 1}
              </span>
              <input
                type="text"
                value={value}
                onChange={(e) => handleUpdateMessage(idx, e.target.value)}
                placeholder={`Pesan ${idx + 1}`}
                className={`h-10 flex-1 rounded-xl border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              {idx >= INITIAL_TEXTBOX_COUNT && (
                <button
                  type="button"
                  onClick={() => handleRemoveTextbox(idx)}
                  aria-label={`Hapus textbox ${idx + 1}`}
                  title="Hapus textbox"
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border transition-colors hover:text-rose-400 ${theme.inputBg} ${theme.inputBorder} ${theme.textMuted}`}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
});
