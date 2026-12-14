import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownUp,
  ArrowLeft,
  ArrowRight,
  ArrowUpDown,
  BarChart2,
  Check,
  Crosshair,
  FolderOpen,
  List,
  RotateCcw,
  RotateCw,
  Save,
  Send,
  Shuffle,
  Square,
  Timer,
  Trash2,
  Users,
  Zap,
} from 'lucide-react';
import type {
  KickMethod,
  MigPyAccountState,
  ProtocolLogEntry,
  RoomDetails,
  RoomTextEvent,
  TargetOrder,
  VoteKickConfig,
  VoteKickRunState,
} from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';
import { AnalysModal } from './AnalysModal';

interface DuelViewProps {
  theme: UiThemeTokens;
  accounts: MigPyAccountState[];
  rooms: Record<string, RoomDetails>;
  roomEvents: RoomTextEvent[];
  voteKickConfig: VoteKickConfig;
  voteKickRun: VoteKickRunState;
  kickedTargets: string[];
  logs: ProtocolLogEntry[];
  roomInput: string;
  onChangeRoomInput: (next: string) => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

interface SavedDuelPreset {
  name: string;
  format: 'JSON' | 'TXT';
  config: Partial<VoteKickConfig>;
}

const DUEL_PRESETS_KEY = 'migpy_duel_presets_v1';

function loadDuelPresets(): SavedDuelPreset[] {
  try {
    const raw = localStorage.getItem(DUEL_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedDuelPreset[]) : [];
  } catch {
    return [];
  }
}

export const DuelView: React.FC<DuelViewProps> = ({
  theme,
  accounts,
  rooms,
  roomEvents,
  voteKickConfig,
  voteKickRun,
  kickedTargets,
  logs,
  roomInput,
  onChangeRoomInput,
  onNotify,
}) => {
  const [localCfg, setLocalCfg] = useState<VoteKickConfig>(voteKickConfig);
  const [countdownMs, setCountdownMs] = useState<number>(60000);
  const [timerRunning, setTimerRunning] = useState<boolean>(false);
  const [quickMsg, setQuickMsg] = useState<string>('');
  const [presetName, setPresetName] = useState<string>('kickset1');
  const [presetFormat, setPresetFormat] = useState<'JSON' | 'TXT'>('JSON');
  const [savedPresets, setSavedPresets] = useState<SavedDuelPreset[]>(loadDuelPresets);
  const [showLoadSet, setShowLoadSet] = useState(false);
  const [analysOpen, setAnalysOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setLocalCfg(voteKickConfig);
  }, [voteKickConfig]);

  useEffect(() => {
    if (!timerRunning) return;
    const id = setInterval(() => {
      setCountdownMs((prev) => {
        if (prev <= 100) {
          setTimerRunning(false);
          return 0;
        }
        return prev - 100;
      });
    }, 100);
    return () => clearInterval(id);
  }, [timerRunning]);

  const activeRoomKey = useMemo(() => {
    const trimmed = roomInput.trim().toLowerCase();
    return Object.keys(rooms).find((k) => k.toLowerCase() === trimmed) || roomInput.trim();
  }, [rooms, roomInput]);

  const roomUsers = rooms[activeRoomKey]?.users ?? [];
  const readyCount = accounts.filter((a) => a.phase === 'ready').length;
  const totalCount = accounts.length;

  const pushConfigPatch = (patch: Partial<VoteKickConfig>) => {
    setLocalCfg((prev) => ({ ...prev, ...patch }));
    void apiRequest('/api/votekick/config', 'POST', patch).catch((err: Error) =>
      onNotify('error', err.message)
    );
  };

  const toggleTarget = (username: string) => {
    const exists = localCfg.targets.some(
      (t) => t.toLowerCase() === username.toLowerCase()
    );
    const nextTargets = exists
      ? localCfg.targets.filter((t) => t.toLowerCase() !== username.toLowerCase())
      : [...localCfg.targets, username];
    pushConfigPatch({ targets: nextTargets });
  };

