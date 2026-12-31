import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownUp,
  ArrowLeft,
  ArrowRight,
  ArrowUpDown,
  Check,
  Clock,
  Crosshair,
  FolderOpen,
  List,
  RotateCcw,
  Save,
  Send,
  Shuffle,
  Square,
  Trash2,
  Users,
  UserX,
  Zap,
} from 'lucide-react';
import type {
  KickSyncMetrics,
  MigPyAccountState,
  RoomDetails,
  TargetOrder,
  VoteKickConfig,
  VoteKickRunState,
  VoteTimerState,
} from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest, getSyncedServerNowMs } from '../lib/api';
import { exportPresetFile } from '../lib/presetFiles';
import { detectIdenticalTargetGroup } from '../lib/targetDetector';

const USER_RENDER_BATCH = 100;
const USERNAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});
function compareUsernames(a: string, b: string): number {
  return USERNAME_COLLATOR.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

interface DuelViewProps {
  theme: UiThemeTokens;
  accounts: MigPyAccountState[];
  rooms: Record<string, RoomDetails>;
  voteKickConfig: VoteKickConfig;
  voteKickRun: VoteKickRunState;
  voteTimer: VoteTimerState;
  kickSync?: KickSyncMetrics;
  serverTimeMs: number;
  kickedTargets: string[];
  roomInput: string;
  onChangeRoomInput: (next: string) => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

interface SavedDuelPreset {
  name: string;
  format: 'JSON' | 'TXT';
  config: Partial<VoteKickConfig>;
}

type NumericFieldKey =
  | 'timerKickAllMs'
  | 'delaySocketMs'
  | 'delayMs'
  | 'loopCount';

const NUMERIC_MIN: Record<NumericFieldKey, number> = {
  timerKickAllMs: 0,
  delaySocketMs: 0,
  delayMs: 0,
  loopCount: 1,
};

const DECIMAL_FIELDS = new Set<NumericFieldKey>(['delaySocketMs', 'delayMs']);

function sanitizeDecimalInput(raw: string): string {
  const normalized = raw.replace(/,/g, '.').replace(/[^\d.]/g, '');
  const dotIdx = normalized.indexOf('.');
  if (dotIdx === -1) return normalized;
  const intPart = normalized.slice(0, dotIdx);
  const fracPart = normalized.slice(dotIdx + 1).replace(/\./g, '').slice(0, 4);
  return `${intPart}.${fracPart}`;
}

function roundDelayMs(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

const NUMERIC_MAX: Record<NumericFieldKey, number> = {
  timerKickAllMs: 5000,
  delaySocketMs: 10_000,
  delayMs: 10_000,
  loopCount: 5000,
};

const DUEL_PRESETS_KEY = 'migpy_duel_presets_v1';
const MAX_TARGETS = 10;

function normalizeTargetList(list: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const clean = String(item).trim();
    const lower = clean.toLowerCase();
    if (!clean || seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
    if (out.length >= MAX_TARGETS) break;
  }
  return out;
}

const DUEL_ACTIVE_CFG_KEY = 'migpy_duel_active_cfg_v1';

function isDefaultServerDuelConfig(cfg: VoteKickConfig): boolean {
  return (
    !cfg.roomId.trim() &&
    cfg.targets.length === 0 &&
    cfg.whitelist.length === 0 &&
    cfg.timerKickAllMs === 2000 &&
    (cfg.delaySocketMs ?? 0) === 1 &&
    (cfg.delayMs ?? 5) === 5 &&
    cfg.loopCount === 120 &&
    cfg.targetOrder === 'ascending' &&
    cfg.kickMethod === 'burst' &&
    !cfg.suicideEnabled &&
    (cfg.suicideCount ?? 1) === 1 &&
    !cfg.autoKickLoop &&
    !cfg.autoDelay
  );
}

function loadActiveDuelConfig(): Partial<VoteKickConfig> | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = localStorage.getItem(DUEL_ACTIVE_CFG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const normalized = normalizeDuelConfigPatch(parsed as Record<string, unknown>);
    delete normalized.targets;
    return Object.keys(normalized).length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

function saveActiveDuelConfig(cfg: VoteKickConfig): void {
  try {
    if (typeof window === 'undefined') return;
    const toSave: Partial<VoteKickConfig> = {
      roomId: cfg.roomId,
      timerKickAllMs: cfg.timerKickAllMs,
      kickLimitPerSec: cfg.kickLimitPerSec,
      delaySocketMs: cfg.delaySocketMs ?? 0,
      delayTargetMs: 0,
      delayMs: cfg.delayMs ?? 5,
      loopCount: cfg.loopCount,
      targetOrder: cfg.targetOrder,
      kickMethod: 'burst',
      whitelist: cfg.whitelist,
      suicideEnabled: Boolean(cfg.suicideEnabled),
      suicideCount: Math.max(1, Math.min(10, Math.floor(cfg.suicideCount ?? 1))),
      autoKickLoop: Boolean(cfg.autoKickLoop),
      autoDelay: Boolean(cfg.autoDelay),
    };
    localStorage.setItem(DUEL_ACTIVE_CFG_KEY, JSON.stringify(toSave));
  } catch {
    // ignore storage errors
  }
}

function normalizeDuelConfigPatch(raw: Record<string, unknown>): Partial<VoteKickConfig> {
  const out: Partial<VoteKickConfig> = {};
  if (typeof raw.roomId === 'string' && raw.roomId.trim()) {
    out.roomId = raw.roomId.trim();
  }
  const numFields = [
    'timerKickAllMs',
    'kickLimitPerSec',
    'delaySocketMs',
    'delayTargetMs',
    'delayMs',
    'loopCount',
  ] as const;
  const numMaxMap: Record<(typeof numFields)[number], number> = {
    timerKickAllMs: 5000,
    kickLimitPerSec: 500,
    delaySocketMs: 10_000,
    delayTargetMs: 10_000,
    delayMs: 10_000,
    loopCount: 5000,
  };
  for (const key of numFields) {
    const val = raw[key];
    const parsed =
      typeof val === 'number'
        ? val
        : typeof val === 'string'
          ? Number(val.trim().replace(/,/g, '.'))
          : NaN;
    if (Number.isFinite(parsed)) {
      const min = key === 'loopCount' || key === 'kickLimitPerSec' ? 1 : 0;
      const clamped = Math.max(min, Math.min(numMaxMap[key], parsed));
      out[key] =
        key === 'delaySocketMs' || key === 'delayTargetMs' || key === 'delayMs'
          ? roundDelayMs(clamped)
          : Math.floor(clamped);
    }
  }
  if (raw.targetOrder === 'ascending' || raw.targetOrder === 'descending' || raw.targetOrder === 'random') {
    out.targetOrder = raw.targetOrder;
  }
  if (raw.kickMethod !== undefined) {
    out.kickMethod = 'burst';
  }
  if (Array.isArray(raw.targets)) {
    out.targets = normalizeTargetList(raw.targets);
  }
  if (Array.isArray(raw.whitelist)) {
    out.whitelist = raw.whitelist.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw.suicideEnabled === 'boolean') {
    out.suicideEnabled = raw.suicideEnabled;
  } else if (typeof raw.suicideEnabled === 'string') {
    const lower = raw.suicideEnabled.trim().toLowerCase();
    if (lower === 'true' || lower === '1') out.suicideEnabled = true;
    else if (lower === 'false' || lower === '0') out.suicideEnabled = false;
  }
  if (typeof raw.suicideCount === 'number' && Number.isFinite(raw.suicideCount)) {
    out.suicideCount = Math.max(1, Math.min(10, Math.floor(raw.suicideCount)));
  } else if (typeof raw.suicideCount === 'string') {
    const parsed = Number(raw.suicideCount.trim());
    if (Number.isFinite(parsed)) {
      out.suicideCount = Math.max(1, Math.min(10, Math.floor(parsed)));
    }
  }
  if (typeof raw.autoKickLoop === 'boolean') {
    out.autoKickLoop = raw.autoKickLoop;
  } else if (typeof raw.autoKickLoop === 'string') {
    const lower = raw.autoKickLoop.trim().toLowerCase();
    if (lower === 'true' || lower === '1') out.autoKickLoop = true;
    else if (lower === 'false' || lower === '0') out.autoKickLoop = false;
  }
  if (typeof raw.autoDelay === 'boolean') {
    out.autoDelay = raw.autoDelay;
  } else if (typeof raw.autoDelay === 'string') {
    const lower = raw.autoDelay.trim().toLowerCase();
    if (lower === 'true' || lower === '1') out.autoDelay = true;
    else if (lower === 'false' || lower === '0') out.autoDelay = false;
  }
  return out;
}

function parseDuelPresetContent(
  text: string,
  fileName = ''
): { format: 'JSON' | 'TXT'; config: Partial<VoteKickConfig> } {
  const trimmed = text.trim();
  const isJson = fileName.toLowerCase().endsWith('.json') || trimmed.startsWith('{');
  if (isJson) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Struktur JSON setelan tidak valid.');
    }
    const inner =
      parsed.config && typeof parsed.config === 'object' && !Array.isArray(parsed.config)
        ? (parsed.config as Record<string, unknown>)
        : parsed;
    return { format: 'JSON', config: normalizeDuelConfigPatch(inner) };
  }

  const rawMap: Record<string, unknown> = {};
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (key === 'targets' || key === 'whitelist') {
      rawMap[key] = val ? val.split(',').map((s) => s.trim()).filter(Boolean) : [];
    } else {
      rawMap[key] = val;
    }
  }
  const config = normalizeDuelConfigPatch(rawMap);
  if (Object.keys(config).length === 0) {
    throw new Error('File TXT setelan kosong atau tidak dikenali.');
  }
  return { format: 'TXT', config };
}

function loadDuelPresets(): SavedDuelPreset[] {
  try {
    const raw = localStorage.getItem(DUEL_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p): p is Partial<SavedDuelPreset> => Boolean(p && typeof p === 'object'))
      .map((p) => ({
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : 'kickset1',
        format: p.format === 'TXT' ? 'TXT' : 'JSON',
        config: p.config && typeof p.config === 'object' ? normalizeDuelConfigPatch(p.config as Record<string, unknown>) : {},
      }));
  } catch {
    return [];
  }
}

