import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  ShieldOff,
  Trash2,
  UserCheck,
  UserX,
  Zap,
} from 'lucide-react';
import type {
  GuardConfig,
  GuardRunState,
  KickMethod,
  MigPyAccountState,
  RoomDetails,
} from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';

interface GuardViewProps {
  theme: UiThemeTokens;
  accounts: MigPyAccountState[];
  rooms: Record<string, RoomDetails>;
  guardConfig: GuardConfig;
  guardRun: GuardRunState;
  roomInput: string;
  onChangeRoomInput: (next: string) => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

type GuardNumericKey = 'scanIntervalMs' | 'rejoinDelayMs' | 'delaySocketMs' | 'loopCount';

const GUARD_NUM_MIN: Record<GuardNumericKey, number> = {
  scanIntervalMs: 500,
  rejoinDelayMs: 0,
  delaySocketMs: 0,
  loopCount: 1,
};

function clampGuardNum(key: GuardNumericKey, raw: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return Math.max(GUARD_NUM_MIN[key], fallback);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return Math.max(GUARD_NUM_MIN[key], fallback);
  return Math.max(GUARD_NUM_MIN[key], Math.floor(parsed));
}

export const GuardView: React.FC<GuardViewProps> = memo(
  ({
    theme,
    accounts,
    rooms,
    guardConfig,
    guardRun,
    roomInput,
    onChangeRoomInput,
    onNotify,
  }) => {
    const [localCfg, setLocalCfg] = useState<GuardConfig>(guardConfig);
    const [numDrafts, setNumDrafts] = useState<Record<GuardNumericKey, string>>({
      scanIntervalMs: String(guardConfig.scanIntervalMs),
      rejoinDelayMs: String(guardConfig.rejoinDelayMs),
      delaySocketMs: String(guardConfig.delaySocketMs),
      loopCount: String(guardConfig.loopCount),
    });
    const focusedFieldRef = useRef<GuardNumericKey | null>(null);
    const [whitelistInput, setWhitelistInput] = useState('');
    const [busy, setBusy] = useState<string | null>(null);
    const [monitorTab, setMonitorTab] = useState<'room' | 'events'>('room');

    useEffect(() => {
      setLocalCfg(guardConfig);
      setNumDrafts((prev) => ({
        scanIntervalMs:
          focusedFieldRef.current === 'scanIntervalMs'
            ? prev.scanIntervalMs
            : String(guardConfig.scanIntervalMs),
        rejoinDelayMs:
          focusedFieldRef.current === 'rejoinDelayMs'
            ? prev.rejoinDelayMs
            : String(guardConfig.rejoinDelayMs),
        delaySocketMs:
          focusedFieldRef.current === 'delaySocketMs'
            ? prev.delaySocketMs
            : String(guardConfig.delaySocketMs),
        loopCount:
          focusedFieldRef.current === 'loopCount'
            ? prev.loopCount
            : String(guardConfig.loopCount),
      }));
    }, [guardConfig]);

    const cleanRoom = roomInput.trim() || localCfg.roomId.trim();
    const activeRoomDetails = useMemo(() => {
      if (!cleanRoom) return undefined;
      const lower = cleanRoom.toLowerCase();
      return Object.values(rooms).find((r) => r.roomId.toLowerCase() === lower);
    }, [rooms, cleanRoom]);

    const roomUsers = activeRoomDetails?.users ?? [];
    const readyAccounts = useMemo(
      () => accounts.filter((a) => a.phase === 'ready'),
      [accounts]
    );
    const selfSet = useMemo(
      () => new Set(accounts.map((a) => a.username.toLowerCase())),
      [accounts]
    );
    const whitelistSet = useMemo(
      () => new Set(localCfg.whitelist.map((w) => w.toLowerCase())),
      [localCfg.whitelist]
    );

    const inRoomCount = useMemo(() => {
      if (!cleanRoom) return 0;
      const lower = cleanRoom.toLowerCase();
      return readyAccounts.filter(
        (a) =>
          a.activeRoom?.toLowerCase() === lower ||
          a.joinedRooms.some((r) => r.toLowerCase() === lower)
      ).length;
    }, [readyAccounts, cleanRoom]);

    const intruderList = useMemo(
      () =>
        roomUsers.filter((u) => {
          const lower = u.username.toLowerCase();
          return !selfSet.has(lower) && !whitelistSet.has(lower);
        }),
      [roomUsers, selfSet, whitelistSet]
    );

    const pushConfigPatch = (patch: Partial<GuardConfig>) => {
      setLocalCfg((prev) => ({ ...prev, ...patch }));
      void apiRequest('/api/guard/config', 'POST', patch).catch((err: Error) => {
        onNotify('error', err.message);
      });
    };

    const handleNumericChange = (key: GuardNumericKey, raw: string) => {
      const digitsOnly = raw.replace(/[^\d]/g, '');
      setNumDrafts((prev) => ({ ...prev, [key]: digitsOnly }));
      if (digitsOnly !== '') {
        const clamped = clampGuardNum(key, digitsOnly, localCfg[key]);
        pushConfigPatch({ [key]: clamped });
      }
    };

    const handleNumericBlur = (key: GuardNumericKey) => {
      focusedFieldRef.current = null;
      const clamped = clampGuardNum(key, numDrafts[key], localCfg[key]);
      setNumDrafts((prev) => ({ ...prev, [key]: String(clamped) }));
      pushConfigPatch({ [key]: clamped });
    };

    const handleToggleGuard = async () => {
      if (guardRun.running) {
        setBusy('stop');
        try {
          await apiRequest('/api/guard/stop', 'POST');
          onNotify('success', 'Guard dihentikan.');
        } catch (err) {
          onNotify('error', (err as Error).message);
        } finally {
          setBusy(null);
        }
        return;
      }

      if (!cleanRoom) {
        onNotify('error', 'Nama Room Guard wajib diisi.');
        return;
      }
      setBusy('start');
      try {
        const payload: GuardConfig = {
          ...localCfg,
          roomId: cleanRoom,
          scanIntervalMs: clampGuardNum('scanIntervalMs', numDrafts.scanIntervalMs, localCfg.scanIntervalMs),
          rejoinDelayMs: clampGuardNum('rejoinDelayMs', numDrafts.rejoinDelayMs, localCfg.rejoinDelayMs),
          delaySocketMs: clampGuardNum('delaySocketMs', numDrafts.delaySocketMs, localCfg.delaySocketMs),
          loopCount: clampGuardNum('loopCount', numDrafts.loopCount, localCfg.loopCount),
        };
        await apiRequest('/api/guard/start', 'POST', payload);
        onNotify('success', `Guard aktif menjaga room "${cleanRoom}".`);
      } catch (err) {
        onNotify('error', (err as Error).message);
      } finally {
        setBusy(null);
      }
    };

    const handleScanRoom = async () => {
      if (!cleanRoom) {
        onNotify('error', 'Nama Room wajib diisi.');
        return;
      }
      setBusy('scan');
      try {
        const res = await apiRequest<{ room: RoomDetails }>('/api/rooms/users', 'POST', {
          roomId: cleanRoom,
        });
        onNotify('success', `${res.room.users.length} user terdeteksi di ${cleanRoom}.`);
      } catch (err) {
        onNotify('error', (err as Error).message);
      } finally {
        setBusy(null);
      }
    };

    const handleAddWhitelist = (rawNames?: string) => {
      const source = rawNames ?? whitelistInput;
      const incoming = source
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (incoming.length === 0) return;

      const existingLower = new Set(localCfg.whitelist.map((w) => w.toLowerCase()));
      const merged = [...localCfg.whitelist];
      for (const name of incoming) {
        if (!existingLower.has(name.toLowerCase())) {
          existingLower.add(name.toLowerCase());
          merged.push(name);
        }
      }
      if (!rawNames) setWhitelistInput('');
      pushConfigPatch({ whitelist: merged });
    };

    const handleRemoveWhitelist = (username: string) => {
      const lower = username.toLowerCase();
      pushConfigPatch({
        whitelist: localCfg.whitelist.filter((w) => w.toLowerCase() !== lower),
      });
    };

    const handleKickSingleIntruder = async (username: string) => {
      if (!cleanRoom) return;
      if (readyAccounts.length === 0) {
        onNotify('error', 'Belum ada socket yang ready.');
        return;
      }
      setBusy(`kick:${username}`);
      try {
        await apiRequest('/api/rooms/message', 'POST', {
          accountId: 'ALL',
          roomId: cleanRoom,
          content: `/kick ${username}`,
        });
        onNotify('success', `Perintah kick "${username}" dikirim dari ${readyAccounts.length} socket.`);
      } catch (err) {
        onNotify('error', (err as Error).message);
      } finally {
        setBusy(null);
      }
    };

    return (
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:items-start">
        {/* Left Column: Room, Protection Toggles, Timing & Start/Stop */}
        <div className="space-y-3 lg:col-span-5">
          <section className={`rounded-xl border p-3.5 sm:p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className={`h-4 w-4 ${guardRun.running ? 'text-emerald-400' : theme.textMuted}`} />
                <h2 className="text-sm font-bold uppercase tracking-wider">Room Guard</h2>
              </div>
              <span
                className={`font-mono text-[11px] font-bold uppercase ${
                  guardRun.running ? 'text-emerald-400' : theme.textMuted
                }`}
              >
                {guardRun.running ? 'AKTIF' : 'NONAKTIF'}
              </span>
            </div>

            {/* Room Input + Scan */}
            <div className="space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                ROOM DIJAGA
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={roomInput}
                  onChange={(e) => {
                    onChangeRoomInput(e.target.value);
                    setLocalCfg((prev) => ({ ...prev, roomId: e.target.value }));
                  }}
                  onBlur={() => {
                    const clean = roomInput.trim();
                    if (clean && clean !== guardConfig.roomId) {
                      pushConfigPatch({ roomId: clean });
                    }
                  }}
                  placeholder="goths"
                  className={`h-10 min-w-0 flex-1 rounded-lg border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="button"
                  disabled={busy === 'scan'}
                  onClick={() => void handleScanRoom()}
                  className={`inline-flex h-10 items-center gap-1.5 rounded-lg px-3 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 disabled:opacity-50 ${theme.darkBtn}`}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${busy === 'scan' ? 'animate-spin' : ''}`} />
                  <span>SCAN</span>
                </button>
              </div>
            </div>

            {/* Protection Toggles */}
            <div className={`divide-y ${theme.cardBorder} rounded-lg border ${theme.inputBg} ${theme.inputBorder}`}>
              <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-semibold">Auto Rejoin</p>
                  <p className={`text-[11px] truncate ${theme.textMuted}`}>
                    Masuk ulang otomatis jika socket ter-kick
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={localCfg.autoRejoin}
                  onChange={(e) => pushConfigPatch({ autoRejoin: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-[#10B981]"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-semibold">Auto Kick Intruder</p>
                  <p className={`text-[11px] truncate ${theme.textMuted}`}>
                    Kick user di luar whitelist &amp; troop
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={localCfg.autoKickIntruder}
                  onChange={(e) => pushConfigPatch({ autoKickIntruder: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-[#10B981]"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-semibold">Counter Vote</p>
                  <p className={`text-[11px] truncate ${theme.textMuted}`}>
                    Balas kick saat whitelist/troop divote
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={localCfg.counterVote}
                  onChange={(e) => pushConfigPatch({ counterVote: e.target.checked })}
                  className="h-4 w-4 shrink-0 accent-[#10B981]"
                />
              </label>
            </div>

            {/* Timing & Kick Parameters */}
            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1">
                <span className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
                  SCAN INTERVAL (MS)
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={numDrafts.scanIntervalMs}
                  onFocus={() => {
                    focusedFieldRef.current = 'scanIntervalMs';
                  }}
                  onBlur={() => handleNumericBlur('scanIntervalMs')}
                  onChange={(e) => handleNumericChange('scanIntervalMs', e.target.value)}
                  className={`h-10 w-full rounded-lg border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
              </label>
              <label className="block space-y-1">
                <span className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
                  REJOIN DELAY (MS)
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={numDrafts.rejoinDelayMs}
                  onFocus={() => {
                    focusedFieldRef.current = 'rejoinDelayMs';
                  }}
                  onBlur={() => handleNumericBlur('rejoinDelayMs')}
                  onChange={(e) => handleNumericChange('rejoinDelayMs', e.target.value)}
                  className={`h-10 w-full rounded-lg border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
              </label>
              <label className="block space-y-1">
                <span className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
                  DELAY SOCKET (MS)
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={numDrafts.delaySocketMs}
                  onFocus={() => {
                    focusedFieldRef.current = 'delaySocketMs';
                  }}
                  onBlur={() => handleNumericBlur('delaySocketMs')}
                  onChange={(e) => handleNumericChange('delaySocketMs', e.target.value)}
                  className={`h-10 w-full rounded-lg border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
              </label>
              <label className="block space-y-1">
                <span className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}>
                  LOOP KICK
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={numDrafts.loopCount}
                  onFocus={() => {
                    focusedFieldRef.current = 'loopCount';
                  }}
                  onBlur={() => handleNumericBlur('loopCount')}
                  onChange={(e) => handleNumericChange('loopCount', e.target.value)}
                  className={`h-10 w-full rounded-lg border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
                />
              </label>
            </div>

            {/* Kick Method */}
            <div className="space-y-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                METODE COUNTER KICK
              </span>
              <div className={`grid grid-cols-2 gap-1 rounded-lg border p-1 ${theme.inputBg} ${theme.inputBorder}`}>
                {(
                  [
                    { id: 'paralel', label: 'Paralel', Icon: Zap },
                    { id: 'rotary', label: 'Rotary', Icon: RotateCw },
                  ] as Array<{ id: KickMethod; label: string; Icon: React.ComponentType<{ className?: string }> }>
                ).map(({ id, label, Icon }) => {
                  const active = localCfg.kickMethod === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => pushConfigPatch({ kickMethod: id })}
                      className={`flex h-9 items-center justify-center gap-1.5 rounded-md text-xs font-semibold transition-colors ${
                        active
                          ? 'border border-sky-500/50 bg-sky-500/15 text-sky-400'
                          : `${theme.textMuted} hover:bg-slate-500/10`
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Start / Stop Guard Button */}
            <button
              type="button"
              disabled={busy === 'start' || busy === 'stop'}
              onClick={() => void handleToggleGuard()}
              className={`flex h-11 w-full items-center justify-center gap-2 rounded-lg text-xs font-extrabold uppercase tracking-wider transition-colors disabled:opacity-50 ${
                guardRun.running ? theme.coralBtn : theme.emeraldBtn
              }`}
            >
              {guardRun.running ? (
                <>
                  <ShieldOff className="h-4 w-4" />
                  <span>STOP GUARD</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="h-4 w-4" />
                  <span>AKTIFKAN GUARD</span>
                </>
              )}
            </button>
          </section>

          {/* Compact Status Strip */}
          <section className={`rounded-xl border px-3.5 py-2.5 space-y-1 ${theme.cardBg} ${theme.cardBorder}`}>
            <p className={`text-xs truncate ${theme.textPrimary}`}>{guardRun.statusText}</p>
            <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] tabular-nums ${theme.textMuted}`}>
              <span>
                Socket <strong className={inRoomCount > 0 ? 'text-emerald-400' : theme.textPrimary}>{inRoomCount}/{readyAccounts.length}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Scan <strong className={theme.textPrimary}>{guardRun.scansCount}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Intruder <strong className={intruderList.length > 0 ? 'text-rose-400' : theme.textPrimary}>{guardRun.intrudersDetected}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Kick <strong className="text-amber-400">{guardRun.kicksSent}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Rejoin <strong className="text-sky-400">{guardRun.rejoinsCount}</strong>
              </span>
            </div>
          </section>
        </div>

        {/* Right Column: Whitelist + Live Room Monitor & Guard Log */}
        <div className="space-y-3 lg:col-span-7">
          {/* Whitelist Manager */}
          <section className={`rounded-xl border p-3.5 sm:p-4 space-y-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <UserCheck className="h-4 w-4 text-emerald-400" />
                <h2 className="text-xs font-bold uppercase tracking-wider">
                  Whitelist Aman ({localCfg.whitelist.length})
                </h2>
              </div>
              {localCfg.whitelist.length > 0 && (
                <button
                  type="button"
                  onClick={() => pushConfigPatch({ whitelist: [] })}
                  className={`inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] font-semibold ${theme.darkBtn}`}
                >
                  <Trash2 className="h-3 w-3" />
                  <span>Kosongkan</span>
                </button>
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleAddWhitelist();
              }}
              className="flex items-center gap-2"
            >
              <input
                type="text"
                value={whitelistInput}
                onChange={(e) => setWhitelistInput(e.target.value)}
                placeholder="Tambah username aman (pisahkan koma)..."
                className={`h-10 min-w-0 flex-1 rounded-lg border px-3 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              <button
                type="submit"
                className={`inline-flex h-10 items-center gap-1 rounded-lg px-3.5 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.limeBtn}`}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>TAMBAH</span>
              </button>
            </form>

            {localCfg.whitelist.length === 0 ? (
              <p className={`text-xs ${theme.textMuted}`}>
                Belum ada whitelist manual. Semua akun troop yang login otomatis aman dari auto-kick.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {localCfg.whitelist.map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => handleRemoveWhitelist(name)}
                    title={`Hapus ${name} dari whitelist`}
                    className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 font-mono text-xs text-emerald-400 hover:bg-emerald-500/20"
                  >
                    <span>{name}</span>
                    <span className="text-[11px] opacity-80">×</span>
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* Live Room Roster & Guard Activity */}
          <section className={`rounded-xl border p-3.5 sm:p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className={`inline-flex items-center gap-1 rounded-lg border p-1 ${theme.inputBg} ${theme.inputBorder}`}>
                <button
                  type="button"
                  onClick={() => setMonitorTab('room')}
                  className={`h-8 rounded-md px-3 text-xs font-bold uppercase tracking-wider transition-colors ${
                    monitorTab === 'room' ? theme.limeBtn : theme.textMuted
                  }`}
                >
                  User Room ({roomUsers.length})
                </button>
                <button
                  type="button"
                  onClick={() => setMonitorTab('events')}
                  className={`h-8 rounded-md px-3 text-xs font-bold uppercase tracking-wider transition-colors ${
                    monitorTab === 'events' ? theme.limeBtn : theme.textMuted
                  }`}
                >
                  Log Guard ({guardRun.events.length})
                </button>
              </div>

              {monitorTab === 'room' ? (
                <span className={`font-mono text-xs tabular-nums ${theme.textMuted}`}>
                  Intruder: <strong className={intruderList.length > 0 ? 'text-rose-400' : theme.textPrimary}>{intruderList.length}</strong>
                </span>
              ) : (
                guardRun.events.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void apiRequest('/api/guard/events/clear', 'POST')}
                    className={`inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs ${theme.darkBtn}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Bersihkan</span>
                  </button>
                )
              )}
            </div>

            {monitorTab === 'room' ? (
              <div className={`max-h-72 overflow-y-auto rounded-lg border divide-y ${theme.cardBorder} ${theme.inputBg}`}>
                {roomUsers.length === 0 ? (
                  <p className={`px-3 py-8 text-center text-xs ${theme.textMuted}`}>
                    Belum ada data user room. Tekan SCAN atau aktifkan Guard.
                  </p>
                ) : (
                  roomUsers.map((u) => {
                    const lower = u.username.toLowerCase();
                    const isSelf = selfSet.has(lower);
                    const isSafe = whitelistSet.has(lower);
                    const isIntruder = !isSelf && !isSafe;

                    return (
                      <div
                        key={u.username}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-mono font-medium">{u.username}</span>
                          <span
                            className={`text-[10px] font-bold uppercase tracking-wider ${
                              isSelf
                                ? 'text-sky-400'
                                : isSafe
                                  ? 'text-emerald-400'
                                  : 'text-rose-400'
                            }`}
                          >
                            {isSelf ? 'TROOP' : isSafe ? 'AMAN' : 'INTRUDER'}
                          </span>
                        </div>

                        {isIntruder && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleAddWhitelist(u.username)}
                              title={`Masukkan ${u.username} ke whitelist`}
                              className={`inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] font-semibold ${theme.darkBtn}`}
                            >
                              <UserCheck className="h-3 w-3 text-emerald-400" />
                              <span>Aman</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy === `kick:${u.username}`}
                              onClick={() => void handleKickSingleIntruder(u.username)}
                              title={`Kick ${u.username} sekarang`}
                              className={`inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] font-bold disabled:opacity-50 ${theme.coralBtn}`}
                            >
                              <UserX className="h-3 w-3" />
                              <span>Kick</span>
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            ) : (
              <div className={`max-h-72 overflow-y-auto rounded-lg border divide-y ${theme.cardBorder} ${theme.inputBg}`}>
                {guardRun.events.length === 0 ? (
                  <p className={`px-3 py-8 text-center text-xs ${theme.textMuted}`}>
                    Belum ada aktivitas Guard.
                  </p>
                ) : (
                  guardRun.events.map((ev) => (
                    <div key={ev.id} className="flex items-start gap-2 px-3 py-2 text-xs">
                      <span className={`font-mono text-[10px] tabular-nums shrink-0 pt-0.5 ${theme.textMuted}`}>
                        {new Date(ev.timestamp).toLocaleTimeString('id-ID', { hour12: false })}
                      </span>
                      <span
                        className={`font-mono text-[10px] font-bold uppercase shrink-0 pt-0.5 ${
                          ev.kind === 'kick'
                            ? 'text-rose-400'
                            : ev.kind === 'rejoin'
                              ? 'text-sky-400'
                              : ev.kind === 'alert'
                                ? 'text-amber-400'
                                : 'text-emerald-400'
                        }`}
                      >
                        {ev.kind}
                      </span>
                      <span className="break-words">{ev.message}</span>
                    </div>
                  ))
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    );
  }
);