  const handleEnterAll = async () => {
    const roomId = roomInput.trim();
    if (!roomId) {
      onNotify('error', 'Masukkan nama ROOM terlebih dahulu.');
      return;
    }
    setBusy('enter');
    try {
      await apiRequest('/api/rooms/join', 'POST', { roomId, accountId: 'ALL' });
      pushConfigPatch({ roomId });
      onNotify('success', `Mengirim ENTER ALL ke room "${roomId}".`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleLeaveAll = async () => {
    const roomId = roomInput.trim();
    if (!roomId) {
      onNotify('error', 'Masukkan nama ROOM terlebih dahulu.');
      return;
    }
    setBusy('leave');
    try {
      await apiRequest('/api/rooms/leave', 'POST', { roomId, accountId: 'ALL' });
      onNotify('success', `Mengirim LEAVE ALL dari room "${roomId}".`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleListUser = async () => {
    const roomId = roomInput.trim();
    if (!roomId) {
      onNotify('error', 'Masukkan nama ROOM terlebih dahulu.');
      return;
    }
    setBusy('list');
    try {
      const res = await apiRequest<{ room: RoomDetails }>('/api/rooms/users', 'POST', {
        roomId,
      });
      pushConfigPatch({ roomId });
      onNotify('success', `${res.room.users.length} user ditemukan di room "${roomId}".`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleSendQuickMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = quickMsg.trim();
    if (!content) return;
    try {
      await apiRequest('/api/rooms/message', 'POST', {
        accountId: 'ALL',
        roomId: roomInput.trim(),
        content,
      });
      setQuickMsg('');
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  };

  const handleKickAllOrStop = async () => {
    if (voteKickRun.running) {
      try {
        await apiRequest('/api/votekick/stop', 'POST');
        onNotify('success', 'KICK ALL dihentikan.');
      } catch (err) {
        onNotify('error', (err as Error).message);
      }
      return;
    }
    try {
      await apiRequest('/api/votekick/run', 'POST', {
        ...localCfg,
        roomId: roomInput.trim(),
      });
      onNotify('success', 'Eksekusi KICK ALL selesai.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  };

  const handleSaveSet = () => {
    const name = presetName.trim() || 'kickset1';
    const entry: SavedDuelPreset = {
      name,
      format: presetFormat,
      config: localCfg,
    };
    const next = [
      entry,
      ...savedPresets.filter((p) => p.name.toLowerCase() !== name.toLowerCase()),
    ].slice(0, 20);
    setSavedPresets(next);
    localStorage.setItem(DUEL_PRESETS_KEY, JSON.stringify(next));

    const content =
      presetFormat === 'JSON'
        ? JSON.stringify(localCfg, null, 2)
        : Object.entries(localCfg)
            .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : String(v)}`)
            .join('\n');
    const blob = new Blob([content], {
      type: presetFormat === 'JSON' ? 'application/json' : 'text/plain',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name}.${presetFormat.toLowerCase()}`;
    a.click();
    URL.revokeObjectURL(url);
    onNotify('success', `Setelan "${name}" disimpan.`);
  };

  const handleImportSet = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Partial<VoteKickConfig>;
      pushConfigPatch(parsed);
      setShowLoadSet(false);
      onNotify('success', `Setelan "${file.name}" dimuat.`);
    } catch {
      onNotify('error', 'File setelan harus berformat JSON yang valid.');
    } finally {
      e.target.value = '';
    }
  };

  const targetOrderLabel =
    localCfg.targetOrder === 'ascending'
      ? 'Urutan 1-10'
      : localCfg.targetOrder === 'descending'
        ? 'Urutan 10-1'
        : 'Acak';

  const methodSummaryLabel =
    localCfg.kickMethod === 'rotary'
      ? `Rotary · /${localCfg.socketDelayApply} socket · /${localCfg.targetDelayApply} target`
      : `Loop-Tail · /${localCfg.socketDelayApply} socket · /${localCfg.targetDelayApply} target`;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
      {/* Left Column: USER/TARGET Dual List + Room Controls + Status Strip */}
      <div className="space-y-4 lg:col-span-5">
        <section className={`rounded-2xl border p-4 sm:p-5 space-y-3.5 ${theme.cardBg} ${theme.cardBorder}`}>
          {/* Dual List: USER & TARGET */}
          <div className="grid grid-cols-2 gap-3">
            {/* USER Panel */}
            <div className={`flex h-64 flex-col rounded-xl border ${theme.inputBg} border-sky-500/25`}>
              <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-2.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Users className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                  <span className="text-[11px] font-bold uppercase tracking-wider">USER</span>
                </div>
                <span className="inline-flex h-6 min-w-[24px] items-center justify-center rounded-full bg-sky-600 px-1.5 font-mono text-[11px] font-bold tabular-nums text-white">
                  {roomUsers.length}
                </span>
              </div>
              <div className="flex-1 overflow-y-auto p-2 space-y-1">
                {roomUsers.length === 0 ? (
                  <div className="flex h-full items-center justify-center px-2 text-center text-xs text-slate-500">
                    Klik LIST USER
                  </div>
                ) : (
                  roomUsers.map((u) => {
                    const isSelected = localCfg.targets.some(
                      (t) => t.toLowerCase() === u.username.toLowerCase()
                    );
                    const isSelf = accounts.some(
                      (a) => a.username.toLowerCase() === u.username.toLowerCase()
                    );
                    return (
                      <button
                        key={u.username}
                        type="button"
                        disabled={isSelf}
                        onClick={() => toggleTarget(u.username)}
                        className={`flex min-h-[38px] w-full items-center justify-between gap-1.5 rounded-lg px-2.5 text-left text-xs font-mono transition-colors ${
                          isSelf
                            ? 'opacity-45 cursor-not-allowed text-slate-400'
                            : isSelected
                              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                              : 'hover:bg-white/5 text-slate-200'
                        }`}
                      >
                        <span className="truncate">{u.username}</span>
                        {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* TARGET Panel */}
            <div className={`flex h-64 flex-col rounded-xl border ${theme.inputBg} border-purple-500/30`}>
              <div className="flex items-center justify-between gap-1.5 border-b border-white/10 px-3 py-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Crosshair className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                  <span className="text-[11px] font-bold uppercase tracking-wider">TARGET</span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="inline-flex h-6 min-w-[24px] items-center justify-center rounded-full bg-purple-600 px-1.5 font-mono text-[11px] font-bold tabular-nums text-white">
                    {localCfg.targets.length}
                  </span>
                  <button
                    type="button"
                    aria-label="Hapus semua target"
                    onClick={() => pushConfigPatch({ targets: [] })}
                    className={`inline-flex h-7 w-7 items-center justify-center rounded-lg ${theme.darkBtn}`}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-slate-400" />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-2 space-y-1">
                {localCfg.targets.length === 0 ? (
                  <div className="flex h-full items-center justify-center px-2 text-center text-xs text-slate-500">
                    Tap user di daftar USER
                  </div>
                ) : (
                  localCfg.targets.map((target) => (
                    <button
                      key={target}
                      type="button"
                      onClick={() => toggleTarget(target)}
                      className="flex min-h-[38px] w-full items-center justify-between gap-1.5 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 text-left font-mono text-xs text-rose-200 hover:bg-rose-500/20"
                    >
                      <span className="truncate">{target}</span>
                      <span className="text-[10px] text-rose-400">×</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* ROOM Input */}
          <label className="block space-y-1.5">
            <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              ROOM
            </span>
            <input
              type="text"
              value={roomInput}
              onChange={(e) => {
                onChangeRoomInput(e.target.value);
                setLocalCfg((prev) => ({ ...prev, roomId: e.target.value }));
              }}
              placeholder="goths"
              className={`min-h-[46px] w-full rounded-xl border px-3.5 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          {/* ENTER ALL & LEAVE ALL */}
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              disabled={busy === 'enter'}
              onClick={() => void handleEnterAll()}
              className={`flex min-h-[46px] items-center justify-center gap-2 rounded-xl text-xs font-bold uppercase tracking-wider disabled:opacity-50 ${theme.darkBtn}`}
            >
              <ArrowRight className="h-3.5 w-3.5" />
              <span>ENTER ALL</span>
            </button>
            <button
              type="button"
              disabled={busy === 'leave'}
              onClick={() => void handleLeaveAll()}
              className={`flex min-h-[46px] items-center justify-center gap-2 rounded-xl text-xs font-bold uppercase tracking-wider disabled:opacity-50 ${theme.darkBtn}`}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>LEAVE ALL</span>
            </button>
          </div>

          {/* LIST USER */}
          <button
            type="button"
            disabled={busy === 'list'}
            onClick={() => void handleListUser()}
            className={`flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-transform active:scale-[0.99] disabled:opacity-50 ${theme.emeraldBtn}`}
          >
            <List className="h-4 w-4" />
            <span>{busy === 'list' ? 'MEMUAT...' : 'LIST USER'}</span>
          </button>

          {/* Compact Chat / Slash Sender */}
          <form onSubmit={handleSendQuickMessage} className="flex items-center gap-2">
            <input
              type="text"
              value={quickMsg}
              onChange={(e) => setQuickMsg(e.target.value)}
              placeholder="Kirim pesan room atau /kick user..."
              className={`min-h-[44px] flex-1 rounded-xl border px-3 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
            <button
              type="submit"
              aria-label="Kirim pesan"
              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold uppercase ${theme.darkBtn}`}
            >
              <Send className="h-3.5 w-3.5" />
              <span>KIRIM</span>
            </button>
          </form>

          {/* Timer Row */}
          <div className="flex items-center gap-2.5 pt-0.5">
            <button
              type="button"
              aria-label="Mulai atau hentikan timer"
              onClick={() => setTimerRunning((prev) => !prev)}
              className={`inline-flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-xl ${
                timerRunning ? 'bg-sky-500/20 border border-sky-400 text-sky-300' : theme.darkBtn
              }`}
            >
              <Timer className="h-4 w-4 text-sky-400" />
            </button>
            <input
              type="number"
              aria-label="Timer milidetik"
              value={countdownMs}
              onChange={(e) => setCountdownMs(Math.max(0, Number(e.target.value) || 0))}
              className={`min-h-[46px] flex-1 rounded-xl border px-3 text-center font-mono text-sm font-bold tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
            <button
              type="button"
              aria-label="Reset timer"
              onClick={() => {
                setTimerRunning(false);
                setCountdownMs(60000);
              }}
              className={`inline-flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-xl ${theme.darkBtn}`}
            >
              <RotateCcw className="h-4 w-4" />
            </button>
          </div>
        </section>

        {/* Status Strip */}
        <section className={`rounded-2xl border px-4 py-3.5 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs tabular-nums">
            <div className="flex flex-wrap items-center gap-2">
              <span>
                Socket Ready:{' '}
                <span className={readyCount > 0 ? 'font-bold text-emerald-400' : 'font-bold text-rose-400'}>
                  {readyCount}/{totalCount}
                </span>
              </span>
              <span className="text-slate-600">·</span>
              <span>
                Room:{' '}
                <span className="font-bold text-sky-400">
                  {
                    accounts.filter((a) =>
                      a.joinedRooms.some(
                        (r) => r.toLowerCase() === roomInput.trim().toLowerCase()
                      )
                    ).length
                  }
                  /{readyCount}
                </span>
              </span>
            </div>
            <div>
              Votes: <span className="font-bold text-rose-400">{voteKickRun.sent}</span>
              {' · '}
              Sukses: <span className="font-bold text-emerald-400">{voteKickRun.succeeded}</span>
              {' · '}
              Gagal: <span className="font-bold text-amber-400">{voteKickRun.failed}</span>
            </div>
          </div>
        </section>
      </div>

      {/* Right Column: Vote-Kick Configuration + SaveLoad + KICK ALL / ANALYS */}
      <div className="lg:col-span-7">
        <section className={`rounded-2xl border p-4 sm:p-5 space-y-4 ${theme.cardBg} ${theme.cardBorder}`}>
          {/* Row 1: TIMER KICKALL & KICK LIMIT */}
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                TIMER KICKALL (MS)
              </span>
              <input
                type="number"
                value={localCfg.timerKickAllMs}
                onChange={(e) =>
                  pushConfigPatch({ timerKickAllMs: Math.max(0, Number(e.target.value) || 0) })
                }
                className={`min-h-[46px] w-full rounded-xl border px-3.5 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1.5">
              <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                KICK LIMIT (/S)
              </span>
              <input
                type="number"
                value={localCfg.kickLimitPerSec}
                onChange={(e) =>
                  pushConfigPatch({ kickLimitPerSec: Math.max(1, Number(e.target.value) || 1) })
                }
                className={`min-h-[46px] w-full rounded-xl border px-3.5 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          {/* Row 2: DELAY SOCKET, DELAY TARGET, LOOP */}
          <div className="grid grid-cols-3 gap-2.5">
            <label className="block space-y-1.5" title="Jeda antar socket (ms)">
              <span className={`block text-[10px] sm:text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                DELAY SOCKET (MS)
              </span>
              <input
                type="number"
                min={0}
                value={localCfg.delaySocketMs}
                onChange={(e) =>
                  pushConfigPatch({ delaySocketMs: Math.max(0, Number(e.target.value) || 0) })
                }
                className={`min-h-[46px] w-full rounded-xl border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1.5" title="Jeda antar target (ms)">
              <span className={`block text-[10px] sm:text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                DELAY TARGET (MS)
              </span>
              <input
                type="number"
                min={0}
                value={localCfg.delayTargetMs}
                onChange={(e) =>
                  pushConfigPatch({ delayTargetMs: Math.max(0, Number(e.target.value) || 0) })
                }
                className={`min-h-[46px] w-full rounded-xl border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
            <label className="block space-y-1.5" title="Pengulangan putaran kick">
              <span className={`block text-[10px] sm:text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                LOOP
              </span>
              <input
                type="number"
                min={1}
                value={localCfg.loopCount}
                onChange={(e) =>
                  pushConfigPatch({ loopCount: Math.max(1, Number(e.target.value) || 1) })
                }
                className={`min-h-[46px] w-full rounded-xl border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          {/* TARGET ORDER */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className={`text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                TARGET ORDER
              </span>
              <span className={`font-mono text-[11px] ${theme.textMuted}`}>{targetOrderLabel}</span>
            </div>
            <div className={`grid grid-cols-3 gap-1.5 rounded-xl border p-1 ${theme.inputBg} ${theme.inputBorder}`}>
              {(
                [
                  { id: 'ascending', label: 'Ascending', Icon: ArrowUpDown },
                  { id: 'descending', label: 'Descending', Icon: ArrowDownUp },
                  { id: 'random', label: 'Random', Icon: Shuffle },
                ] as Array<{ id: TargetOrder; label: string; Icon: React.ComponentType<{ className?: string }> }>
              ).map(({ id, label, Icon }) => {
                const active = localCfg.targetOrder === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => pushConfigPatch({ targetOrder: id })}
                    className={`flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-semibold transition-colors ${
                      active
                        ? 'border border-emerald-500/45 bg-emerald-500/15 text-emerald-400'
                        : 'text-slate-300 hover:bg-white/5'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* METODE KICK */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className={`text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                METODE KICK
              </span>
              <span className={`font-mono text-[11px] ${theme.textMuted}`}>
                {methodSummaryLabel}
              </span>
            </div>
            <div className={`grid grid-cols-2 gap-2 rounded-xl border p-1 ${theme.inputBg} ${theme.inputBorder}`}>
              {(
                [
                  { id: 'loop-tail', label: 'Loop-Tail', Icon: Zap },
                  { id: 'rotary', label: 'Rotary', Icon: RotateCw },
                ] as Array<{ id: KickMethod; label: string; Icon: React.ComponentType<{ className?: string }> }>
              ).map(({ id, label, Icon }) => {
                const active = localCfg.kickMethod === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => pushConfigPatch({ kickMethod: id })}
                    className={`flex min-h-[44px] items-center justify-center gap-2 rounded-lg text-xs font-semibold transition-colors ${
                      active
                        ? 'border border-sky-500/50 bg-sky-500/15 text-sky-300'
                        : 'text-slate-300 hover:bg-white/5'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Nested Delay Apply Selectors */}
          <div className={`space-y-3 rounded-2xl border p-3.5 ${theme.inputBg} ${theme.inputBorder}`}>
            <div className="space-y-1.5 rounded-xl border border-white/5 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-300">
                  <Zap className="h-3.5 w-3.5 text-sky-400" />
                  <span>SOCKET DELAY APPLY</span>
                </span>
                <span className="font-mono text-[11px] text-sky-400">
                  Tiap {localCfg.socketDelayApply} socket
                </span>
              </div>
              <select
                aria-label="Socket delay apply"
                value={localCfg.socketDelayApply}
                onChange={(e) =>
                  pushConfigPatch({ socketDelayApply: Number(e.target.value) || 1 })
                }
                className={`min-h-[44px] w-full rounded-xl border px-3 text-xs font-mono outline-none ${theme.cardBg} ${theme.inputBorder}`}
              >
                {Array.from({ length: 10 }, (_, idx) => idx + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} — Setiap {n} Socket
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5 rounded-xl border border-white/5 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-300">
                  <Crosshair className="h-3.5 w-3.5 text-emerald-400" />
                  <span>TARGET DELAY APPLY</span>
                </span>
                <span className="font-mono text-[11px] text-emerald-400">
                  Tiap {localCfg.targetDelayApply} target
                </span>
              </div>
              <select
                aria-label="Target delay apply"
                value={localCfg.targetDelayApply}
                onChange={(e) =>
                  pushConfigPatch({ targetDelayApply: Number(e.target.value) || 1 })
                }
                className={`min-h-[44px] w-full rounded-xl border px-3 text-xs font-mono outline-none ${theme.cardBg} ${theme.inputBorder}`}
              >
                {Array.from({ length: 10 }, (_, idx) => idx + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} — Setiap {n} Target
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* SAVELOAD Kick Set */}
          <div className="space-y-2.5 pt-1">
            <span className={`block text-[11px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              SAVELOAD
            </span>
            <div className="flex flex-wrap items-center gap-2.5">
              <input
                type="text"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                placeholder="kickset1"
                className={`min-h-[46px] min-w-[120px] flex-1 rounded-xl border px-3.5 font-mono text-sm outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              <select
                aria-label="Format preset duel"
                value={presetFormat}
                onChange={(e) => setPresetFormat(e.target.value as 'JSON' | 'TXT')}
                className={`min-h-[46px] rounded-xl border px-3 text-xs font-bold uppercase outline-none ${theme.inputBg} ${theme.inputBorder}`}
              >
                <option value="JSON">JSON</option>
                <option value="TXT">TXT</option>
              </select>
              <button
                type="button"
                onClick={handleSaveSet}
                className={`inline-flex min-h-[46px] items-center gap-2 rounded-xl px-4 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.limeBtn}`}
              >
                <Save className="h-3.5 w-3.5" />
                <span>SAVE SET</span>
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowLoadSet((prev) => !prev)}
              className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl px-4 text-xs font-bold uppercase tracking-wider ${theme.darkBtn}`}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>LOAD SET</span>
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".json"
              className="hidden"
              onChange={(e) => void handleImportSet(e)}
            />

            {showLoadSet && (
              <div className={`space-y-2 rounded-xl border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">Preset Setelan Duel</span>
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="text-xs font-bold text-[#D6F943] hover:underline"
                  >
                    + Import .json
                  </button>
                </div>
                {savedPresets.length === 0 ? (
                  <p className={`text-xs ${theme.textMuted}`}>Belum ada preset duel tersimpan.</p>
                ) : (
                  <div className="space-y-1.5 max-h-32 overflow-y-auto">
                    {savedPresets.map((p) => (
                      <button
                        key={p.name}
                        type="button"
                        onClick={() => {
                          pushConfigPatch(p.config);
                          setPresetName(p.name);
                          setShowLoadSet(false);
                          onNotify('success', `Setelan "${p.name}" dimuat.`);
                        }}
                        className="flex w-full items-center justify-between rounded-lg border border-white/10 px-3 py-2 text-left font-mono text-xs hover:text-[#D6F943]"
                      >
                        <span>{p.name}.{p.format.toLowerCase()}</span>
                        <span className="text-[10px] text-slate-400">Muat</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Primary Bottom Actions: KICK ALL + ANALYS */}
          <div className="flex items-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => void handleKickAllOrStop()}
              className={`flex min-h-[50px] flex-1 items-center justify-center gap-2 rounded-xl text-xs font-extrabold uppercase tracking-wider transition-transform active:scale-[0.99] ${theme.coralBtn}`}
            >
              {voteKickRun.running ? (
                <>
                  <Square className="h-4 w-4" />
                  <span>
                    STOP KICK (Loop {voteKickRun.currentLoop}/{voteKickRun.totalLoops} · {voteKickRun.sent})
                  </span>
                </>
              ) : (
                <>
                  <Zap className="h-4 w-4" />
                  <span>KICK ALL</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => setAnalysOpen(true)}
              className={`inline-flex min-h-[50px] items-center justify-center gap-2 rounded-xl px-5 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.darkBtn}`}
            >
              <BarChart2 className="h-4 w-4 text-sky-400" />
              <span>ANALYS</span>
            </button>
          </div>
        </section>
      </div>

      <AnalysModal
        open={analysOpen}
        onClose={() => setAnalysOpen(false)}
        theme={theme}
        roomId={roomInput}
        accounts={accounts}
        roomEvents={roomEvents}
        voteKickRun={voteKickRun}
        kickedTargets={kickedTargets}
        logs={logs}
        onNotify={onNotify}
      />
    </div>
  );
};