function clampNumericField(key: NumericFieldKey, raw: string, fallback: number): number {
  const min = NUMERIC_MIN[key];
  const max = NUMERIC_MAX[key];
  const isDecimal = DECIMAL_FIELDS.has(key);
  const trimmed = raw.trim().replace(/,/g, '.');
  if (!trimmed || trimmed === '.') {
    const clampedFallback = Math.max(min, Math.min(max, fallback));
    return isDecimal ? roundDelayMs(clampedFallback) : Math.floor(clampedFallback);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    const clampedFallback = Math.max(min, Math.min(max, fallback));
    return isDecimal ? roundDelayMs(clampedFallback) : Math.floor(clampedFallback);
  }
  const clamped = Math.max(min, Math.min(max, parsed));
  return isDecimal ? roundDelayMs(clamped) : Math.floor(clamped);
}

interface ServerCountdownRowProps {
  theme: UiThemeTokens;
  voteTimer: VoteTimerState;
  onResetTimer: () => void;
}

const ServerCountdownRow: React.FC<ServerCountdownRowProps> = memo(
  ({
    theme,
    voteTimer,
    onResetTimer,
  }) => {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const latestVoteTimerRef = useRef<VoteTimerState>(voteTimer);
    const deadlinePerfRef = useRef<number | null>(null);
    latestVoteTimerRef.current = voteTimer;

    const computeRemainingFromTimer = (vt: VoteTimerState): number => {
      if (vt.serverDeadlineMs !== null) {
        const syncedNow = getSyncedServerNowMs();
        const serverRem = vt.serverDeadlineMs - syncedNow;
        if (Number.isFinite(serverRem) && serverRem >= -500 && serverRem <= vt.initialMs + 5000) {
          return Math.max(0, serverRem);
        }
      }
      return Math.max(0, vt.remainingMs);
    };

    // Smoothly correct deadline drift on incoming snapshots without restarting the interval
    useEffect(() => {
      if (!voteTimer.running || deadlinePerfRef.current === null) return;
      const impliedRem = computeRemainingFromTimer(voteTimer);
      const currentLocalRem = deadlinePerfRef.current - performance.now();
      if (Math.abs(impliedRem - currentLocalRem) > 120) {
        deadlinePerfRef.current = performance.now() + impliedRem;
      }
    }, [voteTimer.serverDeadlineMs, voteTimer.remainingMs, voteTimer.running, voteTimer.initialMs]);

    useEffect(() => {
      const vt = latestVoteTimerRef.current;
      if (!vt.running) {
        deadlinePerfRef.current = null;
        const displayVal = String(vt.awaitingReset ? 0 : vt.remainingMs);
        if (inputRef.current && inputRef.current.value !== displayVal) {
          inputRef.current.value = displayVal;
        }
        return;
      }

      deadlinePerfRef.current = performance.now() + computeRemainingFromTimer(vt);

      let stopped = false;
      let timer: ReturnType<typeof setInterval> | null = null;

      const updateDom = () => {
        if (stopped || deadlinePerfRef.current === null) return;
        const remaining = Math.max(0, Math.round(deadlinePerfRef.current - performance.now()));
        if (inputRef.current) {
          const nextStr = String(remaining);
          if (inputRef.current.value !== nextStr) {
            inputRef.current.value = nextStr;
          }
        }
      };

      const onWake = () => {
        const cur = latestVoteTimerRef.current;
        if (cur.running) {
          deadlinePerfRef.current = performance.now() + computeRemainingFromTimer(cur);
        }
        updateDom();
      };

      updateDom();
      timer = setInterval(updateDom, 50);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onWake);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', onWake);
      }
      return () => {
        stopped = true;
        if (timer) clearInterval(timer);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onWake);
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', onWake);
        }
      };
    }, [voteTimer.runSeq, voteTimer.running, voteTimer.awaitingReset]);

    const lockedAtZero = voteTimer.awaitingReset && !voteTimer.running;

    return (
      <div className="space-y-1.5 pt-0.5">
        <div className="flex items-center gap-2">
          <div
            aria-hidden="true"
            className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border ${theme.inputBg} ${theme.inputBorder}`}
          >
            <Clock className="h-4 w-4 text-sky-400" />
          </div>
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            readOnly
            aria-label="Timer milidetik"
            defaultValue={String(lockedAtZero ? 0 : voteTimer.remainingMs)}
            className={`h-10 min-w-0 flex-1 rounded-lg border px-3 text-center font-mono text-sm font-bold tabular-nums outline-none ${theme.inputBg} ${theme.inputBorder}`}
          />
          <button
            type="button"
            aria-label="Reset timer ke 60000"
            onClick={() => {
              // Stop local countdown immediately so the 50ms interval never snaps back to the old value while waiting for server
              deadlinePerfRef.current = null;
              if (inputRef.current) {
                inputRef.current.value = '60000';
              }
              onResetTimer();
            }}
            className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${
              lockedAtZero ? theme.limeBtn : theme.darkBtn
            }`}
          >
            <RotateCcw className="h-4 w-4" />
          </button>
        </div>
        {(voteTimer.running ||
          voteTimer.awaitingReset ||
          voteTimer.source === 'server_vote' ||
          voteTimer.triggeredKickAll) && (
          <div className={`flex flex-wrap items-center justify-between gap-2 px-0.5 font-mono text-[10px] tabular-nums ${theme.textMuted}`}>
            <span>
              {lockedAtZero
                ? 'Selesai di 0 · Tekan Reset'
                : voteTimer.source === 'server_vote'
                  ? (() => {
                      const parts = [
                        `Server Vote${voteTimer.detectedTarget ? ` (${voteTimer.detectedTarget})` : ''}`,
                        `Jeda -${voteTimer.detectedLagMs}ms`,
                      ];
                      if (voteTimer.oneWayLeadMs && voteTimer.oneWayLeadMs > 0) {
                        parts.push(`Lead ${voteTimer.oneWayLeadMs}ms`);
                      }
                      if (voteTimer.clockSkewMs && voteTimer.clockSkewMs !== 0) {
                        const sign = voteTimer.clockSkewMs > 0 ? '+' : '';
                        parts.push(`Skew ${sign}${voteTimer.clockSkewMs}ms`);
                      }
                      return parts.join(' · ');
                    })()
                  : 'Timer Server'}
            </span>
          </div>
        )}
      </div>
    );
  },
  (prev, next) =>
    prev.theme === next.theme &&
    prev.voteTimer.runSeq === next.voteTimer.runSeq &&
    prev.voteTimer.running === next.voteTimer.running &&
    prev.voteTimer.awaitingReset === next.voteTimer.awaitingReset &&
    prev.voteTimer.triggeredKickAll === next.voteTimer.triggeredKickAll &&
    prev.voteTimer.source === next.voteTimer.source &&
    prev.voteTimer.detectedLagMs === next.voteTimer.detectedLagMs &&
    prev.voteTimer.oneWayLeadMs === next.voteTimer.oneWayLeadMs &&
    prev.voteTimer.clockSkewMs === next.voteTimer.clockSkewMs &&
    prev.voteTimer.detectedTarget === next.voteTimer.detectedTarget &&
    (prev.voteTimer.serverDeadlineMs === next.voteTimer.serverDeadlineMs ||
      (next.voteTimer.running &&
        prev.voteTimer.serverDeadlineMs !== null &&
        next.voteTimer.serverDeadlineMs !== null &&
        Math.abs(prev.voteTimer.serverDeadlineMs - next.voteTimer.serverDeadlineMs) <= 20)) &&
    (prev.voteTimer.running || prev.voteTimer.remainingMs === next.voteTimer.remainingMs)
);

