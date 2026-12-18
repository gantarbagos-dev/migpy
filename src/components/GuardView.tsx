import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  DoorClosed,
  DoorOpen,
  Filter,
  LogIn,
  LogOut,
  Plus,
  RefreshCw,
  Shield,
  Target,
  Trash2,
  Users,
} from 'lucide-react';
import type { GuardState } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';

interface GuardViewProps {
  theme: UiThemeTokens;
  guard: GuardState;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const PHASE_LABEL: Record<string, string> = {
  disconnected: 'Offline',
  rest_logging_in: 'Login REST...',
  udp_hello: 'UDP Hello...',
  udp_challenge: 'UDP Challenge...',
  udp_proof: 'UDP Proof...',
  ready: 'Ready',
  reconnecting: 'Reconnecting...',
  error: 'Error',
};

export const GuardView: React.FC<GuardViewProps> = memo(({ theme, guard, onNotify }) => {
  const [usernameInput, setUsernameInput] = useState(guard.username || '');
  const [passwordInput, setPasswordInput] = useState('');
  const [roomInput, setRoomInput] = useState(guard.roomId || 'goths');
  const [roomFocused, setRoomFocused] = useState(false);
  const [kickDelayInput, setKickDelayInput] = useState(String(guard.kickDelayMs ?? 50));
  const [kickDelayFocused, setKickDelayFocused] = useState(false);
  const [localTargets, setLocalTargets] = useState<string[]>(guard.targets);
  const [localFilters, setLocalFilters] = useState<string[]>(guard.filters);
  const [localAutoKick, setLocalAutoKick] = useState<boolean>(Boolean(guard.autoKickOnEnter));
  const [targetInput, setTargetInput] = useState('');
  const [filterInput, setFilterInput] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const listMutationSeqRef = useRef(0);
  const pendingListEpochRef = useRef<{
    targets?: number;
    filters?: number;
    autoKickOnEnter?: number;
  }>({});
  const latestGuardRef = useRef(guard);
  latestGuardRef.current = guard;

  useEffect(() => {
    if (!roomFocused && guard.roomId && guard.roomId !== roomInput) {
      setRoomInput(guard.roomId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guard.roomId, roomFocused]);

  useEffect(() => {
    if (!kickDelayFocused) {
      setKickDelayInput(String(guard.kickDelayMs ?? 50));
    }
  }, [guard.kickDelayMs, kickDelayFocused]);

  useEffect(() => {
    if (guard.loggedIn && guard.username && !usernameInput) {
      setUsernameInput(guard.username);
    }
  }, [guard.loggedIn, guard.username, usernameInput]);

  useEffect(() => {
    if (!pendingListEpochRef.current.targets) {
      setLocalTargets(guard.targets);
    }
    if (!pendingListEpochRef.current.filters) {
      setLocalFilters(guard.filters);
    }
    if (!pendingListEpochRef.current.autoKickOnEnter) {
      setLocalAutoKick(Boolean(guard.autoKickOnEnter));
    }
  }, [guard.targets, guard.filters, guard.autoKickOnEnter]);

  const filterSet = useMemo(
    () => new Set(localFilters.map((f) => f.toLowerCase())),
    [localFilters]
  );
  const targetSet = useMemo(
    () => new Set(localTargets.map((t) => t.toLowerCase())),
    [localTargets]
  );

  const visibleRoomUsers = useMemo(
    () => guard.roomUsers.filter((u) => !targetSet.has(u.username.toLowerCase())),
    [guard.roomUsers, targetSet]
  );

  const pushListsPatch = async (patch: {
    roomId?: string;
    kickDelayMs?: number;
    targets?: string[];
    filters?: string[];
    autoKickOnEnter?: boolean;
  }) => {
    const seq = ++listMutationSeqRef.current;
    if (patch.targets !== undefined) {
      pendingListEpochRef.current.targets = seq;
      setLocalTargets(patch.targets);
    }
    if (patch.filters !== undefined) {
      pendingListEpochRef.current.filters = seq;
      setLocalFilters(patch.filters);
    }
    if (patch.autoKickOnEnter !== undefined) {
      pendingListEpochRef.current.autoKickOnEnter = seq;
      setLocalAutoKick(patch.autoKickOnEnter);
    }
    try {
      await apiRequest('/api/guard/lists', 'POST', patch);
      if (pendingListEpochRef.current.targets === seq) delete pendingListEpochRef.current.targets;
      if (pendingListEpochRef.current.filters === seq) delete pendingListEpochRef.current.filters;
      if (pendingListEpochRef.current.autoKickOnEnter === seq) {
        delete pendingListEpochRef.current.autoKickOnEnter;
      }
    } catch (err) {
      if (pendingListEpochRef.current.targets === seq) {
        delete pendingListEpochRef.current.targets;
        setLocalTargets(latestGuardRef.current.targets);
      }
      if (pendingListEpochRef.current.filters === seq) {
        delete pendingListEpochRef.current.filters;
        setLocalFilters(latestGuardRef.current.filters);
      }
      if (pendingListEpochRef.current.autoKickOnEnter === seq) {
        delete pendingListEpochRef.current.autoKickOnEnter;
        setLocalAutoKick(Boolean(latestGuardRef.current.autoKickOnEnter));
      }
      onNotify('error', (err as Error).message);
    }
  };

  const handleLoginGuard = async () => {
    const username = usernameInput.trim();
    if (!username || !passwordInput) {
      onNotify('error', 'Username Guard dan Password Guard wajib diisi.');
      return;
    }
    setBusy('login');
    try {
      await apiRequest('/api/guard/login', 'POST', {
        username,
        password: passwordInput,
      });
      onNotify('success', `Guard "${username}" login.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleLogoutGuard = async () => {
    setBusy('logout');
    try {
      await apiRequest('/api/guard/logout', 'POST');
      onNotify('success', 'Guard logout.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleEnterRoom = async () => {
    const roomId = roomInput.trim();
    if (!roomId) {
      onNotify('error', 'Nama Room wajib diisi.');
      return;
    }
    setBusy('enter');
    try {
      await apiRequest('/api/guard/enter', 'POST', { roomId });
      onNotify('success', `Guard masuk room "${roomId}".`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleLeaveRoom = async () => {
    setBusy('leave');
    try {
      await apiRequest('/api/guard/leave', 'POST', { roomId: roomInput.trim() });
      onNotify('success', 'Guard keluar dari room.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleFetchUsers = async () => {
    const roomId = roomInput.trim();
    if (!roomId) {
      onNotify('error', 'Nama Room wajib diisi.');
      return;
    }
    setBusy('users');
    try {
      const res = await apiRequest<{ guard: GuardState }>('/api/guard/users', 'POST', { roomId });
      onNotify('success', `${res.guard.roomUsers.length} user ditemukan di "${roomId}".`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleToggleUserTarget = (username: string) => {
    const lower = username.toLowerCase();
    if (filterSet.has(lower)) {
      onNotify('error', `"${username}" ada di List Filter.`);
      return;
    }
    const nextTargets = targetSet.has(lower)
      ? localTargets.filter((t) => t.toLowerCase() !== lower)
      : [...localTargets, username];
    void pushListsPatch({ targets: nextTargets });
  };

  const handleAddTargetManual = (e: React.FormEvent) => {
    e.preventDefault();
    const items = targetInput
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length === 0) return;

    const existing = new Set(localTargets.map((t) => t.toLowerCase()));
    const next = [...localTargets];
    let skippedFiltered = 0;

    for (const item of items) {
      const lower = item.toLowerCase();
      if (filterSet.has(lower)) {
        skippedFiltered += 1;
        continue;
      }
      if (!existing.has(lower)) {
        existing.add(lower);
        next.push(item);
      }
    }

    setTargetInput('');
    if (skippedFiltered > 0 && next.length === localTargets.length) {
      onNotify('error', 'Username termasuk dalam List Filter.');
      return;
    }
    void pushListsPatch({ targets: next });
  };

  const handleAddFilterItems = (rawItems: string[]) => {
    if (rawItems.length === 0) return;
    const existing = new Set(localFilters.map((f) => f.toLowerCase()));
    const nextFilters = [...localFilters];
    for (const raw of rawItems) {
      const clean = raw.trim();
      const lower = clean.toLowerCase();
      if (clean && !existing.has(lower)) {
        existing.add(lower);
        nextFilters.push(clean);
      }
    }
    const nextTargets = localTargets.filter((t) => !existing.has(t.toLowerCase()));
    void pushListsPatch({ filters: nextFilters, targets: nextTargets });
  };

  const handleAddFilterManual = (e: React.FormEvent) => {
    e.preventDefault();
    const items = filterInput
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length === 0) return;
    setFilterInput('');
    handleAddFilterItems(items);
  };

  const handleRemoveTarget = (username: string) => {
    const lower = username.toLowerCase();
    void pushListsPatch({
      targets: localTargets.filter((t) => t.toLowerCase() !== lower),
    });
  };

  const handleKickTargets = async () => {
    if (!isReady) {
      onNotify('error', 'Guard belum ready.');
      return;
    }
    if (localTargets.length === 0) {
      onNotify('error', 'List Target kosong.');
      return;
    }
    setBusy('kick');
    try {
      await apiRequest('/api/guard/kick', 'POST', { roomId: roomInput.trim() });
      onNotify('success', `Mengirim kick ke ${localTargets.length} target.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleRemoveFilter = (username: string) => {
    const lower = username.toLowerCase();
    void pushListsPatch({
      filters: localFilters.filter((f) => f.toLowerCase() !== lower),
    });
  };

  const isReady = guard.loggedIn && guard.phase === 'ready';
  const isFetchingUsers = busy === 'users' || Boolean(guard.autoListingUsers);

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:items-start">
      {/* Left Card: Guard Auth & Room Controls */}
      <section
        className={`rounded-xl border p-3.5 sm:p-4 space-y-3 lg:col-span-4 ${theme.cardBg} ${theme.cardBorder}`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className={`h-4 w-4 ${isReady ? 'text-emerald-400' : theme.textMuted}`} />
            <h2 className="text-sm font-bold uppercase tracking-wider">Guard</h2>
          </div>
          <span
            className={`font-mono text-[11px] font-bold uppercase ${
              isReady
                ? 'text-emerald-400'
                : guard.phase === 'error'
                  ? 'text-rose-400'
                  : theme.textMuted
            }`}
          >
            {PHASE_LABEL[guard.phase] || guard.phase}
          </span>
        </div>

        {/* Username & Password Guard */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleLoginGuard();
          }}
          className="space-y-2.5"
        >
          <label className="block space-y-1">
            <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              Username Guard
            </span>
            <input
              type="text"
              value={usernameInput}
              onChange={(e) => setUsernameInput(e.target.value)}
              autoComplete="username"
              className={`h-10 w-full rounded-lg border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          <label className="block space-y-1">
            <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              Password Guard
            </span>
            <input
              type="password"
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              autoComplete="current-password"
              className={`h-10 w-full rounded-lg border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="submit"
              disabled={busy === 'login'}
              className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap disabled:opacity-50 ${theme.emeraldBtn}`}
            >
              <LogIn className="h-3.5 w-3.5 shrink-0" />
              <span>LOGIN GUARD</span>
            </button>
            <button
              type="button"
              disabled={busy === 'logout' || !guard.loggedIn}
              onClick={() => void handleLogoutGuard()}
              className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap disabled:opacity-50 ${theme.coralBtn}`}
            >
              <LogOut className="h-3.5 w-3.5 shrink-0" />
              <span>LOGOUT GUARD</span>
            </button>
          </div>
        </form>

        {/* Compact Status Line */}
        <div className={`rounded-lg border px-3 py-2 space-y-0.5 ${theme.inputBg} ${theme.inputBorder}`}>
          <div className={`flex flex-wrap items-center justify-between gap-2 text-xs font-mono ${theme.textMuted}`}>
            <span className="truncate">
              User:{' '}
              <strong className={theme.textPrimary}>
                {guard.loggedIn ? guard.username : '-'}
              </strong>
            </span>
            <span className="truncate">
              Room:{' '}
              <strong className={guard.activeRoom ? 'text-emerald-400' : theme.textPrimary}>
                {guard.activeRoom || '-'}
              </strong>
            </span>
            <span className="tabular-nums">
              Ping:{' '}
              <strong className={theme.textPrimary}>
                {guard.latencyMs !== null ? `${guard.latencyMs}ms` : '-'}
              </strong>
            </span>
          </div>
          {guard.lastError && (
            <p className="text-[11px] text-rose-400 break-words">{guard.lastError}</p>
          )}
        </div>

        {/* Room & Delay Kick Textboxes + Enter / Leave / List User */}
        <div className={`border-t pt-3 space-y-2.5 ${theme.cardBorder}`}>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="block space-y-1 sm:col-span-2">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                Room
              </span>
              <input
                type="text"
                value={roomInput}
                onFocus={() => setRoomFocused(true)}
                onChange={(e) => setRoomInput(e.target.value)}
                onBlur={() => {
                  setRoomFocused(false);
                  const clean = roomInput.trim();
                  if (clean && clean !== guard.roomId) {
                    void pushListsPatch({ roomId: clean });
                  }
                }}
                className={`h-10 w-full rounded-lg border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>

            <label className="block space-y-1 sm:col-span-1">
              <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                Delay Kick (ms)
              </span>
              <input
                type="number"
                min={0}
                max={30000}
                step={5}
                value={kickDelayInput}
                onFocus={() => setKickDelayFocused(true)}
                onChange={(e) => {
                  const val = e.target.value;
                  setKickDelayInput(val);
                  const parsed = Number(val);
                  if (val.trim() !== '' && Number.isFinite(parsed) && parsed >= 0) {
                    const clamped = Math.min(30_000, Math.floor(parsed));
                    void pushListsPatch({ kickDelayMs: clamped });
                  }
                }}
                onBlur={() => {
                  setKickDelayFocused(false);
                  const parsed = Number(kickDelayInput);
                  if (!Number.isFinite(parsed) || kickDelayInput.trim() === '') {
                    setKickDelayInput(String(guard.kickDelayMs ?? 50));
                    return;
                  }
                  const clamped = Math.max(0, Math.min(30_000, Math.floor(parsed)));
                  setKickDelayInput(String(clamped));
                  if (clamped !== guard.kickDelayMs) {
                    void pushListsPatch({ kickDelayMs: clamped });
                  }
                }}
                className={`h-10 w-full rounded-lg border px-3 text-sm font-mono tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
            </label>
          </div>

          <div
            className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 ${theme.inputBg} ${theme.inputBorder}`}
          >
            <div className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-wider">Auto Kick</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={localAutoKick}
              aria-label="Toggle Auto Kick Has Entered"
              onClick={() => void pushListsPatch({ autoKickOnEnter: !localAutoKick })}
              className={`relative inline-flex h-7 w-14 shrink-0 items-center rounded-lg border px-1 text-[10px] font-extrabold uppercase transition-colors ${
                localAutoKick
                  ? 'border-rose-400/60 bg-rose-500/20 text-rose-300 justify-end'
                  : `${theme.cardBorder} ${theme.darkBtn} justify-start`
              }`}
            >
              <span
                className={`inline-flex h-5 w-6 items-center justify-center rounded ${
                  localAutoKick ? 'bg-rose-500 text-white' : 'bg-slate-600 text-slate-200'
                }`}
              >
                {localAutoKick ? 'ON' : 'OFF'}
              </span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={busy === 'enter' || !isReady}
              onClick={() => void handleEnterRoom()}
              className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap disabled:opacity-50 ${theme.limeBtn}`}
            >
              <DoorOpen className="h-3.5 w-3.5 shrink-0" />
              <span>ENTER</span>
            </button>
            <button
              type="button"
              disabled={busy === 'leave' || !guard.loggedIn}
              onClick={() => void handleLeaveRoom()}
              className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap disabled:opacity-50 ${theme.darkBtn}`}
            >
              <DoorClosed className="h-3.5 w-3.5 shrink-0" />
              <span>LEAVE</span>
            </button>
          </div>

          <button
            type="button"
            disabled={isFetchingUsers}
            onClick={() => void handleFetchUsers()}
            className={`inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-bold uppercase tracking-wider whitespace-nowrap disabled:opacity-50 ${theme.darkBtn}`}
          >
            <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${isFetchingUsers ? 'animate-spin' : ''}`} />
            <span>LIST USER</span>
          </button>
        </div>
      </section>

      {/* Right Card: 3 Listboxes (List User, List Target, List Filter) */}
      <section
        className={`rounded-xl border p-3.5 sm:p-4 lg:col-span-8 ${theme.cardBg} ${theme.cardBorder}`}
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {/* Listbox 1: LIST USER */}
          <div className="flex flex-col space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <Users className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                <h3 className="text-xs font-bold uppercase tracking-wider truncate">
                  List User ({visibleRoomUsers.length})
                </h3>
              </div>
              <button
                type="button"
                disabled={isFetchingUsers}
                onClick={() => void handleFetchUsers()}
                aria-label="Refresh List User"
                className={`inline-flex h-7 w-7 items-center justify-center rounded ${theme.darkBtn}`}
              >
                <RefreshCw className={`h-3 w-3 ${isFetchingUsers ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <div
              role="listbox"
              aria-label="List User"
              className={`h-72 overflow-y-auto rounded-lg border divide-y migsock-list-opt ${theme.cardBorder} ${theme.inputBg}`}
            >
              {visibleRoomUsers.length === 0 ? (
                <p className={`px-3 py-8 text-center text-xs ${theme.textMuted}`}>
                  Kosong. Tekan ENTER atau LIST USER.
                </p>
              ) : (
                visibleRoomUsers.map((u) => {
                  const lower = u.username.toLowerCase();
                  const isFiltered = filterSet.has(lower);
                  const isTargeted = targetSet.has(lower);
                  return (
                    <div
                      key={u.username}
                      role="option"
                      aria-selected={isTargeted}
                      className={`flex items-center justify-between gap-1.5 px-2.5 py-2 text-xs ${
                        isFiltered ? 'opacity-55' : ''
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => handleToggleUserTarget(u.username)}
                        className="flex min-w-0 flex-1 items-center justify-between gap-1.5 text-left"
                      >
                        <span
                          className={`truncate font-mono ${
                            isTargeted ? 'font-bold text-rose-400' : theme.textPrimary
                          }`}
                        >
                          {u.username}
                        </span>
                        {isFiltered ? (
                          <span className="shrink-0 font-mono text-[10px] font-bold text-amber-400">
                            FILTER
                          </span>
                        ) : isTargeted ? (
                          <span className="shrink-0 font-mono text-[10px] font-bold text-rose-400">
                            TARGET
                          </span>
                        ) : null}
                      </button>
                      {!isFiltered && (
                        <button
                          type="button"
                          onClick={() => handleAddFilterItems([u.username])}
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${theme.darkBtn}`}
                        >
                          +Filter
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Listbox 2: LIST TARGET */}
          <div className="flex flex-col space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <Target className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                <h3 className="text-xs font-bold uppercase tracking-wider truncate">
                  List Target ({localTargets.length})
                </h3>
              </div>
              {localTargets.length > 0 && (
                <div className="flex items-center gap-1">
                  {isReady && (
                    <button
                      type="button"
                      disabled={busy === 'kick'}
                      onClick={() => void handleKickTargets()}
                      className={`inline-flex h-7 items-center gap-1 rounded px-2 text-[10px] font-bold uppercase disabled:opacity-50 ${theme.coralBtn}`}
                    >
                      <span>Kick</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void pushListsPatch({ targets: [] })}
                    className={`inline-flex h-7 items-center gap-1 rounded px-2 text-[10px] font-bold uppercase ${theme.darkBtn}`}
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>Clear</span>
                  </button>
                </div>
              )}
            </div>

            <form onSubmit={handleAddTargetManual} className="flex items-center gap-1.5">
              <input
                type="text"
                aria-label="Tambah target"
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                className={`h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              <button
                type="submit"
                aria-label="Tambah ke List Target"
                className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${theme.coralBtn}`}
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </form>

            <div
              role="listbox"
              aria-label="List Target"
              className={`h-[248px] overflow-y-auto rounded-lg border divide-y migsock-list-opt ${theme.cardBorder} ${theme.inputBg}`}
            >
              {localTargets.length === 0 ? (
                <p className={`px-3 py-8 text-center text-xs ${theme.textMuted}`}>
                  Belum ada target. Klik user di List User atau tambah manual.
                </p>
              ) : (
                localTargets.map((name) => (
                  <button
                    key={name}
                    type="button"
                    role="option"
                    aria-selected={true}
                    onClick={() => handleRemoveTarget(name)}
                    className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-xs hover:bg-rose-500/10"
                  >
                    <span className="truncate font-mono font-medium text-rose-400">{name}</span>
                    <span className={`shrink-0 text-xs ${theme.textMuted}`}>×</span>
                  </button>
                ))
              )}
            </div>
          </div>

          {/* Listbox 3: LIST FILTER */}
          <div className="flex flex-col space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <Filter className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <h3 className="text-xs font-bold uppercase tracking-wider truncate">
                  List Filter ({localFilters.length})
                </h3>
              </div>
              {localFilters.length > 0 && (
                <button
                  type="button"
                  onClick={() => void pushListsPatch({ filters: [] })}
                  className={`inline-flex h-7 items-center gap-1 rounded px-2 text-[10px] font-bold uppercase ${theme.darkBtn}`}
                >
                  <Trash2 className="h-3 w-3" />
                  <span>Clear</span>
                </button>
              )}
            </div>

            <form onSubmit={handleAddFilterManual} className="flex items-center gap-1.5">
              <input
                type="text"
                aria-label="Tambah filter"
                value={filterInput}
                onChange={(e) => setFilterInput(e.target.value)}
                className={`h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              <button
                type="submit"
                aria-label="Tambah ke List Filter"
                className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${theme.limeBtn}`}
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </form>

            <div
              role="listbox"
              aria-label="List Filter"
              className={`h-[248px] overflow-y-auto rounded-lg border divide-y migsock-list-opt ${theme.cardBorder} ${theme.inputBg}`}
            >
              {localFilters.length === 0 ? (
                <p className={`px-3 py-8 text-center text-xs ${theme.textMuted}`}>
                  Belum ada filter. Username di sini dikecualikan dari target.
                </p>
              ) : (
                localFilters.map((name) => (
                  <button
                    key={name}
                    type="button"
                    role="option"
                    aria-selected={true}
                    onClick={() => handleRemoveFilter(name)}
                    className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-xs hover:bg-amber-500/10"
                  >
                    <span className="truncate font-mono font-medium text-amber-400">{name}</span>
                    <span className={`shrink-0 text-xs ${theme.textMuted}`}>×</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
});
