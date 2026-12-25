import { useEffect, useRef, useState } from 'react';
import type { MigPyEngineSnapshot, RoomParticipant } from '../types';

interface ClockSample {
  rttMs: number;
  serverAtRecvMs: number;
  perfAtRecvMs: number;
  recordedAtWallMs: number;
}

const CLOCK_SAMPLE_MAX_AGE_MS = 90_000;
const CLOCK_SAMPLE_MAX_COUNT = 8;
let clockSamples: ClockSample[] = [];
let bestClockSample: ClockSample | null = null;
let fallbackClockSample: { serverAtRecvMs: number; perfAtRecvMs: number } | null = null;
let nextPingSeq = 1;
const pendingPingPerf = new Map<number, number>();

function getClientPerfNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function recordClockSample(serverTimeMs: number, rttMs: number): void {
  if (!Number.isFinite(serverTimeMs) || !Number.isFinite(rttMs) || rttMs < 0 || rttMs > 15_000) {
    return;
  }
  const nowWall = Date.now();
  const nowPerf = getClientPerfNow();
  const sample: ClockSample = {
    rttMs,
    serverAtRecvMs: serverTimeMs + rttMs / 2,
    perfAtRecvMs: nowPerf,
    recordedAtWallMs: nowWall,
  };
  clockSamples = clockSamples
    .filter((s) => nowWall - s.recordedAtWallMs <= CLOCK_SAMPLE_MAX_AGE_MS)
    .slice(-(CLOCK_SAMPLE_MAX_COUNT - 1));
  clockSamples.push(sample);
  let best = clockSamples[0];
  for (let i = 1; i < clockSamples.length; i++) {
    if (clockSamples[i].rttMs < best.rttMs) {
      best = clockSamples[i];
    }
  }
  bestClockSample = best;
}

function seedFallbackServerClock(serverTimeMs: number): void {
  if (!Number.isFinite(serverTimeMs) || serverTimeMs <= 0) return;
  fallbackClockSample = {
    serverAtRecvMs: serverTimeMs,
    perfAtRecvMs: getClientPerfNow(),
  };
}

export function getSyncedServerNowMs(): number {
  const nowPerf = getClientPerfNow();
  if (bestClockSample && Date.now() - bestClockSample.recordedAtWallMs <= CLOCK_SAMPLE_MAX_AGE_MS) {
    return bestClockSample.serverAtRecvMs + (nowPerf - bestClockSample.perfAtRecvMs);
  }
  if (fallbackClockSample) {
    return fallbackClockSample.serverAtRecvMs + (nowPerf - fallbackClockSample.perfAtRecvMs);
  }
  return Date.now();
}

type SnapshotListener = (snapshot: MigPyEngineSnapshot) => void;
type SessionTokenListener = (token: string) => void;
type FeatureUnlockListener = (unlocked: boolean) => void;

const snapshotListeners = new Set<SnapshotListener>();
const sessionTokenListeners = new Set<SessionTokenListener>();
const featureUnlockListeners = new Set<FeatureUnlockListener>();

export function subscribeFeatureUnlock(listener: FeatureUnlockListener): () => void {
  featureUnlockListeners.add(listener);
  return () => {
    featureUnlockListeners.delete(listener);
  };
}

function notifyFeatureUnlock(unlocked: boolean): void {
  for (const listener of featureUnlockListeners) {
    try {
      listener(unlocked);
    } catch {
      // ignore listener errors
    }
  }
}

function createClientIsolationId(): string {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const partA = Math.random().toString(36).slice(2, 12);
  const partB = Math.random().toString(36).slice(2, 12);
  return `${Date.now().toString(36)}_${partA}${partB}`.slice(0, 48);
}

const CLIENT_ISOLATION_ID = createClientIsolationId();

let sessionToken: string | null = null;
let sessionInitPromise: Promise<string> | null = null;

