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

export type ConnectionMode = 'localhost' | 'server';

export const DEFAULT_LOCALHOST_URL = 'http://127.0.0.1:3000';
export const DEFAULT_VPS_URL = 'http://43.128.92.248:3005';

const MODE_STORAGE_KEY = 'migpy_connection_mode_v1';
const LOCAL_URL_STORAGE_KEY = 'migpy_local_url_v1';
const SERVER_URL_STORAGE_KEY = 'migpy_vps_url_v1';

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

function normalizeEndpointOrigin(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

interface MigSockModeBridge {
  getConnectionMode?: () => string;
  setConnectionMode?: (mode: string) => boolean | void;
  isLocalApk?: () => boolean;
  isNativeLocalApk?: () => boolean;
  getLocalServerUrl?: () => string;
}

function getAndroidModeBridge(): MigSockModeBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { MigSockAndroidBridge?: MigSockModeBridge }).MigSockAndroidBridge;
}

function readStoredMode(): ConnectionMode {
  try {
    const bridgeMode = getAndroidModeBridge()?.getConnectionMode?.();
    if (bridgeMode === 'localhost' || bridgeMode === 'server') return bridgeMode;
  } catch {
    // ignore
  }
  try {
    const saved = localStorage.getItem(MODE_STORAGE_KEY);
    if (saved === 'localhost' || saved === 'server') return saved;
  } catch {
    // ignore
  }
  return 'server';
}

