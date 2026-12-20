import { useEffect, useRef, useState } from 'react';
import type { MigPyEngineSnapshot } from '../types';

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
  if (bestClockSample) {
    return bestClockSample.serverAtRecvMs + (nowPerf - bestClockSample.perfAtRecvMs);
  }
  if (fallbackClockSample) {
    return fallbackClockSample.serverAtRecvMs + (nowPerf - fallbackClockSample.perfAtRecvMs);
  }
  return Date.now();
}

type SnapshotListener = (snapshot: MigPyEngineSnapshot) => void;
type SessionTokenListener = (token: string) => void;

const snapshotListeners = new Set<SnapshotListener>();
const sessionTokenListeners = new Set<SessionTokenListener>();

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
      snapshot?: MigPyEngineSnapshot;
    };
    if (!res.ok || data.ok === false || !data.sessionToken) {
      throw new Error(data.error || `Gagal membuat sesi isolasi (${res.status})`);
    }
    sessionToken = data.sessionToken;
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
    await ensureSessionToken(true);
    return apiRequest<T>(url, method, body, false);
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
    roomId: 'goths',
    timerKickAllMs: 1000,
    kickLimitPerSec: 50,
    delaySocketMs: 4,
    delayTargetMs: 5,
    delayMs: 250,
    loopCount: 50,
    targetOrder: 'ascending',
    kickMethod: 'rotary',
    targets: [],
    whitelist: [],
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
    roomId: 'goths',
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

export function useMigPyEngine() {
  const [snapshot, setSnapshot] = useState<MigPyEngineSnapshot>(EMPTY_SNAPSHOT);
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const lastInstanceIdRef = useRef<string>('');
  const lastSeqRef = useRef<number>(0);

  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let activeSocketToken: string | null = null;
    let isConnectingWs = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let rafId: number | null = null;
    let pendingSnapshot: MigPyEngineSnapshot | null = null;

    const flushPendingSnapshot = () => {
      rafId = null;
      if (!active || !pendingSnapshot) return;
      const next = pendingSnapshot;
      pendingSnapshot = null;
      setSnapshot(next);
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
      pendingSnapshot = next;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        if (rafId === null) {
          rafId = window.requestAnimationFrame(flushPendingSnapshot);
        }
      } else {
        flushPendingSnapshot();
      }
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
