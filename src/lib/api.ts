import { useEffect, useRef, useState } from 'react';
import type { MigPyEngineSnapshot } from '../types';

type SnapshotListener = (snapshot: MigPyEngineSnapshot) => void;
type SessionTokenListener = (token: string) => void;

const snapshotListeners = new Set<SnapshotListener>();
const sessionTokenListeners = new Set<SessionTokenListener>();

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
    kickDelayMs: 50,
    roomUsers: [],
    targets: [],
    filters: [],
    autoListingUsers: false,
    autoKickOnEnter: false,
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

    const onTokenRotated: SessionTokenListener = (nextToken) => {
      if (!active) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'auth', token: nextToken }));
        } catch {
          // reconnect handler will handle it
        }
      }
    };
    sessionTokenListeners.add(onTokenRotated);

    const connectWs = async () => {
      if (!active) return;
      let token: string;
      try {
        token = await ensureSessionToken();
      } catch {
        if (active) {
          setBridgeConnected((prev) => (prev ? false : prev));
          reconnectTimer = setTimeout(() => void connectWs(), 1500);
        }
        return;
      }
      if (!active) return;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${proto}//${window.location.host}/api/ws`);
      ws = socket;

      socket.onopen = () => {
        if (!active || ws !== socket) return;
        socket.send(JSON.stringify({ type: 'auth', token: sessionToken || token }));
        pingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'ping' }));
          }
        }, 15000);
      };

      socket.onmessage = (ev) => {
        if (!active || ws !== socket) return;
        try {
          const parsed = JSON.parse(ev.data as string) as {
            type?: string;
            code?: string;
            data?: MigPyEngineSnapshot;
          };
          if (parsed.type === 'auth_error') {
            sessionToken = null;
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
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (ev.code === 4001) {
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

    void connectWs();

    return () => {
      active = false;
      snapshotListeners.delete(applySnapshot);
      sessionTokenListeners.delete(onTokenRotated);
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
    };
  }, []);

  return { snapshot, bridgeConnected };
}