function readStoredCustomUrl(mode: ConnectionMode): string | null {
  try {
    const key = mode === 'localhost' ? LOCAL_URL_STORAGE_KEY : SERVER_URL_STORAGE_KEY;
    return normalizeEndpointOrigin(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function isEmbeddedApkPage(): boolean {
  try {
    if (getAndroidModeBridge()?.isLocalApk?.() === true) return true;
  } catch {
    // ignore
  }
  if (typeof window !== 'undefined' && typeof window.location?.search === 'string') {
    return window.location.search.includes('apk_local=1');
  }
  return false;
}

function isNativeLocalApkBridge(): boolean {
  try {
    return getAndroidModeBridge()?.isNativeLocalApk?.() === true;
  } catch {
    return false;
  }
}

function resolveEndpointUrl(mode: ConnectionMode, customOverride?: string | null): string {
  const custom = customOverride !== undefined ? normalizeEndpointOrigin(customOverride) : readStoredCustomUrl(mode);
  if (custom) return custom;

  const hasWindow = typeof window !== 'undefined' && Boolean(window.location);
  const pageOrigin = hasWindow ? window.location.origin : '';
  const pageIsLocal = hasWindow ? isLocalHostname(window.location.hostname) : false;

  if (mode === 'localhost') {
    if (pageIsLocal && pageOrigin) {
      return pageOrigin;
    }
    if (isNativeLocalApkBridge()) {
      try {
        const nativeUrl = normalizeEndpointOrigin(getAndroidModeBridge()?.getLocalServerUrl?.());
        if (nativeUrl) return nativeUrl;
      } catch {
        // ignore
      }
    }
    return DEFAULT_LOCALHOST_URL;
  }
  return !pageIsLocal && pageOrigin ? pageOrigin : DEFAULT_VPS_URL;
}

function buildApiUrl(path: string, baseUrl: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  if (typeof window !== 'undefined' && baseUrl === window.location.origin) {
    return normalizedPath;
  }
  return `${baseUrl}${normalizedPath}`;
}

function buildWsUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${parsed.host}/api/ws`;
}

type ConnectionModeState = {
  mode: ConnectionMode;
  url: string;
  epoch: number;
};

type SnapshotListener = (snapshot: MigPyEngineSnapshot) => void;
type SessionTokenListener = (token: string) => void;
type FeatureUnlockListener = (unlocked: boolean) => void;
type ConnectionModeListener = (state: ConnectionModeState) => void;
type AccessRevokedListener = (payload: { code?: string; message: string; deviceId?: string }) => void;
type AccessAuthHeadersProvider = () => { token: string | null; deviceId: string } | null;

const snapshotListeners = new Set<SnapshotListener>();
const sessionTokenListeners = new Set<SessionTokenListener>();
const featureUnlockListeners = new Set<FeatureUnlockListener>();
const connectionModeListeners = new Set<ConnectionModeListener>();
const accessRevokedListeners = new Set<AccessRevokedListener>();
let accessAuthHeadersProvider: AccessAuthHeadersProvider | null = null;

const ACCESS_REVOKED_CODES = new Set([
  'ACCESS_TOKEN_REQUIRED',
  'ACCESS_REVOKED',
  'TOKEN_EXPIRED',
  'DEVICE_MISMATCH',
  'DEVICE_PENDING',
  'DEVICE_BLOCKED',
  'DEVICE_BOUND_OTHER',
  'USER_BOUND_OTHER_DEVICE',
  'USER_DISABLED',
  'USER_REMOVED',
]);

export function setAccessAuthHeadersProvider(provider: AccessAuthHeadersProvider): void {
  accessAuthHeadersProvider = provider;
}

export function subscribeAccessRevoked(listener: AccessRevokedListener): () => void {
  accessRevokedListeners.add(listener);
  return () => {
    accessRevokedListeners.delete(listener);
  };
}

function getAccessAuthHeaders(): Record<string, string> {
  if (!accessAuthHeadersProvider) return {};
  try {
    const info = accessAuthHeadersProvider();
    if (!info?.token || !info?.deviceId) return {};
    return {
      'X-Access-Token': info.token,
      'X-Device-Id': info.deviceId,
    };
  } catch {
    return {};
  }
}

function notifyAccessRevoked(code: string | undefined, message: string, deviceId?: string): void {
  for (const listener of accessRevokedListeners) {
    try {
      listener({ code, message, deviceId });
    } catch {
      // ignore
    }
  }
}

let activeConnectionMode: ConnectionMode = readStoredMode();
let activeBaseUrl: string = resolveEndpointUrl(activeConnectionMode);
let connectionEpoch = 1;

export function getConnectionMode(): ConnectionMode {
  return activeConnectionMode;
}

export function getConnectionTargetUrl(mode: ConnectionMode = activeConnectionMode): string {
  return mode === activeConnectionMode ? activeBaseUrl : resolveEndpointUrl(mode);
}

export function getStoredCustomEndpointUrl(mode: ConnectionMode): string {
  return readStoredCustomUrl(mode) ?? '';
}

export function subscribeConnectionMode(listener: ConnectionModeListener): () => void {
  connectionModeListeners.add(listener);
  return () => {
    connectionModeListeners.delete(listener);
  };
}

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

function notifyConnectionMode(): void {
  const payload: ConnectionModeState = {
    mode: activeConnectionMode,
    url: activeBaseUrl,
    epoch: connectionEpoch,
  };
  for (const listener of connectionModeListeners) {
    try {
      listener(payload);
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

function resetClockCalibration(): void {
  clockSamples = [];
  bestClockSample = null;
  fallbackClockSample = null;
  pendingPingPerf.clear();
}

export function setConnectionMode(mode: ConnectionMode, customUrl?: string | null): void {
  const hasCustomArg = customUrl !== undefined;
  const cleanedCustom = hasCustomArg ? normalizeEndpointOrigin(customUrl) : undefined;
  if (hasCustomArg) {
    try {
      const storageKey = mode === 'localhost' ? LOCAL_URL_STORAGE_KEY : SERVER_URL_STORAGE_KEY;
      if (cleanedCustom) {
        localStorage.setItem(storageKey, cleanedCustom);
      } else {
        localStorage.removeItem(storageKey);
      }
    } catch {
      // ignore
    }
  }

  const nextUrl = resolveEndpointUrl(mode, hasCustomArg ? cleanedCustom : undefined);
  const changed = mode !== activeConnectionMode || nextUrl !== activeBaseUrl;
  try {
    localStorage.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    // ignore
  }
  try {
    getAndroidModeBridge()?.setConnectionMode?.(mode);
  } catch {
    // ignore
  }
  if (!changed) {
    return;
  }

  const prevBaseUrl = activeBaseUrl;
  const prevToken = sessionToken;

  connectionEpoch += 1;
  activeConnectionMode = mode;
  activeBaseUrl = nextUrl;
  sessionToken = null;
  sessionInitPromise = null;
  resetClockCalibration();
  notifyFeatureUnlock(false);

  if (prevToken) {
    try {
      void fetch(buildApiUrl('/api/session/close', prevBaseUrl), {
        method: 'POST',
        keepalive: true,
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${prevToken}`,
          'X-Client-Id': CLIENT_ISOLATION_ID,
        },
      }).catch(() => {});
    } catch {
      // ignore
    }
  }

  notifyConnectionMode();
}

export function retryConnectionNow(): void {
  connectionEpoch += 1;
  sessionToken = null;
  sessionInitPromise = null;
  resetClockCalibration();
  notifyConnectionMode();
}