export const DuelView: React.FC<DuelViewProps> = memo(({
  theme,
  accounts,
  rooms,
  voteKickConfig,
  voteKickRun,
  voteTimer,
  kickSync,
  serverTimeMs,
  kickedTargets,
  roomInput,
  onChangeRoomInput,
  onNotify,
}) => {
  const savedInitialRef = useRef<Partial<VoteKickConfig> | null>(null);
  if (savedInitialRef.current === null) {
    savedInitialRef.current = loadActiveDuelConfig() ?? {};
  }
  const hasHydratedSavedRef = useRef(false);
  const initialMergedCfg: VoteKickConfig =
    isDefaultServerDuelConfig(voteKickConfig) && Object.keys(savedInitialRef.current).length > 0
      ? { ...voteKickConfig, ...savedInitialRef.current }
      : voteKickConfig;
  const [localCfg, setLocalCfg] = useState<VoteKickConfig>(initialMergedCfg);
  const [numDrafts, setNumDrafts] = useState<Record<NumericFieldKey, string>>({
    timerKickAllMs: String(initialMergedCfg.timerKickAllMs),
    delaySocketMs: String(initialMergedCfg.delaySocketMs ?? 0),
    delayMs: String(initialMergedCfg.delayMs ?? 5),
    loopCount: String(initialMergedCfg.loopCount),
  });
  const [quickMsg, setQuickMsg] = useState<string>('');
  const [presetName, setPresetName] = useState<string>('');
  const [presetFormat, setPresetFormat] = useState<'JSON' | 'TXT'>('JSON');
  const [savedPresets, setSavedPresets] = useState<SavedDuelPreset[]>(loadDuelPresets);
  const [showLoadSet, setShowLoadSet] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const focusedFieldRef = useRef<NumericFieldKey | null>(null);
  const dirtyFieldsRef = useRef<Set<NumericFieldKey>>(new Set());
  const latestDraftsRef = useRef<Record<NumericFieldKey, string>>({
    timerKickAllMs: String(initialMergedCfg.timerKickAllMs),
    delaySocketMs: String(initialMergedCfg.delaySocketMs ?? 0),
    delayMs: String(initialMergedCfg.delayMs ?? 5),
    loopCount: String(initialMergedCfg.loopCount),
  });
  const pendingConfigEpochRef = useRef<Partial<Record<keyof VoteKickConfig, number>>>({});
  const configMutationSeqRef = useRef<number>(0);
  const latestServerCfgRef = useRef<VoteKickConfig>(voteKickConfig);
  latestServerCfgRef.current = voteKickConfig;
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timerResetHandlerRef = useRef<() => void>(() => {});
  const timerResetInFlightRef = useRef<boolean>(false);
  const stableResetTimer = useCallback(() => {
    timerResetHandlerRef.current();
  }, []);

  useEffect(() => {
    if (!hasHydratedSavedRef.current && isDefaultServerDuelConfig(voteKickConfig)) {
      const saved = savedInitialRef.current;
      if (saved && Object.keys(saved).length > 0) {
        hasHydratedSavedRef.current = true;
        if (saved.roomId && !roomInput.trim()) {
          onChangeRoomInput(saved.roomId);
        }
        const initialKickedSet = new Set(kickedTargets.map((t) => t.trim().toLowerCase()));
        const mergedPatch: Partial<VoteKickConfig> = {
          ...saved,
          ...(Array.isArray(saved.targets)
            ? {
                targets: saved.targets.filter(
                  (t) => t.trim().length > 0 && !initialKickedSet.has(t.trim().toLowerCase())
                ),
              }
            : {}),
        };
        setLocalCfg((prev) => {
          const next = { ...prev, ...mergedPatch };
          saveActiveDuelConfig(next);
          return next;
        });
        void apiRequest('/api/votekick/config', 'POST', mergedPatch).catch(() => {});
        return;
      }
    }
    if (!isDefaultServerDuelConfig(voteKickConfig)) {
      hasHydratedSavedRef.current = true;
    }
    setLocalCfg((prev) => {
      const pending = pendingConfigEpochRef.current;
      const incomingKickedSet = new Set(kickedTargets.map((t) => t.trim().toLowerCase()));
      const next: VoteKickConfig = {
        ...prev,
        ...voteKickConfig,
        roomId: pending.roomId ? prev.roomId : voteKickConfig.roomId,
        targetOrder: pending.targetOrder ? prev.targetOrder : voteKickConfig.targetOrder,
        kickMethod: pending.kickMethod ? prev.kickMethod : voteKickConfig.kickMethod,
        targets: (pending.targets ? prev.targets : voteKickConfig.targets).filter(
          (t) => t.trim().length > 0 && !incomingKickedSet.has(t.trim().toLowerCase())
        ),
        whitelist: pending.whitelist ? prev.whitelist : voteKickConfig.whitelist,
        suicideEnabled: pending.suicideEnabled
          ? prev.suicideEnabled
          : Boolean(voteKickConfig.suicideEnabled),
        suicideCount: pending.suicideCount
          ? prev.suicideCount
          : Math.max(1, Math.min(10, Math.floor(voteKickConfig.suicideCount ?? 1))),
        autoKickLoop: pending.autoKickLoop
          ? prev.autoKickLoop
          : Boolean(voteKickConfig.autoKickLoop),
        autoDelay: pending.autoDelay
          ? prev.autoDelay
          : Boolean(voteKickConfig.autoDelay),
        // Keep locally edited or in-flight numeric fields until server acknowledges
        timerKickAllMs:
          pending.timerKickAllMs ||
          dirtyFieldsRef.current.has('timerKickAllMs') ||
          focusedFieldRef.current === 'timerKickAllMs'
            ? prev.timerKickAllMs
            : voteKickConfig.timerKickAllMs,
        delaySocketMs:
          pending.delaySocketMs ||
          dirtyFieldsRef.current.has('delaySocketMs') ||
          focusedFieldRef.current === 'delaySocketMs'
            ? prev.delaySocketMs
            : (voteKickConfig.delaySocketMs ?? 0),
        delayTargetMs: 0,
        delayMs:
          pending.delayMs ||
          dirtyFieldsRef.current.has('delayMs') ||
          focusedFieldRef.current === 'delayMs'
            ? prev.delayMs
            : (voteKickConfig.delayMs ?? 5),
        loopCount:
          pending.loopCount ||
          dirtyFieldsRef.current.has('loopCount') ||
          focusedFieldRef.current === 'loopCount'
            ? prev.loopCount
            : voteKickConfig.loopCount,
      };
      if (
        prev.roomId === next.roomId &&
        prev.timerKickAllMs === next.timerKickAllMs &&
        (prev.delaySocketMs ?? 0) === (next.delaySocketMs ?? 0) &&
        prev.delayTargetMs === next.delayTargetMs &&
        (prev.delayMs ?? 5) === (next.delayMs ?? 5) &&
        prev.loopCount === next.loopCount &&
        prev.targetOrder === next.targetOrder &&
        prev.kickMethod === next.kickMethod &&
        Boolean(prev.suicideEnabled) === Boolean(next.suicideEnabled) &&
        (prev.suicideCount ?? 1) === (next.suicideCount ?? 1) &&
        Boolean(prev.autoKickLoop) === Boolean(next.autoKickLoop) &&
        Boolean(prev.autoDelay) === Boolean(next.autoDelay) &&
        prev.targets.length === next.targets.length &&
        prev.targets.every((t, i) => t === next.targets[i]) &&
        prev.whitelist.length === next.whitelist.length &&
        prev.whitelist.every((w, i) => w === next.whitelist[i])
      ) {
        return prev;
      }
      const prevHadKickedTarget =
        prev.targets.length !== next.targets.length &&
        prev.targets.some((t) => incomingKickedSet.has(t.trim().toLowerCase()));
      if (prevHadKickedTarget) {
        saveActiveDuelConfig(next);
      }
      return next;
    });

    setNumDrafts((prev) => {
      const pending = pendingConfigEpochRef.current;
      const updated = { ...prev };
      let changed = false;
      (Object.keys(NUMERIC_MIN) as NumericFieldKey[]).forEach((key) => {
        if (pending[key] || focusedFieldRef.current === key || dirtyFieldsRef.current.has(key)) return;
        const incoming = String(voteKickConfig[key]);
        if (updated[key] !== incoming) {
          updated[key] = incoming;
          changed = true;
        }
      });
      if (changed) {
        latestDraftsRef.current = updated;
        return updated;
      }
      return prev;
    });
  }, [voteKickConfig, kickedTargets]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  const activeRoomKey = useMemo(() => {
    const trimmed = roomInput.trim().toLowerCase();
    const compact = trimmed.replace(/\s+/g, ' ');
    const hyphen = compact.replace(/[\s-]+/g, '-');
    const keys = Object.keys(rooms);
    return (
      keys.find((k) => k.trim().toLowerCase() === trimmed) ||
      keys.find((k) => k.trim().toLowerCase().replace(/\s+/g, ' ') === compact) ||
      keys.find((k) => k.trim().toLowerCase().replace(/[\s-]+/g, '-') === hyphen) ||
      keys.find((k) => {
        const rn = rooms[k]?.roomName?.trim().toLowerCase() ?? '';
        return Boolean(rn) && rn.replace(/[\s-]+/g, '-') === hyphen;
      }) ||
      roomInput.trim()
    );
  }, [rooms, roomInput]);

  const [visibleUserLimit, setVisibleUserLimit] = useState(USER_RENDER_BATCH);

  const roomUsers = useMemo(() => {
    const raw = rooms[activeRoomKey]?.users ?? [];
    if (raw.length <= 1) return raw;
    let isSorted = true;
    for (let i = 1; i < raw.length; i++) {
      if (compareUsernames(raw[i - 1].username, raw[i].username) > 0) {
        isSorted = false;
        break;
      }
    }
    if (isSorted) return raw;
    return [...raw].sort((a, b) => compareUsernames(a.username, b.username));
  }, [rooms, activeRoomKey]);

  useEffect(() => {
    setVisibleUserLimit(USER_RENDER_BATCH);
  }, [activeRoomKey]);

  const renderedRoomUsers = useMemo(
    () => (roomUsers.length > visibleUserLimit ? roomUsers.slice(0, visibleUserLimit) : roomUsers),
    [roomUsers, visibleUserLimit]
  );

  const handleUserListScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      if (
        visibleUserLimit < roomUsers.length &&
        el.scrollTop + el.clientHeight >= el.scrollHeight - 120
      ) {
        setVisibleUserLimit((prev) => Math.min(roomUsers.length, prev + USER_RENDER_BATCH));
      }
    },
    [visibleUserLimit, roomUsers.length]
  );
  const readyCount = useMemo(
    () => accounts.filter((a) => a.phase === 'ready').length,
    [accounts]
  );
  const totalCount = accounts.length;
  const inRoomCount = useMemo(() => {
    const normalizeLoose = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, '-');
    const targetRaw = (roomInput.trim() || localCfg.roomId.trim());
    if (!targetRaw) return 0;
    const targetKeys = new Set<string>([normalizeLoose(targetRaw)]);
    const activeRoomInfo = rooms[activeRoomKey];
    if (activeRoomInfo) {
      if (activeRoomInfo.roomId.trim()) targetKeys.add(normalizeLoose(activeRoomInfo.roomId));
      if (activeRoomInfo.roomName.trim()) targetKeys.add(normalizeLoose(activeRoomInfo.roomName));
    }
    return accounts.filter((a) => {
      if (a.phase !== 'ready') return false;
      if (a.activeRoom && targetKeys.has(normalizeLoose(a.activeRoom))) return true;
      for (let i = 0; i < a.joinedRooms.length; i++) {
        if (targetKeys.has(normalizeLoose(a.joinedRooms[i]))) return true;
      }
      return false;
    }).length;
  }, [accounts, roomInput, localCfg.roomId, rooms, activeRoomKey]);
  const targetSet = useMemo(
    () => new Set(localCfg.targets.map((t) => t.toLowerCase())),
    [localCfg.targets]
  );
  const selfSet = useMemo(
    () => new Set(accounts.map((a) => a.username.toLowerCase())),
    [accounts]
  );
  const suicideEnabled = Boolean(localCfg.suicideEnabled);
  const suicideCount = Math.max(1, Math.min(10, Math.floor(localCfg.suicideCount ?? 1)));
  const kickedSet = useMemo(
    () => new Set(kickedTargets.map((t) => t.toLowerCase())),
    [kickedTargets]
  );
  const visibleTargets = useMemo(
    () =>
      localCfg.targets.filter((t) => {
        const clean = t.trim();
        return clean.length > 0 && !kickedSet.has(clean.toLowerCase());
      }),
    [localCfg.targets, kickedSet]
  );
  const activeTargetCount = visibleTargets.length;

  const pushConfigPatch = (
    patch: Partial<VoteKickConfig>,
    opts?: { preserveFocusedDraft?: boolean }
  ) => {
    const seq = ++configMutationSeqRef.current;
    const keys = Object.keys(patch) as Array<keyof VoteKickConfig>;
    for (const k of keys) {
      pendingConfigEpochRef.current[k] = seq;
    }
    const sanitizedPatch: Partial<VoteKickConfig> = patch.targets
      ? {
          ...patch,
          targets: patch.targets.filter(
            (t) => t.trim().length > 0 && !kickedSet.has(t.trim().toLowerCase())
          ),
        }
      : patch;
    setLocalCfg((prev) => {
      const merged = { ...prev, ...sanitizedPatch };
      saveActiveDuelConfig(merged);
      return merged;
    });
    const nextDraftPatch: Partial<Record<NumericFieldKey, string>> = {};
    let hasDraftPatch = false;
    (Object.keys(NUMERIC_MIN) as NumericFieldKey[]).forEach((key) => {
      if (typeof patch[key] === 'number') {
        dirtyFieldsRef.current.delete(key);
        if (!(opts?.preserveFocusedDraft && focusedFieldRef.current === key)) {
          nextDraftPatch[key] = String(patch[key]);
          hasDraftPatch = true;
        }
      }
    });
    if (hasDraftPatch) {
      const mergedDrafts = { ...latestDraftsRef.current, ...nextDraftPatch };
      latestDraftsRef.current = mergedDrafts;
      setNumDrafts(mergedDrafts);
    }
    void apiRequest('/api/votekick/config', 'POST', sanitizedPatch)
      .then(() => {
        for (const k of keys) {
          if (pendingConfigEpochRef.current[k] === seq) {
            delete pendingConfigEpochRef.current[k];
          }
        }
      })
      .catch((err: Error) => {
        for (const k of keys) {
          if (pendingConfigEpochRef.current[k] === seq) {
            delete pendingConfigEpochRef.current[k];
          }
        }
        setLocalCfg(latestServerCfgRef.current);
        const revertedDrafts: Record<NumericFieldKey, string> = {
          timerKickAllMs: String(latestServerCfgRef.current.timerKickAllMs),
          delaySocketMs: String(latestServerCfgRef.current.delaySocketMs ?? 0),
          delayMs: String(latestServerCfgRef.current.delayMs ?? 5),
          loopCount: String(latestServerCfgRef.current.loopCount),
        };
        latestDraftsRef.current = revertedDrafts;
        setNumDrafts(revertedDrafts);
        onNotify('error', err.message);
      });
  };

  const isDraftReadyForLiveSave = (key: NumericFieldKey, raw: string): boolean => {
    if (raw === '' || raw === '.' || raw.endsWith('.')) return false;
    if (DECIMAL_FIELDS.has(key) && raw.includes('.') && /^0*\.0*$/.test(raw)) {
      return false;
    }
    return true;
  };

  const flushDirtyNumericPatch = (
    overrideDrafts?: Record<NumericFieldKey, string>,
    opts?: { preserveFocusedDraft?: boolean; onlyReadyDrafts?: boolean; skipPost?: boolean }
  ): VoteKickConfig => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const drafts = overrideDrafts ?? latestDraftsRef.current;
    const merged: VoteKickConfig = {
      ...localCfg,
      timerKickAllMs: clampNumericField('timerKickAllMs', drafts.timerKickAllMs, localCfg.timerKickAllMs),
      delaySocketMs: clampNumericField('delaySocketMs', drafts.delaySocketMs, localCfg.delaySocketMs ?? 0),
      delayTargetMs: 0,
      delayMs: clampNumericField('delayMs', drafts.delayMs, localCfg.delayMs ?? 5),
      loopCount: clampNumericField('loopCount', drafts.loopCount, localCfg.loopCount),
    };
    const dirtyPatch: Partial<VoteKickConfig> = {};
    let hasDirty = false;
    (Object.keys(NUMERIC_MIN) as NumericFieldKey[]).forEach((key) => {
      if (!dirtyFieldsRef.current.has(key)) return;
      if (opts?.onlyReadyDrafts && !isDraftReadyForLiveSave(key, drafts[key])) return;
      dirtyPatch[key] = merged[key];
      if (!opts?.skipPost) {
        dirtyFieldsRef.current.delete(key);
      }
      hasDirty = true;
    });
    if (hasDirty && !opts?.skipPost) {
      pushConfigPatch(dirtyPatch, { preserveFocusedDraft: opts?.preserveFocusedDraft });
    }
    return merged;
  };

  const handleNumericDraftChange = (key: NumericFieldKey, value: string) => {
    const isDecimal = DECIMAL_FIELDS.has(key);
    const cleaned = isDecimal ? sanitizeDecimalInput(value) : value.replace(/[^\d]/g, '');
    dirtyFieldsRef.current.add(key);
    const nextDrafts = { ...latestDraftsRef.current, [key]: cleaned };
    latestDraftsRef.current = nextDrafts;
    setNumDrafts(nextDrafts);
    const readyToParse = isDraftReadyForLiveSave(key, cleaned);
    if (readyToParse) {
      const parsed = clampNumericField(key, cleaned, localCfg[key] ?? 0);
      setLocalCfg((prev) => ({ ...prev, [key]: parsed }));
    }
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (readyToParse) {
        flushDirtyNumericPatch(nextDrafts, {
          preserveFocusedDraft: true,
          onlyReadyDrafts: true,
        });
      }
    }, 400);
  };

  const handleNumericBlur = (key: NumericFieldKey) => {
    if (focusedFieldRef.current === key) {
      focusedFieldRef.current = null;
    }
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const val = clampNumericField(key, latestDraftsRef.current[key], localCfg[key] ?? 0);
    const wasDirty = dirtyFieldsRef.current.has(key);
    dirtyFieldsRef.current.delete(key);
    const nextDrafts = { ...latestDraftsRef.current, [key]: String(val) };
    latestDraftsRef.current = nextDrafts;
    setNumDrafts(nextDrafts);
    if (
      wasDirty ||
      val !== localCfg[key] ||
      val !== voteKickConfig[key] ||
      Boolean(pendingConfigEpochRef.current[key])
    ) {
      pushConfigPatch({ [key]: val });
    }
  };

  const toggleTarget = (username: string) => {
    const clean = username.trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    const exists = localCfg.targets.some((t) => t.toLowerCase() === lower);
    if (!exists && kickedSet.has(lower)) {
      onNotify(
        'error',
        `"${clean}" sudah ditandai KICKED. Klik Reset Kicked jika ingin memproses lagi.`
      );
      return;
    }
    if (!exists && localCfg.targets.length >= MAX_TARGETS) {
      onNotify('error', `Maksimal List Target adalah ${MAX_TARGETS} username.`);
      return;
    }
    const nextTargets = exists
      ? localCfg.targets.filter((t) => t.toLowerCase() !== lower)
      : [...localCfg.targets, clean].slice(0, MAX_TARGETS);
    pushConfigPatch({ targets: nextTargets });
  };

  const handleChangeSuicideCount = (nextVal: number) => {
    const clamped = Math.max(1, Math.min(10, Math.floor(nextVal)));
    pushConfigPatch({ suicideCount: clamped });
  };

  const handleToggleSuicideEnabled = () => {
    const nextEnabled = !suicideEnabled;
    const cleanRoom = roomInput.trim();
    const patch: Partial<VoteKickConfig> = { suicideEnabled: nextEnabled };
    if (nextEnabled && cleanRoom && cleanRoom !== localCfg.roomId) {
      patch.roomId = cleanRoom;
    }
    pushConfigPatch(patch);
  };

  const handleClearKicked = async () => {
    try {
      await apiRequest('/api/votekick/kicked/clear', 'POST', {});
      onNotify('success', 'Tanda KICKED berhasil direset.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  };

  const handleEnterAll = async () => {
    const roomId = roomInput.trim();
    if (!roomId) {
      onNotify('error', 'Masukkan nama ROOM terlebih dahulu.');
      return;
    }
    const latestCfg = flushDirtyNumericPatch(undefined, { skipPost: true });
    const fullConfig: Partial<VoteKickConfig> = {
      roomId,
      timerKickAllMs: latestCfg.timerKickAllMs,
      kickLimitPerSec: latestCfg.kickLimitPerSec,
      delaySocketMs: latestCfg.delaySocketMs ?? 0,
      delayTargetMs: 0,
      delayMs: latestCfg.delayMs ?? 5,
      loopCount: latestCfg.loopCount,
      targetOrder: latestCfg.targetOrder,
      kickMethod: latestCfg.kickMethod,
      whitelist: latestCfg.whitelist,
      suicideEnabled: Boolean(latestCfg.suicideEnabled),
      suicideCount: Math.max(1, Math.min(10, Math.floor(latestCfg.suicideCount ?? 1))),
      autoKickLoop: Boolean(latestCfg.autoKickLoop),
      autoDelay: Boolean(latestCfg.autoDelay),
    };
    const syncedKeys = Object.keys(fullConfig) as Array<keyof VoteKickConfig>;
    const normalizeLoose = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, '-');
    const isSameRoomEnter =
      Boolean(voteKickConfig.roomId.trim()) &&
      normalizeLoose(voteKickConfig.roomId) === normalizeLoose(roomId);
    setBusy('enter');
    const seq = ++configMutationSeqRef.current;
    for (const k of syncedKeys) {
      pendingConfigEpochRef.current[k] = seq;
    }
    if (!isSameRoomEnter) {
      pendingConfigEpochRef.current.targets = seq;
      setLocalCfg((prev) => {
        const merged = { ...prev, ...fullConfig, targets: [] };
        saveActiveDuelConfig(merged);
        return merged;
      });
    } else {
      setLocalCfg((prev) => {
        const merged = { ...prev, ...fullConfig };
        saveActiveDuelConfig(merged);
        return merged;
      });
    }
    const syncedDrafts: Record<NumericFieldKey, string> = {
      timerKickAllMs: String(latestCfg.timerKickAllMs),
      delaySocketMs: String(latestCfg.delaySocketMs ?? 0),
      delayMs: String(latestCfg.delayMs ?? 5),
      loopCount: String(latestCfg.loopCount),
    };
    latestDraftsRef.current = syncedDrafts;
    setNumDrafts(syncedDrafts);
    try {
      const res = await apiRequest<{
        joined?: number;
        totalReady?: number;
        snapshot?: { voteKickConfig?: VoteKickConfig };
      }>('/api/rooms/join', 'POST', {
        roomId,
        accountId: 'ALL',
        config: fullConfig,
      });
      if (res.snapshot?.voteKickConfig) {
        const applied = res.snapshot.voteKickConfig;
        setLocalCfg(applied);
        const appliedDrafts: Record<NumericFieldKey, string> = {
          timerKickAllMs: String(applied.timerKickAllMs),
          delaySocketMs: String(applied.delaySocketMs ?? 0),
          delayMs: String(applied.delayMs ?? 5),
          loopCount: String(applied.loopCount),
        };
        latestDraftsRef.current = appliedDrafts;
        setNumDrafts(appliedDrafts);
      }
      for (const k of syncedKeys) {
        if (pendingConfigEpochRef.current[k] === seq) delete pendingConfigEpochRef.current[k];
      }
      if (pendingConfigEpochRef.current.targets === seq) delete pendingConfigEpochRef.current.targets;
      const joined = res.joined ?? readyCount;
      const totalReady = res.totalReady ?? readyCount;
      if (totalReady > 0 && joined < totalReady) {
        onNotify(
          'error',
          `ENTER ALL: ${joined}/${totalReady} socket masuk room "${roomId}". Beberapa socket belum masuk.`
        );
      } else {
        onNotify('success', `ENTER ALL: semua socket (${joined}/${totalReady}) masuk room "${roomId}".`);
      }
    } catch (err) {
      for (const k of syncedKeys) {
        if (pendingConfigEpochRef.current[k] === seq) delete pendingConfigEpochRef.current[k];
      }
      if (pendingConfigEpochRef.current.targets === seq) delete pendingConfigEpochRef.current.targets;
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleLeaveAll = async () => {
    const roomId = roomInput.trim() || localCfg.roomId.trim();
    setBusy('leave');
    const seq = ++configMutationSeqRef.current;
    pendingConfigEpochRef.current.targets = seq;
    setLocalCfg((prev) => ({ ...prev, targets: [] }));
    try {
      const res = await apiRequest<{ remaining?: number; totalReady?: number }>(
        '/api/rooms/leave',
        'POST',
        {
          roomId,
          accountId: 'ALL',
        },
        true,
        { timeoutMs: 10_000 }
      );
      if (pendingConfigEpochRef.current.targets === seq) {
        delete pendingConfigEpochRef.current.targets;
      }
      const remaining = res.remaining ?? 0;
      if (remaining > 0) {
        onNotify(
          'error',
          `LEAVE ALL: ${remaining} socket masih terdeteksi di room "${roomId || 'target'}".`
        );
      } else {
        onNotify(
          'success',
          roomId
            ? `LEAVE ALL: semua socket keluar dari room "${roomId}".`
            : 'LEAVE ALL: semua socket keluar dari room.'
        );
      }
    } catch (err) {
      if (pendingConfigEpochRef.current.targets === seq) {
        delete pendingConfigEpochRef.current.targets;
      }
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
    const normalizeLoose = (s: string) =>
      s.trim().toLowerCase().replace(/[\s-]+/g, '-');
    const isSameRoom =
      Boolean(voteKickConfig.roomId.trim()) &&
      normalizeLoose(voteKickConfig.roomId) === normalizeLoose(roomId);
    const prevTargets = isSameRoom ? localCfg.targets : [];

    setBusy('list');
    const seq = ++configMutationSeqRef.current;
    pendingConfigEpochRef.current.roomId = seq;
    pendingConfigEpochRef.current.targets = seq;
    if (!isSameRoom) {
      setLocalCfg((prev) => ({ ...prev, roomId, targets: [] }));
    }
    try {
      const res = await apiRequest<{
        room: RoomDetails;
        snapshot?: { kickedTargets?: string[] };
      }>('/api/rooms/users', 'POST', {
        roomId,
      });
      const freshKicked = res.snapshot?.kickedTargets ?? kickedTargets;
      const freshKickedSet = new Set(freshKicked.map((k) => k.trim().toLowerCase()));
      const detected = detectIdenticalTargetGroup({
        roomUsernames: res.room.users.map((u) => u.username),
        excludedUsernames: [
          ...accounts.map((a) => a.username),
          ...localCfg.whitelist,
          ...freshKicked,
        ],
        maxTargets: 10,
      });
      const preservedTargets = prevTargets.filter(
        (t) => t.trim().length > 0 && !freshKickedSet.has(t.trim().toLowerCase())
      );
      const nextTargets = detected
        ? detected.targets.slice(0, MAX_TARGETS)
        : isSameRoom
          ? preservedTargets
          : [];
      const latestCfg = flushDirtyNumericPatch(undefined, { skipPost: true });
      const fullPatch: Partial<VoteKickConfig> = {
        roomId,
        targets: nextTargets,
        timerKickAllMs: latestCfg.timerKickAllMs,
        kickLimitPerSec: latestCfg.kickLimitPerSec,
        delaySocketMs: latestCfg.delaySocketMs ?? 0,
        delayTargetMs: 0,
        delayMs: latestCfg.delayMs ?? 5,
        loopCount: latestCfg.loopCount,
        targetOrder: latestCfg.targetOrder,
        kickMethod: latestCfg.kickMethod,
        whitelist: latestCfg.whitelist,
        suicideEnabled: Boolean(latestCfg.suicideEnabled),
        suicideCount: Math.max(1, Math.min(10, Math.floor(latestCfg.suicideCount ?? 1))),
        autoKickLoop: Boolean(latestCfg.autoKickLoop),
        autoDelay: Boolean(latestCfg.autoDelay),
      };
      setLocalCfg((prev) => {
        const merged = { ...prev, ...fullPatch };
        saveActiveDuelConfig(merged);
        return merged;
      });
      const targetsChanged =
        voteKickConfig.targets.length !== nextTargets.length ||
        voteKickConfig.targets.some((t, i) => t !== nextTargets[i]);
      const needsConfigUpdate =
        normalizeLoose(voteKickConfig.roomId) !== normalizeLoose(roomId) ||
        targetsChanged ||
        voteKickConfig.timerKickAllMs !== fullPatch.timerKickAllMs ||
        (voteKickConfig.delaySocketMs ?? 0) !== (fullPatch.delaySocketMs ?? 0) ||
        voteKickConfig.delayTargetMs !== fullPatch.delayTargetMs ||
        (voteKickConfig.delayMs ?? 5) !== (fullPatch.delayMs ?? 5) ||
        voteKickConfig.loopCount !== fullPatch.loopCount ||
        voteKickConfig.targetOrder !== fullPatch.targetOrder ||
        voteKickConfig.kickMethod !== fullPatch.kickMethod ||
        Boolean(voteKickConfig.suicideEnabled) !== Boolean(fullPatch.suicideEnabled) ||
        (voteKickConfig.suicideCount ?? 1) !== fullPatch.suicideCount ||
        Boolean(voteKickConfig.autoKickLoop) !== Boolean(fullPatch.autoKickLoop) ||
        Boolean(voteKickConfig.autoDelay) !== Boolean(fullPatch.autoDelay);
      if (needsConfigUpdate) {
        await apiRequest('/api/votekick/config', 'POST', fullPatch);
      }
      if (pendingConfigEpochRef.current.roomId === seq) delete pendingConfigEpochRef.current.roomId;
      if (pendingConfigEpochRef.current.targets === seq) delete pendingConfigEpochRef.current.targets;
      if (detected) {
        onNotify(
          'success',
          `${res.room.users.length} user di "${roomId}". Auto-target ${nextTargets.length} akun identik (${detected.targets[0]} .. ${detected.targets[detected.targets.length - 1]}).`
        );
      } else if (nextTargets.length > 0) {
        onNotify(
          'success',
          `${res.room.users.length} user ditemukan di room "${roomId}". ${nextTargets.length} target sebelumnya dipertahankan.`
        );
      } else {
        onNotify(
          'success',
          `${res.room.users.length} user ditemukan di room "${roomId}". Tap user di daftar USER untuk menambah target.`
        );
      }
    } catch (err) {
      if (pendingConfigEpochRef.current.roomId === seq) delete pendingConfigEpochRef.current.roomId;
      if (pendingConfigEpochRef.current.targets === seq) delete pendingConfigEpochRef.current.targets;
      if (!isSameRoom) {
        setLocalCfg((prev) => ({ ...prev, targets: prevTargets }));
      }
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleSendQuickMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = quickMsg.trim();
    const roomId = roomInput.trim();
    if (!content || busy === 'send') return;
    setBusy('send');
    try {
      const res = await apiRequest<{ sentCount?: number; totalReady?: number }>(
        '/api/rooms/message',
        'POST',
        {
          accountId: 'ALL',
          roomId,
          content,
        }
      );
      setQuickMsg('');
      const sent = res.sentCount ?? readyCount;
      const total = res.totalReady ?? readyCount;
      onNotify(
        'success',
        `Pesan terkirim dari ${sent}/${total} socket ke "${roomId}".`
      );
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleKickAllOrStop = async () => {
    if (voteKickRun.running) {
      try {
        await apiRequest('/api/votekick/stop', 'POST', undefined, true, { timeoutMs: 10_000 });
        onNotify('success', 'KICK ALL dihentikan.');
      } catch (err) {
        onNotify('error', (err as Error).message);
      }
      return;
    }
    const latestCfg = flushDirtyNumericPatch(undefined, { skipPost: true });
    const clampedDrafts: Record<NumericFieldKey, string> = {
      timerKickAllMs: String(latestCfg.timerKickAllMs),
      delaySocketMs: String(latestCfg.delaySocketMs ?? 0),
      delayMs: String(latestCfg.delayMs ?? 5),
      loopCount: String(latestCfg.loopCount),
    };
    const submittedDirtyKeys = Array.from(dirtyFieldsRef.current);
    latestDraftsRef.current = clampedDrafts;
    setNumDrafts(clampedDrafts);
    setLocalCfg(latestCfg);
    saveActiveDuelConfig(latestCfg);
    const roomId = roomInput.trim();
    const filteredTargets = latestCfg.targets.filter((t) => {
      const clean = t.trim();
      return clean.length > 0 && !kickedSet.has(clean.toLowerCase());
    });
    try {
      await apiRequest('/api/votekick/run', 'POST', {
        ...latestCfg,
        targets: filteredTargets,
        roomId,
      });
      for (const k of submittedDirtyKeys) {
        if (latestDraftsRef.current[k] === clampedDrafts[k]) {
          dirtyFieldsRef.current.delete(k);
        }
      }
      onNotify('success', 'Eksekusi KICK ALL selesai.');
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  };

  const applyLoadedDuelPreset = (cfg: Partial<VoteKickConfig>) => {
    const normalized = normalizeDuelConfigPatch(cfg as Record<string, unknown>);
    if (normalized.roomId) {
      onChangeRoomInput(normalized.roomId);
    }
    pushConfigPatch(normalized);
  };

  const handleSaveSet = () => {
    const latestCfg = flushDirtyNumericPatch();
    const cfgToSave: VoteKickConfig = {
      ...latestCfg,
      roomId: roomInput.trim() || latestCfg.roomId.trim(),
      targets: [...latestCfg.targets],
      whitelist: [...latestCfg.whitelist],
    };
    const name = presetName.trim().replace(/\.(json|txt)$/i, '') || 'kickset1';
    const entry: SavedDuelPreset = {
      name,
      format: presetFormat,
      config: cfgToSave,
    };
    const next = [
      entry,
      ...savedPresets.filter((p) => p.name.toLowerCase() !== name.toLowerCase()),
    ].slice(0, 20);
    setSavedPresets(next);
    localStorage.setItem(DUEL_PRESETS_KEY, JSON.stringify(next));

    const content =
      presetFormat === 'JSON'
        ? JSON.stringify(cfgToSave, null, 2)
        : Object.entries(cfgToSave)
            .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : String(v)}`)
            .join('\n');
    const filename = `${name}.${presetFormat.toLowerCase()}`;
    const mime = presetFormat === 'JSON' ? 'application/json' : 'text/plain';
    const res = exportPresetFile(filename, content, mime, 'download');
    if (res.ok) {
      onNotify(
        'success',
        res.savedToAndroid && res.location
          ? `Setelan "${filename}" disimpan di ${res.location}.`
          : `Setelan "${filename}" disimpan.`
      );
    } else {
      onNotify('success', `Setelan "${name}" disimpan di browser.`);
    }
  };

  const handleImportSet = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const { format, config } = parseDuelPresetContent(text, file.name);
      const importedName = file.name.replace(/\.(json|txt)$/i, '').trim() || 'kickset_import';
      const entry: SavedDuelPreset = {
        name: importedName,
        format,
        config,
      };
      const next = [
        entry,
        ...savedPresets.filter((p) => p.name.toLowerCase() !== importedName.toLowerCase()),
      ].slice(0, 20);
      setSavedPresets(next);
      localStorage.setItem(DUEL_PRESETS_KEY, JSON.stringify(next));
      setPresetName(importedName);
      setPresetFormat(format);
      applyLoadedDuelPreset(config);
      setShowLoadSet(false);
      onNotify('success', `Setelan "${file.name}" dimuat.`);
    } catch {
      onNotify('error', 'Format file setelan harus .json atau .txt yang valid.');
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

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:items-start">
      {/* Left Column: USER/TARGET Dual List + Room Controls + Status Strip */}
      <div className="space-y-3 lg:col-span-5">
        <section className={`rounded-xl border p-3.5 sm:p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
          {/* Dual List: USER & TARGET */}
          <div className="grid grid-cols-2 gap-2.5">
            {/* USER Panel */}
            <div className={`flex h-56 flex-col rounded-lg border ${theme.inputBg} ${theme.cardBorder}`}>
              <div className={`flex items-center justify-between gap-2 border-b px-2.5 py-2 ${theme.cardBorder}`}>
                <div className="flex items-center gap-1.5 min-w-0">
                  <Users className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                  <span className="text-[11px] font-bold uppercase tracking-wider">USER</span>
                </div>
                <span className="font-mono text-xs font-bold tabular-nums text-sky-400">
                  {roomUsers.length}
                </span>
              </div>
              <div
                onScroll={handleUserListScroll}
                className="flex-1 overflow-y-auto p-1.5 space-y-1 migsock-list-opt"
              >
                {roomUsers.length === 0 ? (
                  <div className={`flex h-full items-center justify-center px-2 text-center text-xs ${theme.textMuted}`}>
                    Klik LIST USER
                  </div>
                ) : (
                  renderedRoomUsers.map((u) => {
                    const lower = u.username.toLowerCase();
                    const isSelected = targetSet.has(lower);
                    const isSelf = selfSet.has(lower);
                    const isKicked = kickedSet.has(lower);
                    return (
                      <button
                        key={u.username}
                        type="button"
                        disabled={isSelf}
                        onClick={() => toggleTarget(u.username)}
                        className={`flex min-h-[34px] w-full items-center justify-between gap-1.5 rounded-md px-2 text-left text-xs font-mono migsock-list-row ${
                          isSelf
                            ? `opacity-45 cursor-not-allowed ${theme.textMuted}`
                            : isKicked
                              ? 'border border-amber-500/35 bg-amber-500/10 text-amber-400'
                              : isSelected
                                ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                                : `hover:bg-slate-500/10 ${theme.textPrimary}`
                        }`}
                      >
                        <span className={`truncate ${isKicked ? 'line-through opacity-75' : ''}`}>
                          {u.username}
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {isKicked && (
                            <span className="text-[9px] font-bold uppercase tracking-wider text-amber-400">
                              KICKED
                            </span>
                          )}
                          {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* TARGET Panel */}
            <div className={`flex h-56 flex-col rounded-lg border ${theme.inputBg} ${theme.cardBorder}`}>
              <div className={`flex items-center justify-between gap-1.5 border-b px-2.5 py-1.5 ${theme.cardBorder}`}>
                <div className="flex items-center gap-1.5 min-w-0">
                  <Crosshair className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                  <span className="text-[11px] font-bold uppercase tracking-wider">TARGET</span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <span className="font-mono text-xs font-bold tabular-nums text-rose-400 px-1">
                    {activeTargetCount}/{MAX_TARGETS}
                  </span>
                  {kickedTargets.length > 0 && (
                    <button
                      type="button"
                      aria-label="Reset tanda kicked"
                      onClick={() => void handleClearKicked()}
                      className={`inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10px] font-bold uppercase text-amber-400 ${theme.darkBtn}`}
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>{kickedTargets.length}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Hapus semua target"
                    onClick={() => pushConfigPatch({ targets: [] })}
                    className={`inline-flex h-6 w-6 items-center justify-center rounded ${theme.darkBtn}`}
                  >
                    <Trash2 className={`h-3 w-3 ${theme.textMuted}`} />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto p-1.5 space-y-1 migsock-list-opt">
                {visibleTargets.length === 0 ? (
                  <div className={`flex h-full items-center justify-center px-2 text-center text-xs ${theme.textMuted}`}>
                    Tap user di daftar USER
                  </div>
                ) : (
                  visibleTargets.map((target) => {
                    const isKicked = kickedSet.has(target.toLowerCase());
                    return (
                      <button
                        key={target}
                        type="button"
                        onClick={() => toggleTarget(target)}
                        className={`flex min-h-[34px] w-full items-center justify-between gap-1.5 rounded-md border px-2 text-left font-mono text-xs ${
                          isKicked
                            ? 'border-amber-500/35 bg-amber-500/10 text-amber-400'
                            : 'border-rose-500/25 bg-rose-500/10 text-rose-400 hover:bg-rose-500/15'
                        }`}
                      >
                        <span className={`truncate ${isKicked ? 'line-through opacity-75' : ''}`}>
                          {target}
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {isKicked && (
                            <span className="text-[9px] font-bold uppercase tracking-wider text-amber-400">
                              KICKED
                            </span>
                          )}
                          <span className={`text-[10px] ${isKicked ? 'text-amber-400' : 'text-rose-400'}`}>
                            ×
                          </span>
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {/* ROOM Input */}
          <label className="block space-y-1">
            <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              ROOM
            </span>
            <input
              type="text"
              value={roomInput}
              onChange={(e) => {
                onChangeRoomInput(e.target.value);
                setLocalCfg((prev) => ({ ...prev, roomId: e.target.value }));
              }}
              className={`h-10 w-full rounded-lg border px-3 text-sm font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          {/* ENTER ALL & LEAVE ALL */}
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={busy === 'enter'}
              onClick={() => void handleEnterAll()}
              className={`flex h-10 items-center justify-center gap-1.5 rounded-lg text-xs font-bold uppercase tracking-wider disabled:opacity-50 ${theme.darkBtn}`}
            >
              <ArrowRight className="h-3.5 w-3.5" />
              <span>ENTER ALL</span>
            </button>
            <button
              type="button"
              disabled={busy === 'leave'}
              onClick={() => void handleLeaveAll()}
              className={`flex h-10 items-center justify-center gap-1.5 rounded-lg text-xs font-bold uppercase tracking-wider disabled:opacity-50 ${theme.darkBtn}`}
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
            className={`flex h-10 w-full items-center justify-center gap-2 rounded-lg text-xs font-extrabold uppercase tracking-wider transition-colors disabled:opacity-50 ${theme.emeraldBtn}`}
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
              className={`h-10 flex-1 rounded-lg border px-3 text-xs font-mono outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
            <button
              type="submit"
              disabled={busy === 'send'}
              aria-label="Kirim pesan"
              className={`inline-flex h-10 items-center gap-1.5 rounded-lg px-3.5 text-xs font-bold uppercase disabled:opacity-50 ${theme.darkBtn}`}
            >
              <Send className="h-3.5 w-3.5" />
              <span>{busy === 'send' ? 'MENGIRIM...' : 'KIRIM'}</span>
            </button>
          </form>

          {/* Server Timer Row */}
          {(() => {
            timerResetHandlerRef.current = () => {
              if (timerResetInFlightRef.current) return;
              timerResetInFlightRef.current = true;
              void apiRequest('/api/votekick/timer/reset', 'POST', {}, true, {
                timeoutMs: 5_000,
              })
                .catch((err: Error) => onNotify('error', err.message))
                .finally(() => {
                  timerResetInFlightRef.current = false;
                });
            };
            return null;
          })()}
          <ServerCountdownRow
            theme={theme}
            voteTimer={voteTimer}
            onResetTimer={stableResetTimer}
          />
        </section>

        {/* Status Strip */}
        <section className={`rounded-xl border px-3.5 py-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs tabular-nums">
            <span className="flex items-center gap-2.5">
              <span>
                Socket{' '}
                <span className={readyCount > 0 ? 'font-bold text-emerald-400' : 'font-bold text-rose-400'}>
                  {readyCount}/{totalCount}
                </span>
              </span>
              {(roomInput.trim() || localCfg.roomId.trim()) && (
                <span>
                  Room{' '}
                  <span
                    className={
                      inRoomCount > 0 && inRoomCount >= readyCount && readyCount > 0
                        ? 'font-bold text-emerald-400'
                        : inRoomCount > 0
                          ? 'font-bold text-amber-400'
                          : 'font-bold text-rose-400'
                    }
                  >
                    {inRoomCount}/{readyCount}
                  </span>
                </span>
              )}
            </span>
            <div>
              {(voteKickRun.running || voteKickRun.currentLoop > 0) && (
                <>
                  Loop{' '}
                  <span className="font-bold text-sky-400">
                    {voteKickRun.currentLoop}/{voteKickRun.totalLoops > 0 ? voteKickRun.totalLoops : '∞'}
                  </span>
                  {' · '}
                </>
              )}
              Votes <span className="font-bold text-rose-400">{voteKickRun.sent}</span>
              {' · '}
              Sukses <span className="font-bold text-emerald-400">{voteKickRun.succeeded}</span>
              {' · '}
              Gagal <span className="font-bold text-amber-400">{voteKickRun.failed}</span>
            </div>
          </div>
          <div className={`mt-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t pt-2 font-mono text-[10px] tabular-nums ${theme.cardBorder}`}>
            <span>
              RTT{' '}
              <span
                className={
                  kickSync && kickSync.rttMs !== null && kickSync.rttMs > 0
                    ? 'font-bold text-sky-400'
                    : theme.textMuted
                }
              >
                {kickSync && kickSync.rttMs !== null && kickSync.rttMs > 0
                  ? `${kickSync.rttMs}ms${
                      kickSync.jitterMs !== null && kickSync.jitterMs > 0
                        ? ` (±${kickSync.jitterMs})`
                        : ''
                    }`
                  : '—'}
              </span>
            </span>
            <span>
              Skew{' '}
              <span className={kickSync && kickSync.skewSamples > 0 ? 'font-bold text-violet-400' : theme.textMuted}>
                {kickSync && kickSync.skewSamples > 0
                  ? `${kickSync.skewMs > 0 ? '+' : ''}${kickSync.skewMs}ms`
                  : '—'}
              </span>
            </span>
            <span>
              1-Way{' '}
              <span className={kickSync && kickSync.oneWayMs > 0 ? 'font-bold text-emerald-400' : theme.textMuted}>
                {kickSync && kickSync.oneWayMs > 0 ? `${kickSync.oneWayMs}ms` : '—'}
              </span>
            </span>
            {kickSync && (kickSync.leadMs ?? 0) > kickSync.oneWayMs && (
              <span>
                Lead{' '}
                <span className="font-bold text-amber-400">
                  {kickSync.leadMs}ms
                </span>
              </span>
            )}
            <span>
              Loss{' '}
              <span
                className={
                  kickSync && typeof kickSync.lossPct === 'number'
                    ? kickSync.lossPct === 0
                      ? 'font-bold text-emerald-400'
                      : kickSync.lossPct < 10
                        ? 'font-bold text-amber-400'
                        : 'font-bold text-rose-400'
                    : theme.textMuted
                }
              >
                {kickSync && typeof kickSync.lossPct === 'number'
                  ? `${kickSync.lossPct}%`
                  : '—'}
              </span>
            </span>
            {kickSync && (kickSync.udpSendErrors ?? 0) > 0 && (
              <span>
                Drop{' '}
                <span className="font-bold text-rose-400">
                  {kickSync.udpSendErrors}
                </span>
              </span>
            )}
          </div>
          {voteKickRun.lastResult && (
            <p
              className={`mt-1.5 break-words font-mono text-[10px] ${
                /(gagal|error|kick_|not_in_room|already_voted|vote_in_progress|immune|invalid|belum)/i.test(
                  voteKickRun.lastResult
                )
                  ? 'text-rose-400'
                  : theme.textMuted
              }`}
            >
              {voteKickRun.lastResult}
            </p>
          )}
        </section>
      </div>

      {/* Right Column: Vote-Kick Configuration + SaveLoad + KICK ALL / ANALYS */}
      <div className="lg:col-span-7">
        <section className={`rounded-xl border p-3.5 sm:p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
          {/* Row 1: TIMER KICKALL */}
          <label className="block space-y-1">
            <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              TIMER KICKALL (MS)
            </span>
            <input
              type="text"
              inputMode="numeric"
              value={numDrafts.timerKickAllMs}
              onFocus={() => {
                focusedFieldRef.current = 'timerKickAllMs';
              }}
              onBlur={() => handleNumericBlur('timerKickAllMs')}
              onChange={(e) => handleNumericDraftChange('timerKickAllMs', e.target.value)}
              className={`h-10 w-full rounded-lg border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          {/* Row 2: DELAY KICK + attached AUTO DELAY toggle */}
          <div className="block space-y-1">
            <label
              htmlFor="duel-delay-input"
              className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}
            >
              DELAY KICK (MS)
            </label>
            <div
              className={`flex h-10 w-full items-stretch overflow-hidden rounded-lg border focus-within:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            >
              <input
                id="duel-delay-input"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="0"
                disabled={Boolean(localCfg.autoDelay)}
                value={localCfg.autoDelay ? 'AUTO (0ms · Adaptif)' : numDrafts.delaySocketMs}
                onFocus={() => {
                  focusedFieldRef.current = 'delaySocketMs';
                }}
                onBlur={() => handleNumericBlur('delaySocketMs')}
                onChange={(e) => handleNumericDraftChange('delaySocketMs', e.target.value)}
                className={`min-w-0 flex-1 bg-transparent px-3 font-mono text-sm tabular-nums outline-none ${
                  localCfg.autoDelay ? 'opacity-70 text-[#D6F943] cursor-not-allowed' : ''
                }`}
              />
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(localCfg.autoDelay)}
                onClick={() => pushConfigPatch({ autoDelay: !localCfg.autoDelay })}
                title="0ms saat normal, otomatis menambah jeda tipis hanya jika server mengembalikan error rate-limit/throttle"
                className={`flex shrink-0 items-center gap-1.5 border-l px-2.5 text-[10px] font-bold uppercase tracking-wider transition-colors ${theme.inputBorder} ${
                  localCfg.autoDelay
                    ? 'bg-[#D6F943]/15 text-[#D6F943]'
                    : `${theme.textMuted} hover:bg-slate-500/10`
                }`}
              >
                <span>AUTO DELAY</span>
                <span
                  className={`inline-flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
                    localCfg.autoDelay ? 'bg-[#D6F943]' : 'bg-slate-600/70'
                  }`}
                >
                  <span
                    className={`h-3 w-3 rounded-full transition-transform ${
                      localCfg.autoDelay
                        ? 'translate-x-3 bg-slate-950'
                        : 'translate-x-0 bg-slate-200'
                    }`}
                  />
                </span>
              </button>
            </div>
          </div>

          {/* Row 3: LOOP + attached AUTO LOOP toggle */}
          <div className="block space-y-1">
            <label
              htmlFor="duel-loop-input"
              className={`block text-[10px] font-bold uppercase tracking-wider truncate ${theme.textMuted}`}
            >
              LOOP
            </label>
            <div
              className={`flex h-10 w-full items-stretch overflow-hidden rounded-lg border focus-within:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            >
              <input
                id="duel-loop-input"
                type="text"
                inputMode="numeric"
                disabled={Boolean(localCfg.autoKickLoop)}
                value={numDrafts.loopCount}
                onFocus={() => {
                  focusedFieldRef.current = 'loopCount';
                }}
                onBlur={() => handleNumericBlur('loopCount')}
                onChange={(e) => handleNumericDraftChange('loopCount', e.target.value)}
                className={`min-w-0 flex-1 bg-transparent px-3 font-mono text-sm tabular-nums outline-none ${
                  localCfg.autoKickLoop ? 'opacity-50 cursor-not-allowed' : ''
                }`}
              />
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(localCfg.autoKickLoop)}
                onClick={() => pushConfigPatch({ autoKickLoop: !localCfg.autoKickLoop })}
                title="Auto loop otomatis hingga LEAVE ROOM ditekan atau list target kosong"
                className={`flex shrink-0 items-center gap-1.5 border-l px-2.5 text-[10px] font-bold uppercase tracking-wider transition-colors ${theme.inputBorder} ${
                  localCfg.autoKickLoop
                    ? 'bg-[#D6F943]/15 text-[#D6F943]'
                    : `${theme.textMuted} hover:bg-slate-500/10`
                }`}
              >
                <span>AUTO LOOP</span>
                <span
                  className={`inline-flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
                    localCfg.autoKickLoop ? 'bg-[#D6F943]' : 'bg-slate-600/70'
                  }`}
                >
                  <span
                    className={`h-3 w-3 rounded-full transition-transform ${
                      localCfg.autoKickLoop
                        ? 'translate-x-3 bg-slate-950'
                        : 'translate-x-0 bg-slate-200'
                    }`}
                  />
                </span>
              </button>
            </div>
          </div>

          {/* Row 4: DELAY LOOP (MS) */}
          <label className="block space-y-1">
            <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              DELAY LOOP (MS)
            </span>
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="5"
              value={numDrafts.delayMs}
              onFocus={() => {
                focusedFieldRef.current = 'delayMs';
              }}
              onBlur={() => handleNumericBlur('delayMs')}
              onChange={(e) => handleNumericDraftChange('delayMs', e.target.value)}
              className={`h-10 w-full rounded-lg border px-3 font-mono text-sm tabular-nums outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
            />
          </label>

          {/* TARGET ORDER */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                TARGET ORDER
              </span>
              <span className={`font-mono text-[11px] ${theme.textMuted}`}>{targetOrderLabel}</span>
            </div>
            <div className={`grid grid-cols-3 gap-1 rounded-lg border p-1 ${theme.inputBg} ${theme.inputBorder}`}>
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
                    className={`flex h-9 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-semibold transition-colors ${
                      active
                        ? 'border border-emerald-500/45 bg-emerald-500/15 text-emerald-400'
                        : `${theme.textMuted} hover:bg-slate-500/10`
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* SUICIDE: Vote Multi Sendiri */}
          <div className={`space-y-2 border-t pt-3 ${theme.cardBorder}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <UserX className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                  SUICIDE
                </span>
              </div>
              <button
                type="button"
                onClick={handleToggleSuicideEnabled}
                className={`inline-flex h-8 items-center justify-center rounded-md border px-3 text-[10px] font-extrabold uppercase tracking-wider transition-colors shrink-0 ${
                  suicideEnabled
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-400'
                    : `${theme.darkBtn} ${theme.textMuted}`
                }`}
              >
                {suicideEnabled ? 'ON' : 'OFF'}
              </button>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                Target suicide
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Kurangi target suicide"
                  disabled={suicideCount <= 1}
                  onClick={() => handleChangeSuicideCount(suicideCount - 1)}
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-md text-sm font-bold disabled:opacity-40 ${theme.darkBtn}`}
                >
                  −
                </button>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="Target suicide"
                  value={suicideCount}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/\D+/g, '');
                    if (!digits) return;
                    handleChangeSuicideCount(Number(digits));
                  }}
                  className={`h-8 w-12 rounded-md border text-center font-mono text-sm font-bold tabular-nums outline-none focus:border-amber-400 ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="button"
                  aria-label="Tambah target suicide"
                  disabled={suicideCount >= 10}
                  onClick={() => handleChangeSuicideCount(suicideCount + 1)}
                  className={`inline-flex h-8 w-8 items-center justify-center rounded-md text-sm font-bold disabled:opacity-40 ${theme.darkBtn}`}
                >
                  +
                </button>
              </div>
            </div>
          </div>

          {/* SAVELOAD Kick Set */}
          <div className={`space-y-2 border-t pt-3 ${theme.cardBorder}`}>
            <span className={`block text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
              SAVELOAD
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                className={`h-10 min-w-[110px] flex-1 rounded-lg border px-3 font-mono text-sm outline-none focus:border-[#D6F943] ${theme.inputBg} ${theme.inputBorder}`}
              />
              <select
                aria-label="Format preset duel"
                value={presetFormat}
                onChange={(e) => setPresetFormat(e.target.value as 'JSON' | 'TXT')}
                className={`h-10 rounded-lg border px-2.5 text-xs font-bold uppercase outline-none ${theme.inputBg} ${theme.inputBorder}`}
              >
                <option value="JSON">JSON</option>
                <option value="TXT">TXT</option>
              </select>
              <button
                type="button"
                onClick={handleSaveSet}
                className={`inline-flex h-10 items-center gap-1.5 rounded-lg px-3.5 text-xs font-extrabold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.limeBtn}`}
              >
                <Save className="h-3.5 w-3.5" />
                <span>SAVE SET</span>
              </button>
              <button
                type="button"
                onClick={() => setShowLoadSet((prev) => !prev)}
                className={`inline-flex h-10 items-center gap-1.5 rounded-lg px-3.5 text-xs font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${theme.darkBtn}`}
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>LOAD SET</span>
              </button>
            </div>
            <input
              ref={fileRef}
              type="file"
              accept=".json,.txt"
              className="hidden"
              onChange={(e) => void handleImportSet(e)}
            />

            {showLoadSet && (
              <div className={`space-y-2 rounded-lg border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">Preset Setelan Duel</span>
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="text-xs font-bold text-[#D6F943] hover:underline"
                  >
                    + Import File (.json/.txt)
                  </button>
                </div>
                {savedPresets.length === 0 ? (
                  <p className={`text-xs ${theme.textMuted}`}>Belum ada preset duel tersimpan.</p>
                ) : (
                  <div className="space-y-1 max-h-36 overflow-y-auto">
                    {savedPresets.map((p) => (
                      <div
                        key={p.name}
                        className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 ${theme.cardBorder}`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            applyLoadedDuelPreset(p.config);
                            setPresetName(p.name);
                            setPresetFormat(p.format);
                            setShowLoadSet(false);
                            onNotify('success', `Setelan "${p.name}" dimuat.`);
                          }}
                          className="flex flex-1 items-center justify-between text-left font-mono text-xs hover:text-[#D6F943]"
                        >
                          <span>{p.name}.{p.format.toLowerCase()}</span>
                          <span className={`text-[10px] ${theme.textMuted}`}>Muat</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Hapus preset duel ${p.name}`}
                          onClick={() => {
                            const filtered = savedPresets.filter((x) => x.name !== p.name);
                            setSavedPresets(filtered);
                            localStorage.setItem(DUEL_PRESETS_KEY, JSON.stringify(filtered));
                          }}
                          className={`p-1 hover:text-rose-400 ${theme.textMuted}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Primary Bottom Action: KICK ALL */}
          <div className="pt-1">
            <button
              type="button"
              onClick={() => void handleKickAllOrStop()}
              className={`flex h-11 w-full items-center justify-center gap-2 rounded-lg text-xs font-extrabold uppercase tracking-wider transition-colors ${theme.coralBtn}`}
            >
              {voteKickRun.running ? (
                <>
                  <Square className="h-4 w-4" />
                  <span>STOP KICK</span>
                </>
              ) : (
                <>
                  <Zap className="h-4 w-4" />
                  <span>KICK ALL</span>
                </>
              )}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
});