export function pushSnapshot(snapshot: MigPyEngineSnapshot): void {
  for (const listener of snapshotListeners) {
    try {
      listener(snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

function notifySessionToken(token: string): void {
  for (const listener of sessionTokenListeners) {
    try {
      listener(token);
    } catch {
      // ignore listener errors
    }
  }
}

export async function ensureSessionToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && sessionToken) {
    return sessionToken;
  }
  if (forceRefresh) {
    sessionToken = null;
  }
  if (sessionInitPromise) {
    return sessionInitPromise;
  }

  sessionInitPromise = (async () => {
    const res = await fetch('/api/session', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Id': CLIENT_ISOLATION_ID,
      },
      body: JSON.stringify({ clientId: CLIENT_ISOLATION_ID }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      error?: string;
      sessionToken?: string;
      featureUnlocked?: boolean;
      snapshot?: MigPyEngineSnapshot;
    };
    if (!res.ok || data.ok === false || !data.sessionToken) {
      throw new Error(data.error || `Gagal membuat sesi isolasi (${res.status})`);
    }
    sessionToken = data.sessionToken;
    notifyFeatureUnlock(Boolean(data.featureUnlocked));
    if (data.snapshot && Array.isArray(data.snapshot.accounts)) {
      pushSnapshot(data.snapshot);
    }
    notifySessionToken(data.sessionToken);
    return data.sessionToken;
  })().finally(() => {
    sessionInitPromise = null;
  });

  return sessionInitPromise;
}

export async function apiRequest<T = unknown>(
  url: string,
  method: 'GET' | 'POST' | 'DELETE' = 'POST',
  body?: unknown,
  retryOnExpired = true
): Promise<T> {
  const token = await ensureSessionToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'X-Client-Id': CLIENT_ISOLATION_ID,
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = (await res.json()) as T & {
    ok?: boolean;
    code?: string;
    error?: string;
    snapshot?: MigPyEngineSnapshot;
  };

  if (res.status === 401 && data?.code === 'SESSION_EXPIRED' && retryOnExpired) {
    notifyFeatureUnlock(false);
    await ensureSessionToken(true);
    return apiRequest<T>(url, method, body, false);
  }

  if (res.status === 403 && data?.code === 'PIN_REQUIRED') {
    notifyFeatureUnlock(false);
  }

  if (!res.ok || (typeof data === 'object' && data && data.ok === false)) {
    throw new Error(data?.error || `Permintaan gagal (${res.status})`);
  }

  if (data && typeof data === 'object' && data.snapshot && Array.isArray(data.snapshot.accounts)) {
    pushSnapshot(data.snapshot);
  }

  return data;
}

const EMPTY_SNAPSHOT: MigPyEngineSnapshot = {
  engineInstanceId: '',
  snapshotSeq: 0,
  serverTimeMs: Date.now(),
  config: {
    restBaseUrl: 'https://api.migpy.com',
    udpHost: 'gateway.migpy.com',
    udpPort: 9191,
    authTimeoutMs: 15000,
    authMaxRetries: 3,
    heartbeatIntervalMs: 30000,
    watchdogCheckMs: 10000,
    watchdogTimeoutMs: 90000,
    joinTimeoutMs: 10000,
  },
  accounts: [],
  rooms: {},
  roomEvents: [],
  voteKickConfig: {
    roomId: '',
    timerKickAllMs: 2000,
    kickLimitPerSec: 50,
    delaySocketMs: 1,
    delayTargetMs: 5,
    delayMs: 0,
    loopCount: 120,
    targetOrder: 'ascending',
    kickMethod: 'paralel',
    targets: [],
    whitelist: [],
    suicideEnabled: false,
    suicideCount: 1,
    autoKickLoop: false,
  },
  voteKickRun: {
    running: false,
    sent: 0,
    succeeded: 0,
    failed: 0,
    currentLoop: 0,
    totalLoops: 0,
    startedAt: null,
    lastResult: null,
  },
  voteTimer: {
    runSeq: 1,
    awaitingReset: false,
    running: false,
    initialMs: 60000,
    remainingMs: 60000,
    detectedLagMs: 0,
    serverDeadlineMs: null,
    updatedAtServerMs: Date.now(),
    source: 'reset',
    triggeredKickAll: false,
    detectedRoomId: null,
    detectedTarget: null,
    lastEventText: null,
  },
  kickedTargets: [],
  bank: {
    loggedIn: false,
    username: '',
    balance: 0,
    lastError: null,
  },
  flatRun: {
    running: false,
    statusText: 'Bank belum login.',
    totalCount: 0,
    processedCount: 0,
    sentCount: 0,
    successCount: 0,
    failCount: 0,
    rows: [],
  },
  floodRun: {
    running: false,
    mode: null,
    roomId: '',
    delayFloodMs: 250,
    delayFastrollMs: 150,
    delayRollfloodMs: 250,
    sentCount: 0,
    failedCount: 0,
    currentLoop: 0,
    currentLineIndex: 0,
    statusText: 'Flood siap dijalankan.',
    startedAt: null,
  },
  guard: {
    loggedIn: false,
    username: '',
    phase: 'disconnected',
    activeRoom: null,
    joinedRooms: [],
    latencyMs: null,
    lastError: null,
    roomId: '',
    kickDelayMs: 2,
    roomUsers: [],
    targets: [],
    filters: [],
    autoListingUsers: false,
    autoKickOnEnter: false,
    banRun: {
      running: false,
      action: null,
      roomId: '',
      totalCount: 0,
      sentCount: 0,
      failedCount: 0,
      currentTarget: null,
      statusText: 'Siap.',
    },
  },
  logs: [],
};

function shallowEqualFlat(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameParticipants(a: RoomParticipant[], b: RoomParticipant[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const p = a[i];
    const n = b[i];
    if (
      p.username !== n.username ||
      p.role !== n.role ||
      p.level !== n.level ||
      p.status !== n.status ||
      p.badge !== n.badge
    ) {
      return false;
    }
  }
  return true;
}

function stabilizeAccounts(
  prev: MigPyEngineSnapshot['accounts'],
  next: MigPyEngineSnapshot['accounts']
): MigPyEngineSnapshot['accounts'] {
  if (prev.length !== next.length) return next;
  let changed = false;
  const out = next.slice();
  for (let i = 0; i < next.length; i++) {
    const p = prev[i];
    const n = next[i];
    if (
      p.id === n.id &&
      p.slotIndex === n.slotIndex &&
      p.username === n.username &&
      p.invisible === n.invisible &&
      p.phase === n.phase &&
      p.hasToken === n.hasToken &&
      p.hasRefreshToken === n.hasRefreshToken &&
      p.tokenExpiresAtMs === n.tokenExpiresAtMs &&
      p.udpSessionId === n.udpSessionId &&
      p.activeRoom === n.activeRoom &&
      p.balance === n.balance &&
      p.lastError === n.lastError &&
      p.lastErrorCode === n.lastErrorCode &&
      p.latencyMs === n.latencyMs &&
      p.reconnectAttempt === n.reconnectAttempt &&
      p.authRetryCount === n.authRetryCount &&
      p.autoReconnect === n.autoReconnect &&
      p.messagesSent === n.messagesSent &&
      p.kicksSent === n.kicksSent &&
      sameStringArray(p.joinedRooms, n.joinedRooms)
    ) {
      out[i] = p;
    } else {
      changed = true;
    }
  }
  return changed ? out : prev;
}

function stabilizeRooms(
  prev: MigPyEngineSnapshot['rooms'],
  next: MigPyEngineSnapshot['rooms']
): MigPyEngineSnapshot['rooms'] {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  let changed = prevKeys.length !== nextKeys.length;
  const out: MigPyEngineSnapshot['rooms'] = {};
  for (let i = 0; i < nextKeys.length; i++) {
    const k = nextKeys[i];
    const p = prev[k];
    const n = next[k];
    if (
      p &&
      p.roomId === n.roomId &&
      p.roomName === n.roomName &&
      p.owner === n.owner &&
      p.description === n.description &&
      p.queriedBy === n.queriedBy &&
      sameParticipants(p.users, n.users)
    ) {
      out[k] = p;
    } else {
      out[k] = n;
      changed = true;
    }
  }
  return changed ? out : prev;
}

function stabilizeSnapshot(
  prev: MigPyEngineSnapshot,
  next: MigPyEngineSnapshot
): MigPyEngineSnapshot {
  const config = shallowEqualFlat(
    prev.config as unknown as Record<string, unknown>,
    next.config as unknown as Record<string, unknown>
  )
    ? prev.config
    : next.config;
  const accounts = stabilizeAccounts(prev.accounts, next.accounts);
  const rooms = stabilizeRooms(prev.rooms, next.rooms);
  const voteKickConfig =
    prev.voteKickConfig.roomId === next.voteKickConfig.roomId &&
    prev.voteKickConfig.timerKickAllMs === next.voteKickConfig.timerKickAllMs &&
    prev.voteKickConfig.kickLimitPerSec === next.voteKickConfig.kickLimitPerSec &&
    prev.voteKickConfig.delaySocketMs === next.voteKickConfig.delaySocketMs &&
    prev.voteKickConfig.delayTargetMs === next.voteKickConfig.delayTargetMs &&
    prev.voteKickConfig.delayMs === next.voteKickConfig.delayMs &&
    prev.voteKickConfig.loopCount === next.voteKickConfig.loopCount &&
    prev.voteKickConfig.targetOrder === next.voteKickConfig.targetOrder &&
    prev.voteKickConfig.kickMethod === next.voteKickConfig.kickMethod &&
    sameStringArray(prev.voteKickConfig.targets, next.voteKickConfig.targets) &&
    sameStringArray(prev.voteKickConfig.whitelist, next.voteKickConfig.whitelist) &&
    Boolean(prev.voteKickConfig.suicideEnabled) === Boolean(next.voteKickConfig.suicideEnabled) &&
    (prev.voteKickConfig.suicideCount ?? 1) === (next.voteKickConfig.suicideCount ?? 1) &&
    Boolean(prev.voteKickConfig.autoKickLoop) === Boolean(next.voteKickConfig.autoKickLoop)
      ? prev.voteKickConfig
      : next.voteKickConfig;
  const voteKickRun = shallowEqualFlat(
    prev.voteKickRun as unknown as Record<string, unknown>,
    next.voteKickRun as unknown as Record<string, unknown>
  )
    ? prev.voteKickRun
    : next.voteKickRun;
  const sameDeadline =
    prev.voteTimer.serverDeadlineMs === next.voteTimer.serverDeadlineMs ||
    (next.voteTimer.running &&
      prev.voteTimer.serverDeadlineMs !== null &&
      next.voteTimer.serverDeadlineMs !== null &&
      Math.abs(prev.voteTimer.serverDeadlineMs - next.voteTimer.serverDeadlineMs) <= 20);
  const voteTimer =
    prev.voteTimer.runSeq === next.voteTimer.runSeq &&
    prev.voteTimer.awaitingReset === next.voteTimer.awaitingReset &&
    prev.voteTimer.running === next.voteTimer.running &&
    prev.voteTimer.initialMs === next.voteTimer.initialMs &&
    prev.voteTimer.detectedLagMs === next.voteTimer.detectedLagMs &&
    sameDeadline &&
    prev.voteTimer.source === next.voteTimer.source &&
    prev.voteTimer.triggeredKickAll === next.voteTimer.triggeredKickAll &&
    prev.voteTimer.detectedRoomId === next.voteTimer.detectedRoomId &&
    prev.voteTimer.detectedTarget === next.voteTimer.detectedTarget &&
    prev.voteTimer.lastEventText === next.voteTimer.lastEventText &&
    (next.voteTimer.running || prev.voteTimer.remainingMs === next.voteTimer.remainingMs)
      ? prev.voteTimer
      : next.voteTimer;
  const kickedTargets = sameStringArray(prev.kickedTargets, next.kickedTargets)
    ? prev.kickedTargets
    : next.kickedTargets;
  const bank = shallowEqualFlat(
    prev.bank as unknown as Record<string, unknown>,
    next.bank as unknown as Record<string, unknown>
  )
    ? prev.bank
    : next.bank;
  const flatRowsSame =
    prev.flatRun.rows.length === next.flatRun.rows.length &&
    prev.flatRun.rows.every((pr, i) =>
      shallowEqualFlat(
        pr as unknown as Record<string, unknown>,
        next.flatRun.rows[i] as unknown as Record<string, unknown>
      )
    );
  const flatRun =
    flatRowsSame &&
    prev.flatRun.running === next.flatRun.running &&
    prev.flatRun.statusText === next.flatRun.statusText &&
    prev.flatRun.totalCount === next.flatRun.totalCount &&
    prev.flatRun.processedCount === next.flatRun.processedCount &&
    prev.flatRun.sentCount === next.flatRun.sentCount &&
    prev.flatRun.successCount === next.flatRun.successCount &&
    prev.flatRun.failCount === next.flatRun.failCount
      ? prev.flatRun
      : next.flatRun;
  const floodRun = shallowEqualFlat(
    prev.floodRun as unknown as Record<string, unknown>,
    next.floodRun as unknown as Record<string, unknown>
  )
    ? prev.floodRun
    : next.floodRun;
  const prevBan = prev.guard.banRun;
  const nextBan = next.guard.banRun;
  const guardBanRun =
    prevBan === nextBan ||
    (prevBan !== undefined &&
      nextBan !== undefined &&
      shallowEqualFlat(
        prevBan as unknown as Record<string, unknown>,
        nextBan as unknown as Record<string, unknown>
      ))
      ? prevBan
      : nextBan;
  const guard =
    guardBanRun === prev.guard.banRun &&
    prev.guard.loggedIn === next.guard.loggedIn &&
    prev.guard.username === next.guard.username &&
    prev.guard.phase === next.guard.phase &&
    prev.guard.activeRoom === next.guard.activeRoom &&
    prev.guard.latencyMs === next.guard.latencyMs &&
    prev.guard.lastError === next.guard.lastError &&
    prev.guard.roomId === next.guard.roomId &&
    prev.guard.kickDelayMs === next.guard.kickDelayMs &&
    prev.guard.autoListingUsers === next.guard.autoListingUsers &&
    prev.guard.autoKickOnEnter === next.guard.autoKickOnEnter &&
    sameStringArray(prev.guard.joinedRooms, next.guard.joinedRooms) &&
    sameStringArray(prev.guard.targets, next.guard.targets) &&
    sameStringArray(prev.guard.filters, next.guard.filters) &&
    sameParticipants(prev.guard.roomUsers, next.guard.roomUsers)
      ? prev.guard
      : { ...next.guard, banRun: guardBanRun };

  if (
    config === prev.config &&
    accounts === prev.accounts &&
    rooms === prev.rooms &&
    voteKickConfig === prev.voteKickConfig &&
    voteKickRun === prev.voteKickRun &&
    voteTimer === prev.voteTimer &&
    kickedTargets === prev.kickedTargets &&
    bank === prev.bank &&
    flatRun === prev.flatRun &&
    floodRun === prev.floodRun &&
    guard === prev.guard
  ) {
    return prev;
  }

  return {
    ...next,
    config,
    accounts,
    rooms,
    roomEvents: next.roomEvents.length === 0 && prev.roomEvents.length === 0 ? prev.roomEvents : next.roomEvents,
    voteKickConfig,
    voteKickRun,
    voteTimer,
    kickedTargets,
    bank,
    flatRun,
    floodRun,
    guard,
    logs: next.logs.length === 0 && prev.logs.length === 0 ? prev.logs : next.logs,
  };
}

function isUrgentSnapshot(prev: MigPyEngineSnapshot, next: MigPyEngineSnapshot): boolean {
  return (
    prev.engineInstanceId !== next.engineInstanceId ||
    prev.accounts.length !== next.accounts.length ||
    prev.voteTimer.runSeq !== next.voteTimer.runSeq ||
    prev.voteTimer.running !== next.voteTimer.running ||
    prev.voteTimer.awaitingReset !== next.voteTimer.awaitingReset ||
    prev.voteTimer.triggeredKickAll !== next.voteTimer.triggeredKickAll ||
    prev.voteKickRun.running !== next.voteKickRun.running ||
    prev.floodRun.running !== next.floodRun.running ||
    prev.flatRun.running !== next.flatRun.running ||
    prev.bank.loggedIn !== next.bank.loggedIn ||
    prev.guard.loggedIn !== next.guard.loggedIn ||
    Boolean(prev.guard.banRun?.running) !== Boolean(next.guard.banRun?.running)
  );
}

const SNAPSHOT_THROTTLE_MS = 90;

export function useMigPyEngine() {
  const [snapshot, setSnapshot] = useState<MigPyEngineSnapshot>(EMPTY_SNAPSHOT);
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const lastInstanceIdRef = useRef<string>('');
  const lastSeqRef = useRef<number>(0);
  const lastAppliedSnapshotRef = useRef<MigPyEngineSnapshot>(EMPTY_SNAPSHOT);

  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let activeSocketToken: string | null = null;
    let isConnectingWs = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let rafId: number | null = null;
    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastFlushPerf = 0;
    let pendingSnapshot: MigPyEngineSnapshot | null = null;

    const flushPendingSnapshot = () => {
      rafId = null;
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (!active || !pendingSnapshot) return;
      const next = pendingSnapshot;
      pendingSnapshot = null;
      lastFlushPerf = getClientPerfNow();
      setSnapshot((prev) => {
        const stabilized = stabilizeSnapshot(prev, next);
        lastAppliedSnapshotRef.current = stabilized;
        return stabilized;
      });
    };

    const scheduleFlush = (urgent: boolean) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !urgent) {
        return;
      }
      const elapsed = getClientPerfNow() - lastFlushPerf;
      if (urgent || elapsed >= SNAPSHOT_THROTTLE_MS) {
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          flushPendingSnapshot();
        } else if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          if (rafId === null) {
            rafId = window.requestAnimationFrame(flushPendingSnapshot);
          }
        } else {
          flushPendingSnapshot();
        }
        return;
      }
      if (!throttleTimer && rafId === null) {
        const waitMs = Math.max(16, SNAPSHOT_THROTTLE_MS - elapsed);
        throttleTimer = setTimeout(() => {
          throttleTimer = null;
          if (!active || !pendingSnapshot) return;
          if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            rafId = window.requestAnimationFrame(flushPendingSnapshot);
          } else {
            flushPendingSnapshot();
          }
        }, waitMs);
      }
    };

    const applySnapshot = (next: MigPyEngineSnapshot) => {
      if (!active) return;
      if (
        next.engineInstanceId &&
        next.engineInstanceId === lastInstanceIdRef.current &&
        next.snapshotSeq <= lastSeqRef.current
      ) {
        return;
      }
      lastInstanceIdRef.current = next.engineInstanceId;
      lastSeqRef.current = next.snapshotSeq;
      if (typeof next.serverTimeMs === 'number' && Number.isFinite(next.serverTimeMs)) {
        seedFallbackServerClock(next.serverTimeMs);
      }
      const urgent = isUrgentSnapshot(lastAppliedSnapshotRef.current, next);
      pendingSnapshot = next;
      scheduleFlush(urgent);
    };

    snapshotListeners.add(applySnapshot);

    const connectWs = async () => {
      if (!active) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      isConnectingWs = true;
      let token: string;
      try {
        token = await ensureSessionToken();
      } catch {
        isConnectingWs = false;
        if (active) {
          setBridgeConnected((prev) => (prev ? false : prev));
          reconnectTimer = setTimeout(() => void connectWs(), 1500);
        }
        return;
      }
      isConnectingWs = false;
      if (!active) return;

      const effectiveToken = sessionToken || token;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${proto}//${window.location.host}/api/ws`);
      ws = socket;
      activeSocketToken = effectiveToken;

      const sendCalibrationPing = () => {
        if (!active || ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        const seq = nextPingSeq++;
        pendingPingPerf.set(seq, getClientPerfNow());
        if (pendingPingPerf.size > 32) {
          const oldestKey = pendingPingPerf.keys().next().value;
          if (oldestKey !== undefined) pendingPingPerf.delete(oldestKey);
        }
        try {
          socket.send(JSON.stringify({ type: 'ping', pingSeq: seq }));
        } catch {
          pendingPingPerf.delete(seq);
        }
      };

      let burstTimers: Array<ReturnType<typeof setTimeout>> = [];
      const clearBurstTimers = () => {
        for (const t of burstTimers) clearTimeout(t);
        burstTimers = [];
      };

      socket.onopen = () => {
        if (!active || ws !== socket) {
          try {
            socket.close(4003, 'Superseded client socket');
          } catch {
            // ignore
          }
          return;
        }
        socket.send(
          JSON.stringify({
            type: 'auth',
            token: effectiveToken,
            clientId: CLIENT_ISOLATION_ID,
          })
        );
        sendCalibrationPing();
        burstTimers.push(setTimeout(sendCalibrationPing, 180));
        burstTimers.push(setTimeout(sendCalibrationPing, 600));
        pingTimer = setInterval(sendCalibrationPing, 10000);
      };

      socket.onmessage = (ev) => {
        if (!active || ws !== socket) return;
        try {
          const parsed = JSON.parse(ev.data as string) as {
            type?: string;
            code?: string;
            ts?: number;
            serverTimeMs?: number;
            pingSeq?: number;
            data?: MigPyEngineSnapshot;
          };
          if (parsed.type === 'pong') {
            const seq = typeof parsed.pingSeq === 'number' ? parsed.pingSeq : undefined;
            const serverTs =
              typeof parsed.serverTimeMs === 'number'
                ? parsed.serverTimeMs
                : typeof parsed.ts === 'number'
                  ? parsed.ts
                  : NaN;
            if (seq !== undefined) {
              const sentPerf = pendingPingPerf.get(seq);
              pendingPingPerf.delete(seq);
              if (sentPerf !== undefined && Number.isFinite(serverTs)) {
                recordClockSample(serverTs, getClientPerfNow() - sentPerf);
              }
            }
            return;
          }
          if (parsed.type === 'auth_error') {
            sessionToken = null;
            activeSocketToken = null;
            try {
              socket.close(4001, 'Auth error');
            } catch {
              // ignore
            }
            return;
          }
          if (parsed.type === 'snapshot' && parsed.data) {
            setBridgeConnected((prev) => (prev ? prev : true));
            applySnapshot(parsed.data);
          }
        } catch {
          // ignore
        }
      };

      socket.onclose = (ev) => {
        clearBurstTimers();
        if (ws !== socket) {
          return;
        }
        ws = null;
        activeSocketToken = null;
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (ev.code === 4001 || ev.code === 4002) {
          sessionToken = null;
        }
        if (!active) return;
        setBridgeConnected((prev) => (prev ? false : prev));
        reconnectTimer = setTimeout(() => void connectWs(), 1500);
      };

      socket.onerror = () => {
        try {
          socket.close();
        } catch {
          // ignore
        }
      };
    };

    const onTokenRotated: SessionTokenListener = (nextToken) => {
      if (!active) return;
      if (!ws && isConnectingWs) {
        return;
      }
      if (activeSocketToken === nextToken && ws && ws.readyState === WebSocket.OPEN) {
        return;
      }
      lastInstanceIdRef.current = '';
      lastSeqRef.current = 0;
      const prevWs = ws;
      ws = null;
      activeSocketToken = null;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (prevWs) {
        try {
          prevWs.close(4004, 'Session rotated');
        } catch {
          // ignore
        }
      }
      void connectWs();
    };
    sessionTokenListeners.add(onTokenRotated);

    const onPageHide = (ev: PageTransitionEvent) => {
      if (ev.persisted) return;
      const tokenToClose = sessionToken;
      sessionToken = null;
      activeSocketToken = null;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'close_session' }));
          ws.close(1000, 'Client unload');
        } catch {
          // ignore
        }
      }
      if (tokenToClose) {
        try {
          void fetch('/api/session/close', {
            method: 'POST',
            keepalive: true,
            cache: 'no-store',
            headers: {
              Authorization: `Bearer ${tokenToClose}`,
              'X-Client-Id': CLIENT_ISOLATION_ID,
            },
          }).catch(() => {});
        } catch {
          // ignore
        }
      }
    };

    const onVisibilityWake = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (pendingSnapshot) {
        scheduleFlush(true);
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        const seq = nextPingSeq++;
        pendingPingPerf.set(seq, getClientPerfNow());
        try {
          ws.send(JSON.stringify({ type: 'ping', pingSeq: seq }));
        } catch {
          pendingPingPerf.delete(seq);
        }
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityWake);
    }

    void connectWs();

    return () => {
      active = false;
      snapshotListeners.delete(applySnapshot);
      sessionTokenListeners.delete(onTokenRotated);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityWake);
      }
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      const currentWs = ws;
      ws = null;
      activeSocketToken = null;
      try {
        currentWs?.close(4000, 'Client unmount');
      } catch {
        // ignore
      }
    };
  }, []);

  return { snapshot, bridgeConnected };
}