export async function probeLocalBackend(timeoutMs = 1800): Promise<boolean> {
  if (isNativeLocalApkBridge()) {
    return true;
  }
  const targetUrl = resolveEndpointUrl('localhost');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(buildApiUrl('/api/health', targetUrl), {
      method: 'GET',
      cache: 'no-store',
      signal: controller?.signal,
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean; mode?: string };
    return data?.ok === true && data?.mode !== 'apk-embedded';
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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
  const previousToken = sessionToken;
  if (forceRefresh) {
    sessionToken = null;
  }
  if (sessionInitPromise) {
    return sessionInitPromise;
  }

  const reqEpoch = connectionEpoch;
  const reqBaseUrl = activeBaseUrl;
  const reqMode = activeConnectionMode;

  const initTask = (async () => {
    let res: Response;
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Client-Id': CLIENT_ISOLATION_ID,
        ...getAccessAuthHeaders(),
      };
      if (previousToken) {
        headers.Authorization = `Bearer ${previousToken}`;
      }
      res = await fetch(buildApiUrl('/api/session', reqBaseUrl), {
        method: 'POST',
        cache: 'no-store',
        headers,
        body: JSON.stringify({ clientId: CLIENT_ISOLATION_ID }),
      });
    } catch {
      const label = reqMode === 'localhost' ? 'Localhost' : 'Server';
      throw new Error(`Koneksi ${label} tidak terhubung.`);
    }
    const data = (await res.json()) as {
      ok?: boolean;
      code?: string;
      deviceId?: string;
      error?: string;
      sessionToken?: string;
      featureUnlocked?: boolean;
      snapshot?: MigPyEngineSnapshot;
    };
    if (reqEpoch !== connectionEpoch) {
      throw new Error('Mode koneksi berubah.');
    }
    if ((res.status === 401 || res.status === 403) && data?.code && ACCESS_REVOKED_CODES.has(data.code)) {
      notifyAccessRevoked(data.code, data.error || 'Akses perangkat ditolak.', data.deviceId);
    }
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
  })();

  sessionInitPromise = initTask;
  try {
    return await initTask;
  } finally {
    if (sessionInitPromise === initTask) {
      sessionInitPromise = null;
    }
  }
}

