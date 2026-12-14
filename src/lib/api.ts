import { useEffect, useRef, useState } from 'react';
import type { MigPyEngineSnapshot } from '../types';

type SnapshotListener = (snapshot: MigPyEngineSnapshot) => void;
const snapshotListeners = new Set<SnapshotListener>();

export function pushSnapshot(snapshot: MigPyEngineSnapshot): void {
  for (const listener of snapshotListeners) {
    try {
      listener(snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

export async function apiRequest<T = unknown>(
  url: string,
  method: 'GET' | 'POST' | 'DELETE' = 'POST',
  body?: unknown
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = (await res.json()) as T & {
    ok?: boolean;
    error?: string;
    snapshot?: MigPyEngineSnapshot;
  };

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
    socketDelayApply: 2,
    targetDelayApply: 2,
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

    const applySnapshot = (next: MigPyEngineSnapshot) => {
      if (!active) return;
      if (
        next.engineInstanceId &&
        next.engineInstanceId === lastInstanceIdRef.current &&
        next.snapshotSeq < lastSeqRef.current
      ) {
        return;
      }
      lastInstanceIdRef.current = next.engineInstanceId;
      lastSeqRef.current = next.snapshotSeq;
      setSnapshot(next);
    };

    snapshotListeners.add(applySnapshot);

    const fetchInitial = () => {
      apiRequest<{ snapshot: MigPyEngineSnapshot }>('/api/state', 'GET')
        .then((res) => {
          if (res?.snapshot) applySnapshot(res.snapshot);
        })
        .catch(() => {});
    };

    const connectWs = () => {
      if (!active) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${proto}//${window.location.host}/api/ws`);
      ws = socket;

      socket.onopen = () => {
        if (!active || ws !== socket) return;
        setBridgeConnected(true);
        fetchInitial();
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
            data?: MigPyEngineSnapshot;
          };
          if (parsed.type === 'snapshot' && parsed.data) {
            applySnapshot(parsed.data);
          }
        } catch {
          // ignore
        }
      };

      socket.onclose = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (!active) return;
        setBridgeConnected(false);
        reconnectTimer = setTimeout(connectWs, 1500);
      };

      socket.onerror = () => {
        try {
          socket.close();
        } catch {
          // ignore
        }
      };
    };

    fetchInitial();
    connectWs();

    return () => {
      active = false;
      snapshotListeners.delete(applySnapshot);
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