export async function apiRequest<T = unknown>(
  url: string,
  method: 'GET' | 'POST' | 'DELETE' = 'POST',
  body?: unknown,
  retryOnExpired = true
): Promise<T> {
  const reqEpoch = connectionEpoch;
  const reqBaseUrl = activeBaseUrl;
  const reqMode = activeConnectionMode;
  const token = await ensureSessionToken();
  if (reqEpoch !== connectionEpoch) {
    throw new Error('Mode koneksi berubah.');
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'X-Client-Id': CLIENT_ISOLATION_ID,
    ...getAccessAuthHeaders(),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(buildApiUrl(url, reqBaseUrl), {
      method,
      cache: 'no-store',
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    const label = reqMode === 'localhost' ? 'Localhost' : 'Server';
    throw new Error(`Koneksi ${label} tidak terhubung.`);
  }

  const data = (await res.json()) as T & {
    ok?: boolean;
    code?: string;
    error?: string;
    snapshot?: MigPyEngineSnapshot;
  };

  if (reqEpoch !== connectionEpoch) {
    throw new Error('Mode koneksi berubah.');
  }

  if (res.status === 401 && data?.code === 'SESSION_EXPIRED' && retryOnExpired) {
    notifyFeatureUnlock(false);
    await ensureSessionToken(true);
    return apiRequest<T>(url, method, body, false);
  }

  if (
    (res.status === 401 || res.status === 403) &&
    data?.code &&
    ACCESS_REVOKED_CODES.has(data.code)
  ) {
    notifyAccessRevoked(
      data.code,
      data.error || 'Akses perangkat telah dicabut.',
      (data as { deviceId?: string }).deviceId
    );
  }

  if (res.status === 403 && data?.code === 'PIN_REQUIRED') {
    notifyFeatureUnlock(false);
  }

  if (!res.ok || (typeof data === 'object' && data && data.ok === false)) {
    throw new Error(data?.error || `Permintaan gagal (${res.status})`);
  }

  if (url === '/api/lock/unlock') {
    notifyFeatureUnlock(Boolean((data as { unlocked?: boolean }).unlocked));
  } else if (url === '/api/lock/lock') {
    notifyFeatureUnlock(false);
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
    kickMethod: 'rotary',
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
    delayFloodMs: 2,
    delayFastrollMs: 50,
    delayRollfloodMs: 75,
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

  const kickSync =
    prev.kickSync === next.kickSync ||
    (prev.kickSync &&
      next.kickSync &&
      shallowEqualFlat(
        prev.kickSync as unknown as Record<string, unknown>,
        next.kickSync as unknown as Record<string, unknown>
      ))
      ? prev.kickSync
      : next.kickSync;

  if (
    config === prev.config &&
    accounts === prev.accounts &&
    rooms === prev.rooms &&
    voteKickConfig === prev.voteKickConfig &&
    voteKickRun === prev.voteKickRun &&
    voteTimer === prev.voteTimer &&
    kickSync === prev.kickSync &&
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
    kickSync,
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
    (prev.voteKickRun.sent === 0 && next.voteKickRun.sent > 0) ||
    prev.floodRun.running !== next.floodRun.running ||
    prev.flatRun.running !== next.flatRun.running ||
    prev.bank.loggedIn !== next.bank.loggedIn ||
    prev.guard.loggedIn !== next.guard.loggedIn ||
    Boolean(prev.guard.banRun?.running) !== Boolean(next.guard.banRun?.running)
  );
}

const SNAPSHOT_THROTTLE_MS = 140;

export function useMigPyEngine(enabled = true) {
  const [snapshot, setSnapshot] = useState<MigPyEngineSnapshot>(EMPTY_SNAPSHOT);
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionModeState>(() => ({
    mode: activeConnectionMode,
    url: activeBaseUrl,
    epoch: connectionEpoch,
  }));
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const lastInstanceIdRef = useRef<string>('');
  const lastSeqRef = useRef<number>(0);
  const lastAppliedSnapshotRef = useRef<MigPyEngineSnapshot>(EMPTY_SNAPSHOT);

  useEffect(() => {
    return subscribeConnectionMode((next) => {
      setConnectionState(next);
    });
  }, []);

  useEffect(() => {
    if (!enabled) {
      setBridgeConnected(false);
      setConnectionError(null);
      return;
    }
    const targetUrl = connectionState.url;
    const effectEpoch = connectionState.epoch;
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

    lastInstanceIdRef.current = '';
    lastSeqRef.current = 0;
    lastAppliedSnapshotRef.current = EMPTY_SNAPSHOT;
    let lastRawSnapshot: MigPyEngineSnapshot | null = null;
    setSnapshot(EMPTY_SNAPSHOT);
    setBridgeConnected(false);
    setConnectionError(null);

    const connectWs = async () => {
      if (!active || effectEpoch !== connectionEpoch) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      isConnectingWs = true;
      let token: string;
      try {
        token = await ensureSessionToken();
      } catch (err) {
        isConnectingWs = false;
        if (active && effectEpoch === connectionEpoch) {
          setBridgeConnected((prev) => (prev ? false : prev));
          setConnectionError((err as Error).message || 'Gagal terhubung.');
          reconnectTimer = setTimeout(() => void connectWs(), 2000);
        }
        return;
      }
      isConnectingWs = false;
      if (!active || effectEpoch !== connectionEpoch) return;

      const effectiveToken = sessionToken || token;
      const socket = new WebSocket(buildWsUrl(targetUrl));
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
            engineInstanceId?: string;
            snapshotSeq?: number;
            prevSeq?: number;
            patch?: Partial<MigPyEngineSnapshot>;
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
            lastRawSnapshot = null;
            try {
              socket.close(4001, 'Auth error');
            } catch {
              // ignore
            }
            return;
          }
          if (parsed.type === 'snapshot' && parsed.data) {
            lastRawSnapshot = parsed.data;
            setConnectionError((prev) => (prev ? null : prev));
            setBridgeConnected((prev) => (prev ? prev : true));
            applySnapshot(parsed.data);
            return;
          }
          if (parsed.type === 'snapshot_delta' && parsed.patch && typeof parsed.snapshotSeq === 'number') {
            if (
              lastRawSnapshot &&
              parsed.engineInstanceId === lastRawSnapshot.engineInstanceId &&
              parsed.prevSeq === lastRawSnapshot.snapshotSeq
            ) {
              const merged: MigPyEngineSnapshot = {
                ...lastRawSnapshot,
                ...parsed.patch,
                engineInstanceId: parsed.engineInstanceId,
                snapshotSeq: parsed.snapshotSeq,
                serverTimeMs:
                  typeof parsed.serverTimeMs === 'number'
                    ? parsed.serverTimeMs
                    : lastRawSnapshot.serverTimeMs,
              };
              lastRawSnapshot = merged;
              setConnectionError((prev) => (prev ? null : prev));
              setBridgeConnected((prev) => (prev ? prev : true));
              applySnapshot(merged);
            } else if (socket.readyState === WebSocket.OPEN) {
              try {
                socket.send(JSON.stringify({ type: 'request_snapshot' }));
              } catch {
                // ignore
              }
            }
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
        lastRawSnapshot = null;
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
      lastRawSnapshot = null;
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
          void fetch(buildApiUrl('/api/session/close', targetUrl), {
            method: 'POST',
            keepalive: true,
            cache: 'no-store',
            headers: {
              Authorization: `Bearer ${tokenToClose}`,
              'X-Client-Id': CLIENT_ISOLATION_ID,
              ...getAccessAuthHeaders(),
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
  }, [connectionState.epoch, connectionState.url, enabled]);

  return {
    snapshot,
    bridgeConnected,
    connectionMode: connectionState.mode,
    connectionUrl: connectionState.url,
    connectionError,
    setConnectionMode,
    retryConnectionNow,
  };
}
